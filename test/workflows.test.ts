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
import { commit, kk, makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
const api = path.join(box, "api");
const pack = path.join(box, "pack");
type AgentCall = { name: string; brief: string; project?: string; model?: unknown; thread?: unknown; workspace?: { type: string; baseRef?: string } };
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
          delete: Effect.sync(() => void kept.delete(key)),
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
    if (name === "implement") write(tree, { "a.py": "better\n", broken: "" });
    else fs.rmSync(path.join(tree, "broken"));
    return built(tree);
  };
  const model = { instanceId: "some-provider", model: "some-model" };
  const result = await start("kk-implement", { repo: "api", task: "Make it better", folder: api, model });
  assert.deepEqual(calls.map((call) => call.model), [model, undefined], "a continued thread keeps its model too");
  assert.equal(result.summary, "done");
  assert.equal(typeof result.receipt, "number");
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

test("implement does not take an untouched checkout for finished work", async () => {
  const tree = worktree("untouched");
  agent = () => built(tree);
  assert.match((await start("kk-implement", { repo: "api", task: "x", folder: api })).stop, /nothing changed in .*untouched/);
  write(tree, { "a.py": "two\n" });
  assert.equal((await start("kk-implement", { repo: "api", task: "x", folder: api })).summary, "done");
  sh(tree, "commit", "-qam", "committed anyway");
  assert.equal((await start("kk-implement", { repo: "api", task: "x", folder: api })).summary, "done");
});

test("implement stops when it cannot tell what changed", async () => {
  const tree = worktree("orphan");
  sh(tree, "checkout", "-q", "--orphan", "unrelated");
  commit(tree, "no shared history");
  agent = () => built(tree);
  assert.match((await start("kk-implement", { repo: "api", task: "x", folder: api })).stop, /cannot tell what changed/);
});

test("without a remote, implement does not pass over what was committed", async () => {
  const solo = makeRepo(path.join(box, "solo"), { "a.py": "one\n" });
  const own = path.join(box, "solo-pack");
  write(own, { "workspace.json": { id: "solo", repos: { solo: { path: "../solo", verify: { test: "true" } } } } });
  await register(own);
  const tree = path.join(box, "solo-tree");
  sh(solo, "worktree", "add", "-q", "-b", "work", tree);
  write(tree, { "a.py": "two\n" });
  agent = () => built(tree);
  assert.equal((await start("kk-implement", { repo: "solo", task: "x", folder: solo })).summary, "done");
  commit(tree, "hidden");
  write(tree, { "a.py": "three\n" });
  await assert.rejects(start("kk-implement", { repo: "solo", task: "x", folder: solo }), /HEAD moved/);
});

test("implement does not accept a fix made in another worktree", async () => {
  const [first, second] = [worktree("first"), worktree("second")];
  write(first, { broken: "" });
  write(second, { "a.py": "two\n" });
  agent = ({ name }) => built(name === "implement" ? first : second);
  await assert.rejects(start("kk-implement", { repo: "api", task: "x", folder: api }), /the fix was made in .*second, but the work is in .*first/);
});

test("an approval counts only for a known commit with every criterion held", async () => {
  write(pack, { "plans/feature.md": "# Feature\n\n- **Primary Repo(s):** `api`\n\n## Acceptance Criteria\n\n- **AC-1:** one, unlike AC-7\n- **AC-2:** two\n" });
  const tree = worktree("feature");
  // Contents no other test verified: a receipt goes by what the files hold.
  write(tree, { "a.py": "feature\n" });
  const head = commit(tree, "feature");
  const main = sh(api, "rev-parse", "HEAD");
  const both = [{ id: "AC-1", holds: "yes", evidence: "a" }, { id: "AC-2: two", holds: "yes", evidence: "b" }];
  const approval = { verdict: "approve", head, base: "origin/main", criteria: both, findings: [], questions: [], dismissed: [], notChecked: [] };
  const finding = { title: "Big", location: "a.py:2", trigger: "t", impact: "i", breaks: "AC-1", fix: "f", blocking: true };
  const review = async (over: object, change = "feature") => {
    agent = () => ({ ...approval, ...over });
    return start("kk-review", { repo: "api", folder: api, change, task: "feature" });
  };
  const good = await review({});
  assert.deepEqual([good.verdict, good.refused, good.head, good.checks.passed], ["approve", [], head, false]);
  assert.match(fs.readFileSync(good.file, "utf8"), /not shown to pass: /);
  assert.equal(kk(tree, ["verify", "api"]).code, 0);
  const passed = await review({});
  assert.deepEqual(passed.checks, { passed: true, warnings: [] });
  assert.match(fs.readFileSync(passed.file, "utf8"), /\*\*Checks:\*\* passed: receipt \d+/);
  assert.ok(calls[0]!.brief.includes(head));
  write(tree, { "tests/test_a.py": "x\n" });
  sh(tree, "add", "-A");
  sh(tree, "update-ref", "refs/remotes/origin/main", commit(tree, "a test"));
  write(tree, { "tests/test_a.py": "weaker\n" });
  const weaker = commit(tree, "weaker");
  assert.equal(kk(tree, ["verify", "api"]).code, 0);
  const warned = await review({ head: weaker });
  assert.deepEqual(warned.checks, { passed: true, warnings: ["what checks it: edited tests/test_a.py"] });
  assert.match(fs.readFileSync(warned.file, "utf8"), /passed: .*Warnings: what checks it/);
  sh(tree, "reset", "-q", "--hard", head);
  sh(tree, "update-ref", "refs/remotes/origin/main", main);
  assert.equal((await review({ head: head.slice(0, 10) }, "main..feature")).verdict, "approve");
  assert.match((await review({}, "the thing I pushed")).refused.join(), /names no commit/);
  const cases: [object, RegExp][] = [
    [{ head: "" }, /commit is not known/],
    [{ head: "feature" }, /commit is not known/],
    [{ head: "f".repeat(40) }, /commit is not known/],
    [{ head: main }, /but the change is at/],
    [{ base: " " }, /compared with/],
    [{ criteria: [] }, /AC-1, AC-2/],
    [{ criteria: both.slice(0, 1) }, /hold: AC-2\./],
    [{ criteria: [both[0], { ...both[1], holds: "unclear" }] }, /hold: AC-2\./],
    [{ criteria: [...both, { id: "other", holds: "no", evidence: "" }] }, /does not hold/],
    [{ findings: [finding] }, /1 blocking issue/],
  ];
  for (const [over, why] of cases) {
    const result = await review(over);
    assert.equal(result.verdict, "needs discussion", String(why));
    assert.match(result.refused.join("\n"), why);
    const text = fs.readFileSync(result.file, "utf8");
    assert.match(text, /\*\*Verdict:\*\* needs discussion/);
    assert.match(text, why);
  }
  assert.match((await review({}, "PR 40")).refused.join(), /not found on origin/);
  sh(`${api}.origin`, "update-ref", "refs/pull/41/head", main);
  sh(api, "branch", "pr41-fix", head);
  sh(api, "branch", "pr41", head);
  for (const branch of ["pr41-fix", "branch pr41-fix", "pr41"]) {
    assert.equal((await review({}, branch)).verdict, "approve", branch);
    assert.match((await review({ head: main }, branch)).refused.join(), /but the change is at/, branch);
  }
  assert.match((await review({ head: main }, "PR 41 or PR 40")).refused.join(), /names no commit/);
  assert.match((await review({ head: main }, "the one after pr41-fix there")).refused.join(), /names no commit/);
  assert.equal((await review({}, "pull request 41")).verdict, "needs discussion");
  assert.equal((await review({ head: main }, "PR #41")).verdict, "approve");
  assert.equal((await review({ head: main }, "look at pull request 41 please")).verdict, "approve");
});

test("review reads uncommitted files, and only for as long as they stay the same", async () => {
  write(pack, { "plans/loose.md": "# Loose\n\n- **Primary Repo(s):** `api`\n\n- **AC-1:** one\n" });
  const tree = worktree("loose");
  const approval = { verdict: "approve", head: "", base: "origin/main", criteria: [{ id: "AC-1", holds: "yes", evidence: "a" }], findings: [], questions: [], dismissed: [], notChecked: [] };
  const review = (over: object = {}) => start("kk-review", { repo: "api", folder: api, worktree: tree, task: "loose", ...over });
  agent = () => approval;
  assert.match((await review()).stop, /nothing in .*loose differs/);
  assert.match((await review({ change: "loose" })).stop, /not both/);

  write(tree, { "a.py": "loose\n", "new.py": "new\n" });
  assert.equal(kk(tree, ["verify", "api"]).code, 0);
  calls = [];
  const good = await review();
  assert.deepEqual([good.verdict, good.refused, good.head, good.checks.passed], ["approve", [], null, true]);
  assert.ok(calls[0]!.brief.includes(tree));
  const text = fs.readFileSync(good.file, "utf8");
  assert.ok(text.includes(good.tree) && !text.includes(box), "names the contents, and no path of this machine");
  const head = commit(tree, "as reviewed");
  assert.equal(JSON.parse(kk(tree, ["receipt", "api", "--commit", head, "--json"]).out).repos[0].tree, good.tree, "the commit is what was approved");

  assert.equal((await review()).verdict, "approve", "committed work is reviewed the same way");
  agent = () => ({ ...approval, criteria: [] });
  assert.match((await review()).refused.join(), /AC-1/);
  agent = () => (write(tree, { "a.py": "edited meanwhile\n" }), kk(tree, ["verify", "api"]), approval);
  const moved = await review();
  assert.deepEqual([moved.verdict, moved.tree, moved.checks], ["needs discussion", null, { passed: false, warnings: [] }]);
  assert.match(fs.readFileSync(moved.file, "utf8"), /not shown to pass: the files changed/);
  assert.match(moved.refused.join(), /changed during the review/);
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

test("drift that comes back is asked about again, and what is left is not", async () => {
  const pin = (file: string) => ({ repo: "api", ref: "HEAD", file, pinned_blob: "beef" });
  const drift = (...files: string[]) => {
    write(pack, { "contracts/manifest.json": { watched_files: files.map(pin) } });
    return start("kk-drift", { scheduledAt: "now" });
  };
  answer = "Leave it";
  await drift();
  await drift("a.py", "gone.py");
  assert.equal(asked.length, 1);
  assert.match((await drift("a.py")).skip, /nothing new/);
  assert.match((await drift()).skip, /nothing drifted/);
  assert.match((await drift("a.py")).stop, /left/);
  assert.equal(asked.length, 2);
});
