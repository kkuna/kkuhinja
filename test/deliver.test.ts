import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { commit, sh, write } from "./helpers.ts";
import { type AgentCall, api, box, built, pack, play, start, worktree } from "./workflow-engine.ts";

const PR = "Open a pull request";
const approved = { verdict: "approve", head: "", base: "origin/main", criteria: [{ id: "AC-1", holds: "yes", evidence: "a" }], findings: [], questions: [], dismissed: [], notChecked: [] };
const blocking = { title: "Wrong sum", location: "a.py:1", trigger: "t", impact: "i", breaks: "AC-1", fix: "add", blocking: true };
const BRIEF = "# D-1 Deliver\n\n- **Primary Repo(s):** `api`\n\n- **AC-1:** one\n";
const model = { instanceId: "builder", model: "b" };
const reviewer = { instanceId: "reader", model: "r" };
/** Plays the builder in `tree`: `edit` runs each time it is asked to work, `review` each time a reviewer is. */
const deliver = async (tree: string, edit: (n: number, call: AgentCall) => void, review: (n: number) => object = () => approved, task = "D-1") => {
  write(pack, { "plans/D-1.md": BRIEF });
  let [edits, reviews] = [0, 0];
  play.agent = (call) => {
    if (call.name.endsWith("-review")) return review(++reviews);
    if (call.name.endsWith("-deliver")) return { commit: commit(tree, "delivered"), pullRequest: call.brief.includes("open a pull request") ? "https://example.test/pr/1" : null };
    edit(++edits, call);
    return built(tree);
  };
  return start("kk-deliver", { repo: "api", task, folder: api, model, reviewer });
};
const steps = () => play.calls.map((call) => call.name);

test("deliver builds, checks, reviews, asks, and then commits exactly what was approved", async () => {
  const tree = worktree("deliver");
  play.answers = [PR];
  const result = await deliver(tree, () => write(tree, { "a.py": "delivered\n", "new.py": "x\n" }));
  assert.deepEqual([result.pullRequest, result.commit, result.rounds], ["https://example.test/pr/1", sh(tree, "rev-parse", "HEAD"), 1]);
  assert.deepEqual(steps(), ["implement", "round-1-review", "round-1-deliver"]);
  assert.deepEqual(play.calls.map((call) => call.model), [model, reviewer, undefined]);
  assert.equal(play.calls[2]!.thread !== undefined && play.calls[1]!.thread === undefined, true, "the builder goes on, the reviewer starts fresh");
  assert.equal(play.asked.length, 1);
  assert.equal(play.asked[0]!.data.worktree, tree);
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

test("deliver asks when the checks keep failing or nothing was done", async () => {
  const tree = worktree("failing");
  assert.match((await deliver(tree, () => write(tree, { broken: "" }))).stop, /still failing after 2 fixes/);
  assert.match(play.asked[0]!.title, /stuck/);
  fs.rmSync(path.join(tree, "broken"));
  play.answers = ["Another round"];
  assert.match((await deliver(tree, () => {})).stop, /nothing changed/);
});

test("deliver does not use an approval for another brief or other files", async () => {
  const tree = worktree("moved-on");
  const edit = (n: number) => write(tree, { "a.py": `moved on ${n}\n` });
  play.answers = [{ choice: PR, meanwhile: () => write(pack, { "plans/D-1.md": `${BRIEF}- **AC-2:** two\n` }) }, "Leave it"];
  const both = { ...approved, criteria: [...approved.criteria, { id: "AC-2", holds: "yes", evidence: "b" }] };
  assert.match((await deliver(tree, edit, (n) => (n === 1 ? approved : both))).stop, /left uncommitted/);
  assert.deepEqual(steps(), ["implement", "round-1-review", "round-1-rework", "round-2-review"]);
  assert.match(play.calls[2]!.brief, /The brief changed[^]*AC-2/);

  play.calls = [];
  play.answers = [{ choice: PR, meanwhile: () => write(tree, { "a.py": "someone else\n" }) }, "Leave it"];
  await deliver(tree, edit);
  assert.deepEqual(steps(), ["implement", "round-1-review", "round-2-review"], "reviewed again, not delivered");

  play.answers = ["Commit only"];
  const swapped = await deliver(tree, edit, () => approved).then(() => {
    const usual = play.agent;
    play.agent = (call) => (call.name.endsWith("-deliver") ? (write(tree, { "a.py": "slipped in\n" }), usual(call)) : usual(call));
    play.answers = ["Commit only"];
    return start("kk-deliver", { repo: "api", task: "D-1", folder: api, model, reviewer });
  });
  assert.match(swapped.stop, /does not hold what was approved/);
});

test("a person can send approved work back, and a plain description is given to the reviewer", async () => {
  const tree = worktree("sent-back");
  play.answers = [{ choice: "Send it back", reason: "shorter names" }, "Commit only"];
  const result = await deliver(tree, (n) => write(tree, { "a.py": `sent back ${n}\n` }), () => approved, "Rename the thing");
  assert.equal(result.rounds, 2);
  assert.match(play.calls.find((call) => call.name === "round-1-rework")!.brief, /sent it back: shorter names/);
  assert.match(play.calls.find((call) => call.name === "round-1-review")!.brief, /What was asked for: Rename the thing/);
});

test("deliver does not start on a subscription that is used up", async () => {
  const tree = worktree("limits");
  const windows = (label: string, remainingPercent: number, hours: number) => ({
    accounts: [{ id: "env:reader", limits: { windows: [{ label, remainingPercent, resetsAt: new Date(Date.now() + hours * 3_600_000).toISOString() }] } }],
  });
  const run = () => deliver(tree, () => write(tree, { "a.py": "limits\n" }));
  write(box, { "limits.json": windows("Session", 0, 1) });
  assert.match((await run()).stop, /not started: reader has 0% of its session limit left until/);
  assert.equal(play.calls.length, 0);
  for (const fine of [windows("Session", 0, -1), windows("One model", 0, 1), windows("Weekly", 40, 1), "not json"]) {
    write(box, { "limits.json": fine });
    assert.match((await run()).stop, /left uncommitted/);
  }
});
