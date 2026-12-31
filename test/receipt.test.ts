import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { register } from "../src/init-setup.ts";
import { loadPack } from "../src/pack.ts";
import { receipt, type ReceiptOptions } from "../src/receipt.ts";
import { fingerprint } from "../src/receipts.ts";
import { gather, renderStatusHtml, renderStatusText, type Status } from "../src/status-html.ts";
import { verify, type VerifyOptions } from "../src/verify.ts";
import { commit, kk, makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
let n = 0;
let dir = "";
const at = (...parts: string[]) => path.join(dir, ...parts);
const setup = async (checks: Record<string, unknown>, more: Record<string, unknown> = {}) => {
  write(at("pack"), { "workspace.json": { id: "shop", repos: { api: { path: "../api", stack: "python", verify: checks } }, ...more } });
  await register(at("pack"));
};
const check = async (options: VerifyOptions = {}) => verify(await loadPack(at("pack"), dir), { target: "api", ...options });
const ask = async (options: ReceiptOptions = {}) => {
  const result = await receipt(await loadPack(at("pack"), dir), { target: "api", ...options });
  assert.equal(result.code === 0, (result.data as { verified: boolean }).verified);
  return result;
};

beforeEach(() => {
  dir = path.join(box, `case-${n++}`);
  process.env.KK_CONFIG_DIR = at("config");
  process.env.KK_DATA_DIR = at("data");
  makeRepo(at("api"), { "a.py": "a\n", "b.py": "b\n", "run.sh": "true\n" }, { remote: true });
});

test("a pass holds for the same contents, committed or not, and for nothing else", async () => {
  await setup({ test: "true" });
  assert.match((await ask()).text, /NOT VERIFIED api: never verified/);
  assert.equal(fs.existsSync(at("data/receipts")), false, "asking creates nothing");
  write(at("api"), { "a.py": "edited\n", "new.py": "new\n" });
  assert.match((await check()).text, /^receipt 1 for api$/m);
  assert.match((await ask()).text, /^VERIFIED api: receipt 1 of/);

  write(at("api"), { "a.py": "edited again\n" });
  const stale = await ask();
  assert.equal(stale.code, 1);
  assert.match(stale.text, /files are not the ones of receipt 1[^]*Run kk verify/);
  write(at("api"), { "a.py": "edited\n" });
  assert.equal((await ask()).code, 0, "back to what was checked");

  const head = commit(at("api"), "the same files");
  assert.equal((await ask()).code, 0);
  assert.equal((await ask({ commit: head.slice(0, 10) })).code, 0);
  assert.equal((await ask({ commit: "HEAD~1" })).code, 1);
  await assert.rejects(ask({ commit: "nope" }), /has no commit nope/);
  write(at("api"), { "stray.txt": "" });
  assert.equal((await ask()).code, 1, "an untracked file counts");
  assert.equal((await ask({ commit: head })).code, 0, "but not for the commit");
});

test("the fingerprint is the one the commit will have, whatever changed", async () => {
  const repo = at("api");
  write(repo, { ".gitattributes": "*.txt text eol=lf\n", "crlf.txt": "one\r\n", "-dash": "x", "new\nline": "x", "it's ü.py": "x", "a.py": "changed" });
  fs.chmodSync(at("api/run.sh"), 0o755);
  fs.rmSync(at("api/b.py"));
  write(repo, { "b.py/inside": "a folder now" });
  fs.symlinkSync("a.py", at("api/link"));
  const nested = makeRepo(at("sub"));
  sh(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", nested, "nested");
  sh(repo, "add", "a.py");
  const before = await fingerprint(repo);
  const objects = sh(repo, "count-objects");
  await fingerprint(repo);
  assert.equal(sh(repo, "count-objects"), objects, "writes nothing into the repo");
  const head = commit(repo, "all of it");
  assert.equal(await fingerprint(repo), before);
  assert.equal(await fingerprint(repo, head), before);

  const seen = new Set([before]);
  const differs = async (what: string) => {
    const now = await fingerprint(repo);
    assert.ok(!seen.has(now), what);
    seen.add(now);
  };
  fs.chmodSync(at("api/run.sh"), 0o644);
  await differs("mode");
  fs.rmSync(at("api/link"));
  fs.symlinkSync("run.sh", at("api/link"));
  await differs("link");
  write(repo, { "nested/README.md": "edited" });
  await differs("inside a nested repo");
  write(repo, { "nested/README.md": "edited twice" });
  await differs("inside a nested repo again");
  fs.rmSync(at("api/a.py"));
  await differs("deleted");
});

test("the newest run decides, and a quick one does not stand in for a full one", async () => {
  await setup({ test: "test ! -e ../fail", build: "true" });
  await check({ fast: true });
  assert.match((await ask()).text, /only checked with --fast/);
  assert.equal((await ask({ fast: true })).code, 0);
  await check();
  assert.equal((await ask()).code, 0);
  write(dir, { fail: "" });
  await check({ fast: true });
  assert.match((await ask()).text, /it failed test, receipt 3/);
  fs.rmSync(at("fail"));
  await check({ fast: true });
  assert.equal((await ask()).code, 1, "a quick pass does not undo it for the full suite");
  await check();
  assert.equal((await ask()).code, 0);
  const history = kk(at("api"), ["receipt", "--history"]).out.trim().split("\n");
  assert.deepEqual(history.map((line) => line.split(" ")[0]), ["PASS", "PASS", "FAIL", "PASS", "PASS"]);
});

test("other checks, another base or nothing run is not verified", async () => {
  await setup({ lint: { run: "true", when: ["*.md"] }, test: "true" });
  write(at("api"), { "a.py": "x" });
  await check();
  assert.equal((await ask()).code, 0);
  await setup({ lint: { run: "true", when: ["*.md"] }, test: "echo other" });
  assert.match((await ask()).text, /configured differently/);
  await check();
  commit(at("api"), "work");
  assert.equal((await ask()).code, 0);
  sh(at("api"), "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.match((await ask()).text, /another base/);
  await setup({ lint: { run: "true", when: ["*.md"] } });
  await check();
  assert.match((await ask()).text, /no check passed/);
});

test("what the checks changed was not what they checked", async () => {
  await setup({ test: "echo junk > junk.txt" });
  assert.match((await check()).text, /receipt 1 for api, which does not count/);
  fs.rmSync(at("api/junk.txt"));
  assert.match((await ask()).text, /its files changed while the checks ran, receipt 1/);
  fs.rmSync(at("data"), { recursive: true });
  await setup({ test: "echo formatted > a.py" });
  await check();
  assert.match((await ask()).text, /NOT VERIFIED api: its files are not the ones of receipt 1[^\n]*the checks changed a\.py/);
  await check();
  assert.equal((await ask()).code, 0);
});

test("agent files and unequal copies count as they are now, and warnings are kept", async () => {
  await setup({ test: "sh run.sh" }, { client_clean: true, parity: [{ name: "same", source: { repo: "api", file: "a.py" }, copies: [{ repo: "web", file: "a.py" }] }] });
  makeRepo(at("web"), { "a.py": "a\n" });
  write(at("pack"), { "workspace.json": { ...JSON.parse(fs.readFileSync(at("pack/workspace.json"), "utf8")), repos: { api: { path: "../api", verify: { test: "sh run.sh" } }, web: { path: "../web" } } } });
  await register(at("pack"));
  write(at("api"), { "run.sh": "true # edited\n" });
  assert.equal((await check()).code, 0);
  assert.match((await ask()).text, /^VERIFIED[^]*WARN what checks it: edited run\.sh/);
  write(at("web"), { "a.py": "moved\n" });
  assert.match((await ask()).text, /^VERIFIED[^]*FAIL same: /);
  assert.equal((await ask()).code, 1);
  await check();
  write(at("web"), { "a.py": "a\n" });
  assert.match((await ask()).text, /it failed copies/);
});

test("edits git was told to ignore are seen", async () => {
  await setup({ test: "true" });
  await check();
  for (const hide of ["assume-unchanged", "skip-worktree"]) {
    sh(at("api"), "update-index", `--${hide}`, "a.py");
    assert.equal((await ask()).code, 0, hide);
    write(at("api"), { "a.py": "hidden edit\n" });
    assert.equal(sh(at("api"), "status", "--porcelain"), "");
    assert.equal((await ask()).code, 1, hide);
    write(at("api"), { "a.py": "a\n" });
    sh(at("api"), "update-index", `--no-${hide}`, "a.py");
  }
  sh(at("api"), "update-index", "--skip-worktree", "b.py");
  fs.rmSync(at("api/b.py"));
  assert.equal((await ask()).code, 1, "gone, and nobody said why");
  sh(at("api"), "config", "core.sparseCheckout", "true");
  assert.equal((await ask()).code, 0, "a sparse checkout");
  await setup({ test: "sh run.sh" });
  sh(at("api"), "update-index", "--assume-unchanged", "run.sh");
  assert.match((await check()).text, /WARN what checks this[^\n]*run\.sh \(git was told not to watch it\)/);
});

test("a repo lying in the checkout is read without running what its config names", async () => {
  await setup({ test: "true" });
  const other = makeRepo(at("api/other"), { ".gitattributes": "* filter=evil\n", "x.txt": "x" });
  sh(other, "config", "filter.evil.clean", `touch ${at("ran")}; cat`);
  write(other, { "x.txt": "edited" });
  await check();
  assert.equal((await ask()).code, 0);
  write(other, { "x.txt": "edited again" });
  assert.equal((await ask()).code, 1);
  assert.equal(fs.existsSync(at("ran")), false);
});

test("a review kept in the repo's own pack does not end the receipt", async () => {
  write(at("api"), { ".kkuhinja/workspace.json": { id: "own", repos: { api: { path: "..", verify: { test: "true" } } } } });
  await register(at("api/.kkuhinja"));
  const own = (...args: string[]) => kk(at("api"), [...args, "--pack", "own"]);
  const changed = () => JSON.parse(own("receipt", "api", "--json").out).repos[0].changed;
  commit(at("api"), "the pack");
  sh(at("api"), "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(own("verify", "api").code, 0);
  write(at("api"), { ".kkuhinja/reviews/one.md": "fine" });
  assert.equal(own("receipt", "api").code, 0);
  assert.equal(changed(), false, "a review is no change to review");
  commit(at("api"), "with the review");
  assert.equal(changed(), false);
  assert.equal(own("receipt", "api", "--commit", "HEAD").code, 0);
  for (const file of [".kkuhinja/reviews/run.sh", ".kkuhinja/reviews/AGENTS.md", ".kkuhinja/reviews/deeper/one.md", ".kkuhinja/rules.md", "reviews/one.md"]) {
    write(at("api"), { [file]: "x" });
    assert.equal(own("receipt", "api").code, 1, file);
    assert.equal(changed(), true, file);
    fs.rmSync(at("api", file));
  }
});

test("a receipt that cannot be saved does not hide the result", async () => {
  await setup({ test: "echo secret-output; false" });
  write(at("data"), { receipts: "a file in the way" });
  const result = await check();
  assert.equal(result.code, 1);
  assert.match(result.text, /WARN no receipt was saved/);
  fs.rmSync(at("data/receipts"));
  await check();
  assert.ok(!fs.readFileSync(at("data/receipts/shop.sqlite")).includes("secret-output"), "output is not kept");
});

const status = async () => gather(await loadPack(at("pack"), dir));
const lineOf = (now: Status, repo = "api") => renderStatusText(now).split("\n").find((line) => line.startsWith(`${repo} `))!;

test("status says how the newest run ended and when, and points to kk receipt for now", async () => {
  await setup({ test: "test ! -e ../fail" });
  const ended = async (state: string, quick: boolean) => {
    const now = await status();
    const { createdAt } = now.repos[0]!.receipt!;
    const line = lineOf(now);
    assert.ok(line.includes(`last verify ended ${state}, receipt `), line);
    assert.ok(line.includes(`${createdAt.slice(0, 16).replace("T", " ")} UTC${quick ? ", --fast;" : ";"}`), line);
    assert.match(line, /; for the code as it is now: kk receipt api$/);
  };
  await check();
  await ended("pass", false);
  write(at("api"), { "a.py": "edited since\n" });
  assert.equal((await ask()).code, 1);
  await ended("pass", false);
  assert.doesNotMatch(lineOf(await status()), /\bverified\b|\bpassed\b/i, "an old pass is not a claim about now");
  await check({ fast: true });
  await ended("pass", true);
  write(dir, { fail: "" });
  await check();
  await ended("fail", false);
  await setup({ lint: { run: "true", when: ["*.md"] } });
  await check();
  await ended("nothing", false);
  await setup({ test: "echo junk > junk.txt" });
  await check();
  await ended("moved", false);
});

test("status lists a repo that was never verified or is not on this machine, and creates nothing", async () => {
  await setup({ test: "true" }, { repos: { api: { path: "../api", verify: { test: "true" } }, gone: { path: "../gone" } } });
  const before = await status();
  assert.deepEqual(before.repos.map((repo) => [repo.id, repo.receipt]), [["api", null], ["gone", null]]);
  assert.match(lineOf(before), /clean  never verified on this machine$/);
  assert.match(lineOf(before, "gone"), /not on this machine  never verified/);
  for (const shown of [renderStatusText(before), renderStatusHtml(before)]) assert.doesNotMatch(shown, /\bpass/);
  assert.equal(fs.existsSync(at("data/receipts")), false);

  await check();
  fs.renameSync(at("api"), at("moved-away"));
  assert.match(lineOf(await status()), /not on this machine  last verify ended pass, receipt 1 /);
});

test("status gives the newest receipt as JSON, and the page says what the text says, escaped", async () => {
  await setup({ test: "true" }, { repos: { api: { path: "../api", verify: { test: "true" } }, web: { path: "../web" } } });
  makeRepo(at("web"), { "a.py": "a\n" });
  await check({ fast: true });
  await check();
  const { repos } = JSON.parse(kk(at("api"), ["status", "--json"]).out) as Status;
  assert.deepEqual(repos.map((repo) => repo.receipt && [repo.receipt.id, repo.receipt.state, repo.receipt.fast]), [[2, "pass", false], null]);

  const now = await status();
  const html = renderStatusHtml(now);
  assert.ok(html.includes(`<td>${lineOf(now).slice(lineOf(now).indexOf("last verify"))}</td>`));
  assert.ok(html.includes("<td>never verified on this machine</td>"));
  now.repos[0]!.receipt!.createdAt = "<b>&";
  assert.ok(!renderStatusHtml(now).includes("<b>"));
});
