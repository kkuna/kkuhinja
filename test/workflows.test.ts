// Runs the installed workflow files on the Effect version T3 Code ships, with a small stand-in
// for its engine: steps run and round-trip through their schema, agents are scripted.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { before, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { register } from "../src/init-setup.ts";
import { installWorkflows } from "../src/install.ts";
import { makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
const api = path.join(box, "api");
const pack = path.join(box, "pack");
type AgentCall = { name: string; brief: string; project?: string; thread?: unknown; workspace?: { type: string; baseRef?: string } };
type Body = (payload: any, run: { id: string }) => Effect.Effect<any, any>;
const workflows = new Map<string, { payload: Schema.Codec<any>; body: Body }>();

let calls: AgentCall[] = [];
let agent: (call: AgentCall) => unknown = () => "";
let answer: string | null = null;
let asked: { title: string }[] = [];
let names = new Set<string>();
const kept = new Map<string, unknown>();

const once = (name: string) => {
  assert.ok(!names.has(name), `two steps are named ${name}`);
  names.add(name);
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
      agent: (name: string, options: Omit<AgentCall, "name"> & { returns?: Schema.Codec<any> }) =>
        Effect.sync(() => {
          once(name);
          const call = { name, ...options };
          calls.push(call);
          return { value: fit(options.returns, agent(call)), thread: { threadId: "thread-1" } };
        }),
      ask: (name: string, options: { title: string }) =>
        Effect.sync(() => {
          once(name);
          asked.push(options);
          return answer === null ? Option.none() : Option.some({ choice: answer });
        }),
      title: () => Effect.void,
      stop: (reason: string) => Effect.fail({ stop: reason }),
      skip: (reason: string) => Effect.fail({ skip: reason }),
      daily: () => ({}),
      store: {
        entry: (key: string) => ({
          get: Effect.sync(() => (kept.has(key) ? Option.some(kept.get(key)) : Option.none())),
          set: (value: unknown) => Effect.sync(() => void kept.set(key, value)),
        }),
      },
      Tick: Schema.Struct({ scheduledAt: Schema.String }),
    },
  });
  process.env.T3CODE_WORKFLOWS = path.join(box, "workflows");
  installWorkflows();
  for (const name of fs.readdirSync(process.env.T3CODE_WORKFLOWS)) {
    if (name.endsWith(".ts")) await import(pathToFileURL(path.join(process.env.T3CODE_WORKFLOWS, name)).href);
  }
});
beforeEach(() => {
  calls = [];
  asked = [];
  answer = null;
});

const start = (name: string, input: object): Promise<any> => {
  const { payload, body } = workflows.get(name)!;
  names = new Set();
  return Effect.runPromise(Effect.catch(body(fit(payload, input), { id: "run-12345678" }), (error) => (error instanceof Error ? Effect.die(error) : Effect.succeed(error))));
};
const worktree = (name: string): string => {
  const tree = path.join(box, name);
  sh(api, "worktree", "add", "-q", "-b", name, tree);
  return tree;
};
const built = (tree: string) => ({ worktree: tree, summary: "done", risks: [] });

test("all three load", () => assert.deepEqual([...workflows.keys()].sort(), ["kk-drift", "kk-implement", "kk-review"]));

test("implement briefs from the pack, sends failures back, and passes once fixed", async () => {
  const tree = worktree("fixes");
  agent = ({ name }) => {
    if (name === "implement") write(tree, { broken: "" });
    else fs.rmSync(path.join(tree, "broken"));
    return built(tree);
  };
  const result = await start("kk-implement", { repo: "api", task: "Make it better", folder: api });
  assert.equal(result.verdict, "PASS");
  assert.deepEqual(calls.map((call) => call.name), ["implement", "fix-1"]);
  assert.match(calls[0]!.brief, /B-01 Rule/);
  assert.deepEqual(calls[0]!.workspace, { type: "worktree", baseRef: "origin/main", startFromOrigin: true });
  assert.match(calls[1]!.brief, /test: exit 1/);
  assert.equal(calls[1]!.project, undefined, "a continued thread keeps its project");
});

test("implement stops after two fixes that do not help", async () => {
  const tree = worktree("hopeless");
  write(tree, { broken: "" });
  agent = () => built(tree);
  assert.match((await start("kk-implement", { repo: "api", task: "AB-1", folder: api })).stop, /still failing after 2 fixes/);
  assert.equal(calls.length, 3);
});

test("implement does not accept the main checkout or a made-up path as the result", async () => {
  agent = () => built(api);
  await assert.rejects(start("kk-implement", { repo: "api", task: "x", folder: api }), /main checkout/);
  const unrelated = makeRepo(path.join(box, "unrelated"));
  agent = () => built(unrelated);
  await assert.rejects(start("kk-implement", { repo: "api", task: "x", folder: api }), /but the work is in|no pack covers/);
  await assert.rejects(start("kk-implement", { repo: "api", task: "x", folder: api, pack: "shop" }), /but the work is in/);
});

test("review writes its verdict to the pack and leaves the repo clean", async () => {
  agent = () => ({
    verdict: "request changes",
    head: "abc",
    base: "origin/main",
    criteria: [{ id: "AC-1", holds: "no", evidence: "a.py:1 | b" }],
    findings: [
      { title: "Small", location: "a.py:1", trigger: "t", impact: "i", breaks: "AC-1", fix: "f", blocking: false },
      { title: "Big", location: "a.py:2", trigger: "t", impact: "i", breaks: "AC-1", fix: "f", blocking: true },
    ],
    questions: [],
    dismissed: ["x"],
    notChecked: [],
  });
  const result = await start("kk-review", { repo: "api", folder: api, change: "PR ../../41", task: "AB-1" });
  assert.equal(path.dirname(result.file), path.join(pack, "reviews"));
  const text = fs.readFileSync(result.file, "utf8");
  assert.ok(text.indexOf("Blocking: Big") < text.indexOf("Small"));
  assert.match(text, /a\.py:1 \\\| b/);
  assert.equal(sh(api, "status", "--porcelain"), "");
});

test("drift asks once about something new, and explains it when told to", async () => {
  assert.match((await start("kk-drift", { scheduledAt: "now" })).skip, /nothing drifted/);
  write(pack, {
    "contracts/manifest.json": { watched_files: [{ repo: "api", ref: "HEAD", file: "a.py", pinned_blob: "beef" }] },
  });
  answer = "Look into it";
  agent = () => "a report";
  assert.deepEqual(await start("kk-drift", { scheduledAt: "now" }), [{ pack: "shop", report: "a report" }]);
  assert.match(calls[0]!.brief, /contract api:a\.py drifted/);
  assert.equal(asked.length, 1);
  assert.match((await start("kk-drift", { scheduledAt: "later" })).skip, /nothing new/);
});
