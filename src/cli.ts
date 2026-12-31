import { parseArgs, type ParseArgsConfig } from "node:util";
import type { Pack, Result } from "./types.ts";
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

const number = (values: Values, name: string): number | undefined => {
  const value = text(values, name);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Refusal(`--${name} takes a whole number, not ${value}`, `pass --${name} <number>`);
  return Number(value);
};
const open = async (values: Values): Promise<Pack> =>
  (await import("./pack.ts")).openPack({ pack: text(values, "pack") });

const string = { type: "string" } as const;
const strings = { type: "string", multiple: true } as const;
const boolean = { type: "boolean" } as const;

const commands: Record<string, Command> = {
  init: {
    usage: "init [--in-repo | --sidecar [--repo <folder>...]] [--name <id>]",
    about: "Create a pack: in this repo's .kkuhinja folder, or in this folder for repos elsewhere.",
    options: { "in-repo": boolean, sidecar: boolean, name: string, repo: strings },
    run: async (_args, values) => {
      if (flag(values, "in-repo") && flag(values, "sidecar")) {
        throw new Refusal("a pack is either in a repo or beside it", "pass one of --in-repo and --sidecar");
      }
      return (await import("./init-setup.ts")).init({
        mode: flag(values, "in-repo") ? "in-repo" : flag(values, "sidecar") ? "sidecar" : undefined,
        name: text(values, "name"),
        repos: texts(values, "repo"),
      });
    },
  },
  setup: {
    usage: "setup [--search-dir <folder>...] [--wire-t3 [--apply]] [--dry-run]",
    about: "Find the pack's repos on this machine by their remote, and offer to add it to T3 Code.",
    options: { "search-dir": strings, "wire-t3": boolean, apply: boolean, "dry-run": boolean },
    run: async (_args, values) =>
      (await import("./init-setup.ts")).setup(await open(values), {
        searchDirs: texts(values, "search-dir"),
        wireT3: flag(values, "wire-t3"),
        apply: flag(values, "apply"),
        dryRun: flag(values, "dry-run"),
      }),
  },
  register: {
    usage: "register <pack-folder-or-id>",
    about: "Add a pack to this machine's registry and approve the verify commands it lists. Does not edit the pack.",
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
  preflight: {
    usage: "preflight [ticket-or-repo] [--paths <file>...] [--compact] [--no-fetch]",
    about: "Everything to know before starting: rules, traps, contracts, decisions, locks, drift.",
    options: { repo: strings, paths: strings, compact: boolean, "no-fetch": boolean },
    args: 1,
    run: async ([target], values) =>
      (await import("./preflight.ts")).preflight(await open(values), {
        target,
        repos: texts(values, "repo"),
        paths: texts(values, "paths"),
        compact: flag(values, "compact"),
        fetch: !flag(values, "no-fetch"),
      }),
  },
  decide: {
    usage: 'decide --title "<what>" --body "<why>" [--cite <repo>:<path>...] [--tags a,b]',
    about: "Record a decision or lesson, tied to the files it is about.",
    options: { title: string, body: string, cite: strings, tags: string },
    run: async (_args, values) =>
      (await import("./memory.ts")).decide(await open(values), {
        title: text(values, "title") ?? "",
        body: text(values, "body") ?? "",
        cite: texts(values, "cite"),
        tags: text(values, "tags")?.split(","),
      }),
  },
  recall: {
    usage: 'recall "<words>" [--repo <id>] [--limit 4]',
    about: "Look up decisions, with a check of whether the files they cite have changed.",
    options: { repo: string, limit: string },
    args: Infinity,
    run: async (words, values) =>
      (await import("./memory.ts")).recall(await open(values), words.join(" "), {
        repo: text(values, "repo"),
        limit: number(values, "limit"),
      }),
  },
  vote: {
    usage: "vote <id> <up|down|confirm|tombstone>",
    about: "Say whether a decision helped, that it still holds for its files as they are now, or retire it.",
    args: 2,
    run: async ([id, choice], values) =>
      (await import("./memory.ts")).vote(await open(values), id ?? "", choice ?? ""),
  },
  contract: {
    usage: "contract <status | pin <repo>:<path> [--ref <ref>] [--group <name>] [--doc <file>] | sync <repo>:<path>... | sync --all>",
    about: "Files other repos rely on: check, pin, or accept their current contents.",
    options: { ref: string, group: string, doc: string, all: boolean },
    args: Infinity,
    run: async ([action, ...files], values) => {
      const contracts = await import("./contracts.ts");
      const pack = await open(values);
      if (action === "status") return contracts.contractStatus(pack);
      if (action === "sync") return contracts.syncContracts(pack, files, flag(values, "all"));
      if (action === "pin" && files.length === 1) {
        return contracts.pinContract(pack, files[0]!, {
          ref: text(values, "ref"),
          group: text(values, "group"),
          doc: text(values, "doc"),
        });
      }
      throw new Refusal(`contract cannot ${action ?? "do nothing"} like that`, "kk contract status, kk contract pin <repo>:<path> for one file, or kk contract sync <repo>:<path>...");
    },
  },
  lock: {
    usage: "lock <acquire [--task <id>] [--ttl <min>] | release [--id <n> [--force]] | status | list | gc> [--repo <id>] [--paths <file>...] [--owner <name>]",
    about: "Claim files in a shared checkout. A conflict is refused at once, never waited for.",
    options: { repo: string, paths: strings, task: string, ttl: string, owner: string, id: string, force: boolean },
    args: 1,
    run: async ([action], values) => {
      const locks = await import("./locks.ts");
      if (action === "gc") return locks.collectLocks();
      const pack = await open(values);
      if (action === "status" || action === "list") return locks.lockStatus(pack);
      if (action === "acquire") {
        return locks.acquire(pack, {
          repo: text(values, "repo"),
          paths: texts(values, "paths"),
          owner: text(values, "owner"),
          task: text(values, "task"),
          ttlMinutes: number(values, "ttl"),
        });
      }
      if (action === "release") {
        return locks.release(pack, {
          repo: text(values, "repo"),
          paths: texts(values, "paths"),
          owner: text(values, "owner"),
          id: number(values, "id"),
          force: flag(values, "force"),
        });
      }
      throw new Refusal(`lock cannot ${action ?? "do nothing"}`, "kk lock <acquire|release|status|list|gc>");
    },
  },
  verify: {
    usage: "verify [ticket-or-repo] [--repo <id>...] [--fast] [--cleanliness-only] [--expect-clean]",
    about: "Run the repo's own checks, then contract, copy and agent-file checks. --expect-clean fails if any repo of the pack changes meanwhile.",
    options: { repo: strings, fast: boolean, "cleanliness-only": boolean, "expect-clean": boolean },
    args: 1,
    run: async ([target], values) => {
      const result = await (await import("./verify.ts")).verify(await open(values), {
        target,
        repos: texts(values, "repo"),
        fast: flag(values, "fast"),
        cleanlinessOnly: flag(values, "cleanliness-only"),
        expectClean: flag(values, "expect-clean"),
        // Checks take minutes, so a person sees each line as it comes.
        onLine: flag(values, "json") ? undefined : (line) => process.stdout.write(`${line}\n`),
      });
      return { ...result, text: "" };
    },
  },
  receipt: {
    usage: "receipt [ticket-or-repo] [--repo <id>...] [--commit <commit>] [--fast] [--history]",
    about: "Say whether the code as it is now, or a commit, is what verify passed. Runs no checks. --fast accepts a quick run.",
    options: { repo: strings, commit: string, fast: boolean, history: boolean },
    args: 1,
    run: async ([target], values) =>
      (await import("./receipt.ts")).receipt(await open(values), {
        target,
        repos: texts(values, "repo"),
        commit: text(values, "commit"),
        fast: flag(values, "fast"),
        history: flag(values, "history"),
      }),
  },
  doctor: {
    usage: "doctor [--agentlog]",
    about: "Git and gh accounts per repo, machine paths and dead links in the pack, logins.",
    options: { agentlog: boolean },
    run: async (_args, values) =>
      (await import("./doctor.ts")).doctor(await open(values), { agentlog: flag(values, "agentlog") }),
  },
  status: {
    usage: "status [--html <file>]",
    about: "Where every repo, contract, lock and decision stands, as text or a page.",
    options: { html: string },
    run: async (_args, values) =>
      (await import("./status-html.ts")).statusCommand(await open(values), text(values, "html")),
  },
  mcp: {
    usage: "mcp",
    about: "Serve preflight, recall, decide and verify as MCP tools over stdio.",
    run: async (_args, values) => {
      await (await import("./mcp.ts")).serve(text(values, "pack"));
      return null;
    },
  },
  "install-global": {
    usage: "install-global",
    about: "Link kk into ~/.local/bin and its skill into the agents' skill folders.",
    run: async () => (await import("./install.ts")).installGlobal(),
  },
  "install-workflows": {
    usage: "install-workflows [<name>...] [--force]",
    about: "Copy the T3 Code workflows into ~/.t3/workflows. Never changes T3's settings.",
    options: { force: boolean },
    args: Infinity,
    run: async (only, values) =>
      (await import("./install.ts")).installWorkflows({ only, force: flag(values, "force") }),
  },
};

/** Lets `--paths a b` mean `--paths a --paths b`, which is how people and agents write it. */
const spreadLists = (args: string[]): string[] => {
  const out: string[] = [];
  let list: string | null = null;
  let filled = false;
  for (const arg of args) {
    if (arg.startsWith("-")) {
      list = arg === "--paths" || arg === "--cite" ? arg : null;
      filled = false;
      out.push(arg);
    } else {
      if (list && filled) out.push(list);
      filled = true;
      out.push(arg);
    }
  }
  return out;
};

const help = (): string =>
  [
    "kk: project packs, preflight, memory, locks and verification for coding agents",
    "",
    ...Object.values(commands).flatMap((command) => [`  kk ${command.usage}`, `      ${command.about}`]),
    "",
    "Every command takes --json and, where a pack is involved, --pack <id-or-folder>.",
    "Exit codes: 0 done, 1 a check or the command failed, 2 refused (do what `next:` says).",
  ].join("\n");

export const main = async (argv: string[]): Promise<number> => {
  // `kk … | head` closes the pipe early. Carry on quietly, so running checks still end properly.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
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
        args: spreadLists(rest),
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
    if (result && json) process.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
    else if (result?.text) process.stdout.write(`${result.text}\n`);
    return result?.code ?? 0;
  } catch (error) {
    if (json) {
      const known = error instanceof Refusal ? { refused: error.message, next: error.next } : { failed: String(error) };
      process.stdout.write(`${JSON.stringify(known, null, 2)}\n`);
    }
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
