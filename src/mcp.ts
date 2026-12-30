import { createInterface } from "node:readline";
import { openPack } from "./pack.ts";
import type { Result } from "./types.ts";
import { isRecord, Refusal } from "./util.ts";

// Model Context Protocol over stdio: one JSON-RPC message per line. Results carry text only.
// Some clients show structured content instead of the text when a result has both.

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Args = Record<string, unknown>;
interface Tool {
  description: string;
  properties: Record<string, object>;
  required?: string[];
  readOnly: boolean;
  run: (args: Args) => Promise<Result>;
}

const string = (description: string) => ({ type: "string", description });
const strings = (description: string) => ({ type: "array", items: { type: "string" }, description });
const boolean = (description: string) => ({ type: "boolean", description });

const text = (args: Args, name: string): string | undefined => (typeof args[name] === "string" ? (args[name] as string) : undefined);
/** Models send a lone string for a list of one often enough to take it as that. */
const list = (args: Args, name: string): string[] | undefined => {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  throw new Refusal(`${name} is not a list of strings`, `pass ${name} as ["…"]`);
};

const WHERE = {
  cwd: string("The folder you are working in. Picks the pack and the worktree. Pass it whenever you know it."),
  pack: string("Pack id, when cwd does not settle it."),
};

const tools = (defaultPack: string | undefined): Record<string, Tool> => {
  const open = (args: Args) => openPack({ pack: text(args, "pack") ?? defaultPack, cwd: text(args, "cwd") });
  return {
    kk_preflight: {
      description:
        "Call once before changing code in a project that has a pack. Returns the rules that block a merge, patterns not to copy, contracts, earlier decisions, locks, drift and the ticket's brief.",
      properties: {
        ...WHERE,
        target: string("Ticket id or repo id. Default: the repo cwd is in."),
        paths: strings("Files you plan to edit, to see locks and decisions about them."),
        compact: boolean("Leave out the brief's and notes' full text."),
      },
      readOnly: true,
      run: async (args) =>
        (await import("./preflight.ts")).preflight(await open(args), {
          target: text(args, "target"),
          paths: list(args, "paths"),
          compact: args.compact === true,
          fetch: true,
        }),
    },
    kk_recall: {
      description: "Look up decisions recorded in earlier work, with a check of whether the files they cite have changed since.",
      properties: { ...WHERE, query: string("Words to look for."), repo: string("Only decisions about this repo.") },
      required: ["query"],
      readOnly: true,
      run: async (args) => (await import("./memory.ts")).recall(await open(args), text(args, "query") ?? "", { repo: text(args, "repo") }),
    },
    kk_decide: {
      description: "Record a decision or lesson that a later session could not work out from the code. No secrets.",
      properties: {
        ...WHERE,
        title: string("What was decided, under 160 characters."),
        body: string("Why, and what goes wrong otherwise. Under 2000 characters."),
        cite: strings("Files it is about, as <repo>:<path>. A later change to one marks the decision as stale."),
        tags: strings("A few words to find it by."),
      },
      required: ["title", "body"],
      readOnly: false,
      run: async (args) =>
        (await import("./memory.ts")).decide(await open(args), {
          title: text(args, "title") ?? "",
          body: text(args, "body") ?? "",
          cite: list(args, "cite"),
          tags: list(args, "tags"),
        }),
    },
    kk_verify: {
      description: "Run the repo's own checks and the pack's contract and cleanliness checks. Can take minutes. Report what it says, failures included.",
      properties: {
        ...WHERE,
        target: string("Ticket id or repo id. Default: the repo cwd is in."),
        fast: boolean("Leave out builds and full suites."),
      },
      readOnly: false,
      run: async (args) => (await import("./verify.ts")).verify(await open(args), { target: text(args, "target"), fast: args.fast === true }),
    },
  };
};

const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const handler = (defaultPack?: string): ((method: string, params: Args) => Promise<unknown>) => {
  const known = tools(defaultPack);
  return async (method, params) => {
    if (method === "initialize") {
      const asked = text(params, "protocolVersion") ?? "";
      return {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "kkuhinja", version: "0.1.0" },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") {
      return {
        tools: Object.entries(known).map(([name, tool]) => ({
          name,
          description: tool.description,
          inputSchema: { type: "object", properties: tool.properties, required: tool.required ?? [], additionalProperties: false },
          annotations: { readOnlyHint: tool.readOnly, openWorldHint: false },
        })),
      };
    }
    if (method === "tools/call") {
      const name = text(params, "name") ?? "";
      const tool = Object.hasOwn(known, name) ? known[name] : undefined;
      if (!tool) throw new RpcError(INVALID_PARAMS, `unknown tool ${name}`);
      if (params.arguments !== undefined && !isRecord(params.arguments)) throw new RpcError(INVALID_PARAMS, "arguments must be an object");
      const args = params.arguments ?? {};
      const reply = (body: string, isError: boolean) => ({ content: [{ type: "text", text: body }], isError });
      const missing = tool.required?.find((key) => args[key] === undefined);
      if (missing) return reply(`refused: ${name} needs ${missing}\nnext: pass it`, true);
      const wrong = Object.entries(args).find(([key, value]) => {
        const type = (tool.properties[key] as { type?: string } | undefined)?.type;
        return (type === "string" && typeof value !== "string") || (type === "boolean" && typeof value !== "boolean");
      });
      if (wrong) return reply(`refused: ${wrong[0]} must be a ${(tool.properties[wrong[0]] as { type: string }).type}\nnext: call ${name} again with one`, true);
      const extra = Object.keys(args).find((key) => !(key in tool.properties));
      if (extra) return reply(`refused: ${name} takes no ${extra}\nnext: use ${Object.keys(tool.properties).join(", ")}`, true);
      try {
        return reply((await tool.run(args)).text, false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return reply(error instanceof Refusal ? `refused: ${message}\nnext: ${error.next}` : `failed: ${message}`, true);
      }
    }
    throw new RpcError(NO_METHOD, `unknown method ${method}`);
  };
};

/** Serves until the client closes stdin, then lets running calls finish. */
export const serve = async (defaultPack?: string): Promise<void> => {
  const handle = handler(defaultPack);
  const send = (message: object): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const running = new Set<Promise<void>>();

  const receive = async (line: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "not JSON" } });
    }
    if (!isRecord(message) || typeof message.method !== "string") {
      // An answer to a request we never made needs no reply.
      if (isRecord(message) && ("result" in message || "error" in message)) return;
      return send({ id: null, error: { code: INVALID_REQUEST, message: "not a request" } });
    }
    const { id, method, params } = message;
    if (id === undefined) return;
    try {
      send({ id, result: await handle(method, isRecord(params) ? params : {}) });
    } catch (error) {
      send({ id, error: { code: error instanceof RpcError ? error.code : -32603, message: (error as Error).message } });
    }
  };

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const work = receive(line).finally(() => running.delete(work));
    running.add(work);
  }
  await Promise.all(running);
};
