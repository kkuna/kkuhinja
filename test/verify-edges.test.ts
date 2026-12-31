import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { register } from "../src/init-setup.ts";
import { loadPack } from "../src/pack.ts";
import type { Pack } from "../src/types.ts";
import { verify, type CheckResult, type VerifyOptions } from "../src/verify.ts";
import { commit, makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
let n = 0;
let dir = "";
const at = (...parts: string[]) => path.join(dir, ...parts);
const pack = async (checks: Record<string, unknown>, repo: Record<string, unknown> = {}): Promise<Pack> => {
  write(at("pack"), { "workspace.json": { id: "shop", repos: { api: { path: "../api", stack: "python", verify: checks, ...repo } } } });
  await register(at("pack"));
  return loadPack(at("pack"), dir);
};
const run = async (checks: Record<string, unknown>, options: VerifyOptions = {}, repo = {}) => {
  const result = await verify(await pack(checks, repo), { target: "api", ...options });
  const data = result.data as { verdict: string; checks: CheckResult[] };
  return { ...result, verdict: data.verdict, states: Object.fromEntries(data.checks.map((check) => [check.name, check.state])) };
};

beforeEach(() => {
  dir = path.join(box, `case-${n++}`);
  process.env.KK_CONFIG_DIR = at("config");
  process.env.KK_DATA_DIR = at("data");
  makeRepo(at("api"), { "src/a.py": "a\n", "src/b.py": "b\n", "app/x.py": "x\n" }, { remote: true });
});

test("a deleted or renamed file still triggers the checks about it", async () => {
  sh(at("api"), "rm", "-q", "src/b.py");
  sh(at("api"), "mv", "app/x.py", "app/y.py");
  const checks = { deleted: { run: "true", when: ["src/b.py"] }, renamed: { run: "true", when: ["app/x.py"] }, neither: { run: "true", when: ["src/a.py"] } };
  assert.deepEqual((await run(checks)).states, { deleted: "pass", renamed: "pass", neither: "skip" });
  commit(at("api"), "committed too");
  assert.deepEqual((await run(checks)).states, { deleted: "pass", renamed: "pass", neither: "skip" });
});

test("history that cannot be compared is not the same as no change", async () => {
  sh(at("api"), "checkout", "-q", "--orphan", "other");
  commit(at("api"), "unrelated");
  await assert.rejects(run({ lint: "false {files}" }), /shares no history with origin\/main/);
  const result = await run({ test: "true" });
  assert.equal(result.code, 0, "a check that does not ask is not held up");
  assert.deepEqual((result.data as { judges: unknown }).judges, [{ repo: "api", files: null }]);
  assert.match(result.text, /cannot tell whether this change edits its own checks/);
});

test("diagnostics count however the tool spells the path", async () => {
  write(at("api"), { "app/x.py": "changed" });
  const lines = ["./x.py:1: bad", "app/x.py:1: bad", `${at("api/app")}/x.py(1,2): bad`, "  --> x.py:1:2", "x.py"];
  for (const line of lines) {
    const { states } = await run({ lint: { run: `printf '%s\\n' '${line}'; exit 1`, fail_on: "changed-files" } }, {}, { subdir: "./app/" });
    assert.deepEqual(states, { lint: "fail" }, line);
  }
  const other = await run({ lint: { run: "echo x.pyc:1; exit 1", fail_on: "changed-files" } }, {}, { subdir: "app" });
  assert.deepEqual(other.states, { lint: "warn" });
});

test("long output is searched and compared whole", async () => {
  write(at("api"), { "src/a.py": "changed", "big.txt": `${"x".repeat(5_000_000)}\n`, "indented.txt": "  header\n" });
  const { states } = await run({
    early: { run: "echo src/a.py:1: bad; cat big.txt; exit 1", fail_on: "changed-files" },
    equal: { run: "cat big.txt", expect_stdout_file: "big.txt" },
    spaces: { run: "echo header", expect_stdout_file: "indented.txt" },
  });
  assert.deepEqual(states, { early: "fail", equal: "pass", spaces: "fail" });
});

test("a check that writes into another repo being verified is caught", async () => {
  makeRepo(at("web"));
  write(at("pack"), {
    "workspace.json": { id: "shop", repos: { api: { path: "../api", verify: { test: "true" } }, web: { path: "../web", verify: { test: "echo x > ../api/stray" } } } },
  });
  await register(at("pack"));
  const result = await verify(await loadPack(at("pack"), dir), { target: "api", repos: ["web"], expectClean: true });
  assert.match(result.text, /FAIL api: the checks changed stray/);
  fs.rmSync(at("api/stray"));
  const alone = await verify(await loadPack(at("pack"), dir), { target: "web", expectClean: true });
  assert.match(alone.text, /FAIL api: the checks changed stray/, "also when api is not being verified");
});

test("what an earlier repo's check generates counts as a change in the next", async () => {
  makeRepo(at("web"));
  write(at("pack"), {
    "workspace.json": { id: "shop", repos: { api: { path: "../api", verify: { gen: "echo x > ../web/new.ts" } }, web: { path: "../web", verify: { test: { run: "false", when: ["new.ts"] } } } } },
  });
  await register(at("pack"));
  assert.match((await verify(await loadPack(at("pack"), dir), { target: "api", repos: ["web"] })).text, /FAIL test: exit 1/);
});

test("one repo's pass does not cover another where nothing ran", async () => {
  makeRepo(at("web"));
  write(at("pack"), {
    "workspace.json": { id: "shop", repos: { api: { path: "../api", verify: { test: "true" } }, web: { path: "../web", verify: { test: { run: "true", when: ["components/**"] } } } } },
  });
  await register(at("pack"));
  const shop = await loadPack(at("pack"), dir);
  const both = await verify(shop, { target: "api", repos: ["web"] });
  assert.deepEqual([both.code, (both.data as { verdict: string }).verdict, (both.data as { unproven: string[] }).unproven], [1, "NOTHING RAN", ["web"]]);
  assert.match(both.text, /No check passed for web/);
  write(at("web"), { "components/a.js": "" });
  assert.equal((await verify(shop, { target: "api", repos: ["web"] })).code, 0);
});

test("a tool that is not there fails, also when only changed files count", async () => {
  const result = await run({ test: "true", lint: { run: "no-such-linter-here", fail_on: "changed-files" } });
  assert.deepEqual([result.verdict, result.states], ["FAIL", { test: "pass", lint: "fail" }]);
  assert.match(result.text, /FAIL lint: command not found/);
});

test("a change that edits its own checks is named", async () => {
  write(at("api"), { "app/check.sh": "false\n", "tests/test_a.py": "assert False\n", "tests/test_b.py": "x\n" });
  commit(at("api"), "tests");
  sh(at("api"), "push", "-q", "origin", "HEAD:refs/heads/next");
  sh(at("api"), "update-ref", "refs/remotes/origin/main", "HEAD");
  const judges = (result: { data: unknown }) => (result.data as { judges: { repo: string; files: string[] | null }[] }).judges;
  const checks = { test: "sh ./check.sh" };
  write(at("api"), { "src/a.py": "changed", "tests/test_new.py": "new" });
  assert.deepEqual(judges(await run(checks, {}, { subdir: "app" })), [], "a new test weakens nothing");
  write(at("api"), { "conftest.py": "", ".github/workflows/x.yml": "", "app/run.sh": "true\n" });
  assert.deepEqual(judges(await run({ test: "sh run.sh" }, {}, { subdir: "app" })), [{ repo: "api", files: [".github/workflows/x.yml", "app/run.sh", "conftest.py"] }], "new settings can");
  for (const file of ["conftest.py", ".github", "app/run.sh"]) fs.rmSync(at("api", file), { recursive: true });
  write(at("api"), { "app/check.sh": "true\n", "tests/test_a.py": "assert True\n" });
  fs.rmSync(at("api/tests/test_b.py"));
  const wanted = [{ repo: "api", files: ["app/check.sh", "tests/test_a.py", "tests/test_b.py"] }];
  const result = await run(checks, {}, { subdir: "app" });
  assert.deepEqual([result.verdict, judges(result)], ["PASS", wanted]);
  assert.match(result.text, /WARN what checks this change is not as it was[^\n]*app\/check\.sh/);
  assert.match(result.text, /1 warned/);
  commit(at("api"), "weaker");
  assert.deepEqual(judges(await run(checks, {}, { subdir: "app" })), wanted, "committed too");
});

test("settings under another name, or ignored by git, are named too", async () => {
  write(at("api"), {
    ".git/info/exclude": "conftest.py\nrun.sh\n.env\nnode_modules\nout\nnotes.txt\n",
    "GNUmakefile": "", ".ruff.toml": "", "conftest.py": "", "run.sh": "true\n", ".env": "", "notes.txt": "", "node_modules/x/run.sh": "", "out/run.sh": "true\n", "out/other.sh": "",
  });
  const result = await run({ test: ". ./.env; sh run.sh; sh out/run.sh; sh node_modules/x/run.sh; ls out/gone.sh || true" });
  assert.deepEqual((result.data as { judges: unknown }).judges, [
    { repo: "api", files: [".ruff.toml", "GNUmakefile", ".env (ignored by git)", "conftest.py (ignored by git)", "out/run.sh (ignored by git)", "run.sh (ignored by git)"] },
  ]);
});

test("a contract that could not be checked is in the data too", async () => {
  write(at("pack"), { "contracts/manifest.json": { watched_files: [{ repo: "gone", ref: "HEAD", file: "x.json", pinned_blob: "beef" }] } });
  const result = await verify(await pack({ test: "true" }), { target: "api" });
  assert.deepEqual((result.data as { unchecked: string[] }).unchecked, ["gone:x.json"]);
});

test("interrupting several runs in one process ends all of them", async () => {
  await pack({ test: "echo $$ > ../started-$$; sleep 2; touch ../completed-$$" });
  const server = spawn(path.join(import.meta.dirname, "../bin/kk"), ["mcp"], { cwd: at("api"), stdio: ["pipe", "ignore", "ignore"] });
  for (const id of [1, 2]) server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "kk_verify", arguments: {} } })}\n`);
  const named = (prefix: string) => fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).length;
  for (let i = 0; i < 100 && named("started-") < 2; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(named("started-"), 2);
  server.kill("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(named("completed-"), 0);
});

test("cleanliness of nothing is not a pass", async () => {
  write(at("empty"), { "workspace.json": { id: "empty", repos: {} } });
  const result = await verify(await loadPack(at("empty"), dir), { cleanlinessOnly: true });
  assert.deepEqual([result.code, (result.data as { verdict: string }).verdict], [1, "NOTHING RAN"]);
});

test("a check that hangs is stopped along with what it started", async () => {
  const started = Date.now();
  const result = await run({ test: { run: `sleep 30 & echo $! > ${at("pid")}; wait`, timeout_s: 1 } });
  assert.match(result.text, /stopped after 1s/);
  assert.ok(Date.now() - started < 10_000);
  const pid = Number(fs.readFileSync(at("pid"), "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(pid, 0));
});
