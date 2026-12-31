import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { installGlobal, installWorkflows } from "../src/install.ts";
import { sandbox } from "./helpers.ts";

const box = sandbox();
let home = "";
let n = 0;
beforeEach(() => {
  home = path.join(box, `home-${n++}`);
  fs.mkdirSync(home);
  process.env.HOME = home;
});

test("install-global links once and is safe to repeat", () => {
  assert.equal((installGlobal().data as { linked: string[] }).linked.length, 5);
  assert.equal((installGlobal().data as { linked: string[] }).linked.length, 0);
  assert.ok(fs.existsSync(path.join(home, ".claude/skills/kkuhinja/SKILL.md")));
  assert.ok(fs.statSync(path.join(home, ".local/bin/kk")).mode & 0o100);
});

test("install-global replaces nothing and links nothing when one place is taken", () => {
  fs.mkdirSync(path.join(home, ".gemini/config/skills/kkuhinja"), { recursive: true });
  assert.throws(() => installGlobal(), /something else already/);
  assert.equal(fs.existsSync(path.join(home, ".local/bin/kk")), false);
  fs.rmSync(path.join(home, ".gemini"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
  fs.symlinkSync("/nowhere/kk", path.join(home, ".local/bin/kk"));
  assert.throws(() => installGlobal(), /something else already/, "a dangling link is still someone's");
});

test("install-workflows updates its own files and keeps edited ones", () => {
  const dir = path.join(home, ".t3/workflows");
  const written = (options = {}) => (installWorkflows(options).data as { written: string[] }).written;
  assert.deepEqual(written({ only: ["kk-review"] }), ["kk-lib/agents.ts", "kk-lib/build.ts", "kk-lib/kk.ts", "kk-lib/review.ts", "kk-lib/usage.ts", "kk-review.ts"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["kk-lib", "kk-review.ts"]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "kk-lib/kk.ts"), "utf8"), /\{\{/);
  assert.deepEqual(written(), ["kk-deliver.ts", "kk-drift.ts", "kk-implement.ts"]);
  fs.appendFileSync(path.join(dir, "kk-review.ts"), "// mine\n");
  assert.deepEqual(written(), []);
  assert.match(fs.readFileSync(path.join(dir, "kk-review.ts"), "utf8"), /mine/);
  assert.deepEqual(written({ force: true }), ["kk-review.ts"]);
  assert.throws(() => installWorkflows({ only: ["nope"] }), /no workflow nope/);
});
