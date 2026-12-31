// Runs the installed workflow files on the Effect version T3 Code ships, with a small stand-in
// for its engine: steps run and round-trip through their schema, agents are scripted.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { before, beforeEach } from "node:test";
import { pathToFileURL } from "node:url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { register } from "../src/init-setup.ts";
import { installWorkflows } from "../src/install.ts";
import { makeRepo, sandbox, sh, write } from "./helpers.ts";

export const box = sandbox();
export const api = path.join(box, "api");
export const pack = path.join(box, "pack");
export type AgentCall = { name: string; brief: string; project?: string; model?: unknown; thread?: unknown; workspace?: { type: string; baseRef?: string; worktreePath?: string } };
type Body = (payload: any, run: { id: string }) => Effect.Effect<any, any>;
export const workflows = new Map<string, { payload: Schema.Codec<any>; body: Body }>();

/** What the test plays: the agents, the person who answers, and what each was asked. */
export const play = {
  calls: [] as AgentCall[],
  /** An `Error` it returns is a failed turn, worded as T3 does, unless its message is a whole reason already. */
  agent: ((): unknown => "") as (call: AgentCall) => unknown,
  answer: null as string | null,
  /** Used up before `answer` is. */
  answers: [] as (string | { choice: string; reason?: string; meanwhile?: () => void })[],
  asked: [] as { title: string; data?: any }[],
};
let names = new Set<string>();
const kept = new Map<string, unknown>();

const once = (name: string) => {
  assert.ok(!names.has(name), `two steps are named ${name}`);
  names.add(name);
};
const ask = (name: string, options: Omit<AgentCall, "name">): unknown => {
  once(name);
  const call = { name, ...options };
  play.calls.push(call);
  return play.agent(call);
};
const fit = (schema: Schema.Codec<any> | undefined, value: unknown) =>
  schema ? Schema.decodeUnknownSync(schema)(value === undefined ? undefined : JSON.parse(JSON.stringify(value))) : value;

before(async () => {
  makeRepo(api, { "a.py": "one\n" }, { remote: true });
  write(pack, {
    "rules.md": "## BLOCK\n\n- **[global] B-01 Rule:** hold.\n",
    "workspace.json": { id: "shop", repos: { api: { path: "../api", verify: { test: "test ! -e broken" } } } },
  });
  await register(pack);
  Object.assign(globalThis, {
    Effect,
    Option,
    Schema,
    T3: {
      workflow: (name: string, options: { payload: Schema.Codec<any> }, body: Body) => workflows.set(name, { payload: options.payload, body }),
      step: (name: string, { returns }: { returns: Schema.Codec<any> }, code: Effect.Effect<any, any>) =>
        Effect.suspend(() => (once(name), Effect.map(code, (value) => fit(returns, value)))),
      agent: Object.assign((name: string, options: Omit<AgentCall, "name"> & { returns?: Schema.Codec<any> }) =>
        Effect.suspend(() => {
          const said = ask(name, options);
          return said instanceof Error ? Effect.fail({ paused: said.message }) : Effect.succeed({ value: fit(options.returns, said), thread: { threadId: "thread-1" } });
        }), {
        try: (name: string, options: Omit<AgentCall, "name"> & { returns?: Schema.Codec<any> }) =>
          Effect.sync(() => {
            // T3 refuses these on a thread that is continued: it keeps how it started.
            if (options.thread) assert.deepEqual(["project", "model", "title", "workspace"].filter((key) => key in options), []);
            const said = ask(name, options);
            const thread = (options.thread as { threadId: string } | undefined) ?? { threadId: `thread-of-${name}` };
            if (!(said instanceof Error)) return { outcome: "done", value: options.returns ? fit(options.returns, said) : JSON.stringify(said), thread };
            if (said.message.startsWith("the agent could not be started")) return { outcome: "failed", reason: said.message };
            return { outcome: "failed", reason: said.message.startsWith("the agent") ? said.message : `the agent's turn was cut short: failed: ${said.message}`, thread };
          }),
      }),
      ask: (name: string, options: { title: string }) =>
        Effect.sync(() => {
          once(name);
          play.asked.push(options);
          const next = play.answers.shift();
          if (typeof next === "object") next.meanwhile?.();
          if (next !== undefined) return Option.some(typeof next === "string" ? { choice: next } : { choice: next.choice, reason: next.reason });
          return play.answer === null ? Option.none() : Option.some({ choice: play.answer });
        }),
      title: () => Effect.void,
      stop: (reason: string) => Effect.fail({ stop: reason }),
      skip: (reason: string) => Effect.fail({ skip: reason }),
      daily: () => ({}),
      store: {
        entry: (key: string) => ({
          get: Effect.sync(() => (kept.has(key) ? Option.some(kept.get(key)) : Option.none())),
          set: (value: unknown) => Effect.sync(() => void kept.set(key, value)),
          delete: Effect.sync(() => void kept.delete(key)),
        }),
      },
      Tick: Schema.Struct({ scheduledAt: Schema.String }),
    },
  });
  // In place of the real one, which would tell about this machine.
  write(box, { "bin/t3": `#!/bin/sh\n[ "$1" = thread ] && exec cat "${box}/$3.json"\ncat "${path.join(box, "limits.json")}"\n` });
  fs.chmodSync(path.join(box, "bin/t3"), 0o755);
  process.env.PATH = `${path.join(box, "bin")}${path.delimiter}${process.env.PATH}`;
  process.env.T3CODE_WORKFLOWS = path.join(box, "workflows");
  installWorkflows();
  for (const name of fs.readdirSync(process.env.T3CODE_WORKFLOWS)) {
    if (name.endsWith(".ts")) await import(pathToFileURL(path.join(process.env.T3CODE_WORKFLOWS, name)).href);
  }
});
beforeEach(() => {
  play.calls = [];
  play.asked = [];
  play.answers = [];
  play.answer = null;
});

export const start = (name: string, input: object): Promise<any> => {
  const { payload, body } = workflows.get(name)!;
  names = new Set();
  return Effect.runPromise(Effect.catch(body(fit(payload, input), { id: "run-12345678" }), (error) => (error instanceof Error ? Effect.die(error) : Effect.succeed(error))));
};
export const worktree = (name: string): string => {
  const tree = path.join(box, name);
  sh(api, "worktree", "add", "-q", "-b", name, tree);
  return tree;
};
export const built = (tree: string) => ({ worktree: tree, summary: "done", risks: [] });
