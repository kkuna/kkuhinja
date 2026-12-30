import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { readBrief, readRules } from "../src/brief.ts";
import { checkAllParity, checkPins, contractStatus, pinContract, readManifest, syncContracts } from "../src/contracts.ts";
import { diagnose } from "../src/doctor.ts";
import { register } from "../src/init-setup.ts";
import { acquire } from "../src/locks.ts";
import { decide } from "../src/memory.ts";
import { loadPack } from "../src/pack.ts";
import { checkPollution } from "../src/pollution.ts";
import { preflight, type PreflightData } from "../src/preflight.ts";
import type { Pack } from "../src/types.ts";
import { verify } from "../src/verify.ts";
import { Refusal } from "../src/util.ts";
import { commit, kk, makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
let n = 0;
let dir = "";
const packDir = () => path.join(dir, "pack");
const load = (cwd = dir): Promise<Pack> => loadPack(packDir(), cwd);
const at = (...parts: string[]) => path.join(dir, ...parts);

const RULES = `# Rules

Intro [global] text.

## BLOCK rules

- **[global] B-01 Everywhere:** applies to all.
- **[backend] B-02 Ordered:** do these
  1. first
  2. second

- **[web] B-03 Web only:** no.
- **[backend, web] B-04 Both:** yes.

## DEPRECATED / DO NOT COPY

| Scope | Pattern | Where | Why | Instead |
|---|---|---|---|---|
| \`[backend]\` | old_client() | api/src | leaks sockets | new_client() |
| \`[web]\` | jQuery | web | gone | fetch |
`;

beforeEach(() => {
  dir = path.join(box, `case-${n++}`);
  process.env.KK_CONFIG_DIR = at("config");
  process.env.KK_DATA_DIR = at("data");
  makeRepo(at("api"), { "schema.json": "{}\n", "src/a.py": "" }, { remote: true });
  makeRepo(at("api-admin"), { "vendored/schema.json": "{}\n" });
  write(packDir(), {
    "rules.md": RULES,
    "notes/api.md": "Run migrations first.",
    "plans/AB-1.md":
      "# AB-1 Rotate webhook secrets\n- **Primary Repo(s):** `api-admin`\n\n## Goal\nRotate the webhook signing secret.\n\n## Acceptance Criteria\n- **AC-1:** old secret works for a day\n\n## Other\nlong text",
    "plans/TEMPLATE.md": "# template",
    "workspace.json": {
      id: "shop",
      repos: {
        api: { path: "../api", rule_tags: ["backend"], memory: "notes/api.md", contracts: ["contracts/api.md"] },
        "api-admin": { path: "../api-admin", rule_tags: ["web"] },
      },
    },
  });
});

test("rules are picked by tag and keep their continuation lines", async () => {
  const rules = readRules(await load(), new Set(["global", "backend"]));
  assert.deepEqual(rules.block.map((rule) => /B-0\d/.exec(rule)![0]), ["B-01", "B-02", "B-04"]);
  assert.match(rules.block[1]!, /\n {2}1\. first\n {2}2\. second$/);
  assert.equal(rules.deprecated.length, 1);
  assert.equal(readRules(await load(), null).block.length, 4);
});

test("no rule is lost to how it is written", async () => {
  write(packDir(), {
    "rules.md": `## Block

<!-- - **[global] Example:** not a rule. -->
- No tag at all
- [backend] Tag without bold
1. **[backend] Numbered**
- **[backend] Wrapped** first
second line, not indented
- **[nobody] Unknown tag**

Closing words.

## Do not copy

| Scope | Pattern | Where | Why | Instead |
|---|---|---|---|---|
| api | bare scope | x | y | z |
| \`backend\` | ticks only | x | y | z |
`,
  });
  const pack = await load();
  const rules = readRules(pack, new Set(["global", "backend", "api"]));
  assert.deepEqual(rules.block, ["No tag at all", "[backend] Tag without bold", "**[backend] Numbered**", "**[backend] Wrapped** first\n  second line, not indented"]);
  assert.equal(rules.deprecated.length, 2);
  assert.ok((await diagnose(pack)).some((finding) => /tag nobody/.test(finding.text)));
});

test("headings inside a section divide it, and a section is known by whole words", async () => {
  write(packDir(), {
    "rules.md": "## BLOCK\n\n### Auth\n\n- **[global] One:** x\n\n## Notes on blockchain\n\n- not a rule\n\n## DEPRECATED blocks\n\n| Scope | P |\n|---|---|\n| [global] | old |\n",
  });
  const rules = readRules(await load(), null);
  assert.deepEqual([rules.block.length, rules.deprecated.length], [1, 1]);
});

test("a brief names whole repo ids only, and the template is not a brief", async () => {
  const pack = await load();
  assert.deepEqual(readBrief(pack, "ab-1")!.repos, ["api-admin"]);
  assert.equal(readBrief(pack, "TEMPLATE"), null);
  assert.equal(readBrief(pack, "../rules"), null);
});

test("pin, drift, sync", async () => {
  const pack = await load();
  await pinContract(pack, "api:schema.json", { group: "schema" });
  assert.deepEqual((await checkPins(pack)).map((pin) => pin.state), ["ok"]);
  assert.equal(readManifest(pack).watched_files[0]!.ref, "default");

  // A local commit is not the default branch yet.
  write(at("api"), { "schema.json": '{"a":1}\n' });
  commit(at("api"), "grow schema");
  assert.equal((await contractStatus(pack)).code, 0);
  sh(at("api"), "push", "-q", at("api.origin"), "HEAD:refs/heads/next");
  sh(at("api"), "update-ref", "refs/remotes/origin/main", "HEAD");
  const drifted = await contractStatus(pack);
  assert.equal(drifted.code, 1);
  assert.match(drifted.text, /drifted +\[schema\] api:schema\.json \(\w+ -> \w+: \w+ grow schema\)/);

  await assert.rejects(syncContracts(pack, [], false), Refusal);
  assert.match((await syncContracts(pack, ["api:schema.json"], false)).text, /1 pin moved/);
  assert.equal((await contractStatus(pack)).code, 0);
  assert.equal(readManifest(pack).watched_files[0]!.group, "schema");

  sh(at("api"), "rm", "-q", "schema.json");
  commit(at("api"), "drop schema");
  sh(at("api"), "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal((await checkPins(pack))[0]!.state, "missing");
  assert.equal((await syncContracts(pack, [], true)).code, 1);
});

test("a v1 manifest keeps the fields kk does not know", async () => {
  const blob = sh(at("api"), "rev-parse", "HEAD:schema.json");
  write(packDir(), {
    "contracts/manifest.json": {
      schema_version: 1,
      last_synced: "2020-01-01",
      extra: "kept",
      watched_files: [{ repo: "api", ref: "HEAD", file: "schema.json", contract_doc: "contracts/api.md", pinned_commit: "0000000", pinned_blob: "beef" }],
    },
  });
  const pack = await load();
  assert.equal((await checkPins(pack))[0]!.state, "drifted");
  await syncContracts(pack, [], true);
  const saved = JSON.parse(fs.readFileSync(path.join(packDir(), "contracts/manifest.json"), "utf8"));
  assert.equal(saved.extra, "kept");
  assert.notEqual(saved.last_synced, "2020-01-01");
  assert.equal(saved.watched_files[0].pinned_blob, blob);
});

test("a WORKTREE pin sees uncommitted edits", async () => {
  const pack = await load();
  await pinContract(pack, "api:schema.json", { ref: "WORKTREE" });
  write(at("api"), { "schema.json": "edited" });
  assert.equal((await checkPins(pack))[0]!.state, "drifted");
});

test("a pin whose branch is gone needs attention, and one on disk needs no commit", async () => {
  sh(at("api"), "branch", "short-lived");
  await pinContract(await load(), "api:schema.json", { ref: "short-lived" });
  sh(at("api"), "branch", "-D", "short-lived");
  assert.match((await preflight(await load(), { target: "api" })).text, /CONTRACT missing +api:schema\.json \(ref short-lived not found\)/);

  fs.mkdirSync(at("fresh"));
  sh(at("fresh"), "init", "-q");
  write(at("fresh"), { "spec.txt": "one" });
  write(at("pack2"), { "workspace.json": { id: "fresh", repos: { fresh: { path: "../fresh" } } } });
  const fresh = await loadPack(at("pack2"), dir);
  await pinContract(fresh, "fresh:spec.txt", { ref: "WORKTREE" });
  assert.equal((await checkPins(fresh))[0]!.state, "ok");
  write(at("fresh"), { "spec.txt": "two" });
  assert.equal((await checkPins(fresh))[0]!.state, "drifted");
});

test("copies must equal their source; a glob that finds none passes", async () => {
  const rule = (file: string, extra = {}) => ({
    name: "schema",
    source: { repo: "api", file: "schema.json" },
    copies: [{ repo: "api-admin", file, ...extra }],
  });
  const states = async (file: string, extra = {}) => {
    write(process.env.KK_CONFIG_DIR!, { "overrides/shop.json": { parity: [rule(file, extra)] } });
    return (await checkAllParity(await load())).map((copy) => copy.state);
  };
  assert.deepEqual(await states("**/schema.json"), ["ok"]);
  write(at("api-admin"), { "vendored/schema.json": "{ }\n" });
  assert.deepEqual(await states("**/schema.json"), ["different"]);
  assert.deepEqual(await states("**/none.json"), []);
  assert.deepEqual(await states("none.json"), ["missing"]);
  assert.deepEqual(await states("none.json", { optional: true }), []);
});

test("agent files are found uncommitted, committed on the branch, and as hooks", async () => {
  write(at("api"), { "AGENTS.md": "theirs" });
  commit(at("api"), "their own agents file");
  sh(at("api"), "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.deepEqual(await checkPollution(await load()), []);

  sh(at("api"), "checkout", "-q", "-b", "feature");
  write(at("api"), { "AGENTS.md": "edited, but tracked before", ".claude/settings.json": "{}" });
  sh(at("api"), "add", ".claude");
  sh(at("api"), "commit", "-q", "-m", "oops");
  write(at("api"), { "docs/PR-review-notes.md": "", "docs/fine.md": "" });
  write(at("api/.git/hooks"), { "pre-commit": "#!/bin/sh\n", "pre-push": "#!/bin/sh\ncommand -v git-lfs\n" });
  const found = (await checkPollution(await load())).map((entry) => entry.path).sort();
  sh(at("api"), "mv", "schema.json", "GEMINI.md");
  assert.ok((await checkPollution(await load())).some((entry) => entry.path === "GEMINI.md"), "a rename is a new file too");
  sh(at("api"), "mv", "GEMINI.md", "schema.json");
  assert.deepEqual(found, [".claude/settings.json", ".git/hooks/pre-commit", "docs/PR-review-notes.md"]);

  write(process.env.KK_CONFIG_DIR!, {
    "overrides/shop.json": { pollution_policy: { allow: ["api:.claude/**", "api:docs/*review*", "api:.git/hooks/*"] } },
  });
  assert.deepEqual(await checkPollution(await load()), []);
});

test("agent files are found on a branch without shared history", async () => {
  sh(at("api"), "checkout", "-q", "--orphan", "other");
  write(at("api"), { "AGENTS.md": "x" });
  commit(at("api"), "unrelated");
  assert.deepEqual((await checkPollution(await load())).map((entry) => entry.path), ["AGENTS.md"]);
});

test("preflight for a ticket brings its repo, rules, decisions and brief", async () => {
  const pack = await load();
  await decide(pack, { title: "Webhook secret rotation", body: "Accept both secrets for a day.", cite: ["api:src/a.py"] });
  const result = await preflight(pack, { target: "ab-1" });
  const data = result.data as PreflightData;
  assert.deepEqual(data.repos.map((repo) => repo.id), ["api-admin"]);
  assert.equal(data.verify, "kk verify AB-1");
  assert.equal(data.decisions.length, 1);
  assert.match(result.text, /B-03 Web only/);
  assert.doesNotMatch(result.text, /B-02/);
  assert.match(result.text, /long text/);

  const compact = await preflight(pack, { target: "AB-1", compact: true });
  assert.match(compact.text, /AC-1/);
  assert.doesNotMatch(compact.text, /long text/);
  assert.ok(compact.text.length < result.text.length);
  const api = await preflight(pack, { target: "api", compact: true });
  assert.match(api.text, /B-02 Ordered.*\n {2}1\. first\n {2}2\. second/, "blocking rules are never cut");
});

test("preflight for a repo includes its notes, contracts and drift", async () => {
  write(at("api"), { "src/a.py": "dirty" });
  await pinContract(await load(), "api:schema.json", { ref: "WORKTREE" });
  write(at("api"), { "schema.json": "changed" });
  const { text } = await preflight(await load(), { target: "api" });
  assert.match(text, /Run migrations first\./);
  assert.match(text, /contracts\/api\.md/);
  assert.match(text, /2 uncommitted files/);
  assert.match(text, /CONTRACT drifted +api:schema\.json/);
});

test("a pack cannot point its notes or briefs outside itself", async () => {
  write(dir, { "secret.md": "private" });
  const config = JSON.parse(fs.readFileSync(path.join(packDir(), "workspace.json"), "utf8"));
  config.repos.api.memory = "../secret.md";
  write(packDir(), { "workspace.json": config });
  await assert.rejects(preflight(await load(), { target: "api" }), /outside/);
  fs.symlinkSync(at("secret.md"), path.join(packDir(), "plans/AB-2.md"));
  assert.throws(() => readBrief({ root: packDir(), repos: [] } as unknown as Pack, "AB-2"), /outside/);
});

test("preflight warns about a lock only when it is in the way", async () => {
  const pack = await load();
  acquire(pack, { repo: "api", paths: ["src"], owner: "someone" });
  const conflicts = async (paths: string[]) =>
    ((await preflight(pack, { target: "api", paths })).data as PreflightData).conflicts.length;
  assert.equal(await conflicts([]), 1);
  assert.equal(await conflicts(["src/a.py"]), 1);
  assert.equal(await conflicts(["schema.json"]), 0);
  assert.equal(await conflicts([".", "schema.json"]), 1);
});

test("a repo misspelt in a brief is named", async () => {
  write(packDir(), { "plans/AB-3.md": "# AB-3 x\n- **Primary Repo(s):** `apii`\n" });
  assert.match((await preflight(await load(), { target: "AB-3" })).text, /BRIEF plans\/AB-3\.md names apii/);
  await assert.rejects(verify(await load(), { target: "AB-3" }), /names apii, which is no repo/);
});

test("preflight handles unknown targets, missing repos and tickets without a brief", async () => {
  const pack = await load(at("api"));
  await assert.rejects(preflight(pack, { target: "nonsense" }), /not a repo or a brief/);
  assert.equal(((await preflight(await load(), { target: "AB-99", repos: ["api"] })).data as PreflightData).verify, "kk verify AB-99 --repo api");
  const { text } = await preflight(pack, { target: "AB-99" });
  assert.match(text, /none in plans\//);
  assert.match(text, /B-02/, "falls back to the repo the caller is in");
  fs.rmSync(at("api-admin"), { recursive: true });
  assert.match((await preflight(await load(), { target: "api-admin" })).text, /MISSING/);
});

test("the CLI: a worktree of a repo gets its pack, and lists take several values", async () => {
  await register(packDir());
  sh(at("api"), "worktree", "add", "-q", "-b", "wt", at("wt"));
  const run = kk(at("wt"), ["preflight", "--no-fetch", "--paths", "src/a.py", "schema.json"]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^pack shop \(sidecar\)/);
  assert.ok(run.out.includes(`${at("wt")} on wt @`), run.out);
  const json = JSON.parse(kk(at("wt"), ["preflight", "--no-fetch", "--json"]).out) as PreflightData;
  assert.equal(json.repos[0]!.path, at("wt"));
  assert.equal(json.pack.trusted, true);
});
