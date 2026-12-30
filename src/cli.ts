import { parseArgs, type ParseArgsConfig } from "node:util";
import type { Result } from "./types.ts";
import { Refusal } from "./util.ts";

type Values = Record<string, string | boolean | string[] | undefined>;
interface Command {
  usage: string;
  about: string;
  options?: NonNullable<ParseArgsConfig["options"]>;
  /** How many positional arguments it takes, at most. */
  args?: number;
  run: (args: string[], values: Values) => Promise<Result | null>;
}

const text = (values: Values, name: string): string | undefined =>
  typeof values[name] === "string" ? (values[name] as string) : undefined;
const texts = (values: Values, name: string): string[] => (values[name] as string[] | undefined) ?? [];
const flag = (values: Values, name: string): boolean => values[name] === true;
const required = (value: string | undefined, what: string, usage: string): string => {
  if (!value) throw new Refusal(`${what} is missing`, `kk ${usage}`);
  return value;
};

const string = { type: "string" } as const;
const strings = { type: "string", multiple: true } as const;
const boolean = { type: "boolean" } as const;

const commands: Record<string, Command> = {
  register: {
    usage: "register <pack-folder>",
    about: "Add an existing pack to this machine's registry. Does not edit the pack.",
    args: 1,
    run: async ([target]) =>
      (await import("./init-setup.ts")).register(target ?? "."),
  },
  unregister: {
    usage: "unregister <id>",
    about: "Remove a pack from the registry. Does not delete anything else.",
    args: 1,
    run: async ([id]) =>
      (await import("./init-setup.ts")).unregister(required(id, "the pack id", "unregister <id>")),
  },
  list: {
    usage: "list",
    about: "Registered packs and whether their repos are there.",
    run: async () => (await import("./init-setup.ts")).list(),
  },
};

const help = (): string => {
  const width = Math.max(...Object.values(commands).map((command) => command.usage.length));
  return [
    "kk: project packs, preflight, memory, locks and verification for coding agents",
    "",
    ...Object.values(commands).map((c) => `  kk ${c.usage.padEnd(width)}  ${c.about}`),
    "",
    "Every command takes --json and, where a pack is involved, --pack <id-or-folder>.",
    "Exit codes: 0 done, 1 a check or the command failed, 2 refused (do what `next:` says).",
  ].join("\n");
};

export const main = async (argv: string[]): Promise<number> => {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") {
    process.stdout.write(`${help()}\n`);
    return 0;
  }
  const json = rest.includes("--json");
  try {
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command) throw new Refusal(`there is no command ${name}`, "kk help lists them");
    let parsed: { values: Values; positionals: string[] };
    try {
      parsed = parseArgs({
        args: rest,
        options: { pack: string, json: boolean, help: { type: "boolean", short: "h" }, ...command.options },
        allowPositionals: true,
        strict: true,
      }) as typeof parsed;
    } catch (error) {
      throw new Refusal((error as Error).message.split(". ")[0]!, `kk ${command.usage}`);
    }
    if (flag(parsed.values, "help")) {
      process.stdout.write(`kk ${command.usage}\n${command.about}\n`);
      return 0;
    }
    if (parsed.positionals.length > (command.args ?? 0)) {
      throw new Refusal(
        `unexpected argument ${parsed.positionals[command.args ?? 0]}`,
        `kk ${command.usage}`,
      );
    }
    const result = await command.run(parsed.positionals, parsed.values);
    if (result) process.stdout.write(json ? `${JSON.stringify(result.data, null, 2)}\n` : `${result.text}\n`);
    return result?.code ?? 0;
  } catch (error) {
    if (error instanceof Refusal) {
      process.stderr.write(`refused: ${error.message}\nnext: ${error.next}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`failed: ${message}\n`);
    if (process.env.KK_DEBUG && error instanceof Error) process.stderr.write(`${error.stack}\n`);
    return 1;
  }
};
void [text, texts, strings];
