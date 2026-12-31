import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { PR, approved, blocking, model, reviewer, deliver, steps } from "./deliver-play.ts";
import { sh, write } from "./helpers.ts";
import { play, worktree } from "./workflow-engine.ts";

test("deliver builds, checks, reviews, asks, and then commits exactly what was approved", async () => {
  const tree = worktree("deliver");
  play.answers = [PR];
  const result = await deliver(tree, () => write(tree, { "a.py": "delivered\n", "new.py": "x\n" }));
  assert.equal(result.pullRequestChecked, true);
  assert.deepEqual([result.pullRequest, result.commit, result.rounds], ["https://example.test/pull/1", sh(tree, "rev-parse", "HEAD"), 1]);
  assert.deepEqual(steps(), ["implement", "round-1-review", "round-1-deliver"]);
  assert.deepEqual(play.calls.map((call) => call.model), [model, reviewer, undefined]);
  assert.equal(play.calls[2]!.thread !== undefined && play.calls[1]!.thread === undefined, true, "the builder goes on, the reviewer starts fresh");
  assert.equal(play.asked.length, 1);
  assert.equal(play.asked[0]!.data.worktree, tree);
  assert.deepEqual([play.asked[0]!.data.builtBy, play.asked[0]!.data.reviewedBy], ["b", "r"]);
  assert.match(fs.readFileSync(result.review, "utf8"), /\*\*Brief:\*\* as of `[0-9a-f]{12}`/);
});

test("deliver leaves everything as it is unless told otherwise, and never pushes for a commit", async () => {
  const tree = worktree("leave");
  const edit = () => write(tree, { "a.py": "leave\n" });
  assert.match((await deliver(tree, edit)).stop, /left uncommitted in .*leave/, "no answer is no");
  play.answers = ["Leave it"];
  assert.match((await deliver(tree, edit)).stop, /left uncommitted/);
  assert.equal(sh(tree, "status", "--porcelain"), "M a.py");
  play.answers = ["Commit only"];
  play.calls = [];
  assert.equal((await deliver(tree, edit)).pullRequest, null);
  assert.match(play.calls.at(-1)!.brief, /Do not push/);
});

test("deliver sends findings back, has the fix reviewed afresh, and asks once it goes round in circles", async () => {
  const tree = worktree("returned");
  play.answers = ["Commit only"];
  const once = await deliver(tree, (n) => write(tree, { "a.py": `returned ${n}\n` }), (n) => (n === 1 ? { ...approved, verdict: "request changes", findings: [blocking] } : approved));
  assert.equal(once.rounds, 2);
  assert.deepEqual(steps(), ["implement", "round-1-review", "round-1-rework", "round-2-review", "round-2-deliver"]);
  assert.match(play.calls[2]!.brief, /Blocking: Wrong sum \(a\.py:1\)/);
  assert.equal(play.asked.length, 1);

  const circles = worktree("circles");
  play.calls = [];
  play.asked = [];
  play.answers = [{ choice: "Another round", reason: "use the other API" }];
  const stuck = await deliver(circles, (n) => write(circles, { "a.py": `circles ${n}\n` }), () => ({ ...approved, verdict: "request changes", findings: [blocking] }));
  assert.match(stuck.stop, /stuck, left in .*circles: the review sent it back 3 times: Blocking: Wrong sum/);
  assert.equal(play.asked.length, 2);
  assert.equal(steps().filter((name) => name.endsWith("-review")).length, 6);
  assert.match(play.calls.find((call) => call.name === "round-3-rework")!.brief, /says: use the other API/);
});
