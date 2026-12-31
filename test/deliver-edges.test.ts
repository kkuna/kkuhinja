import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PR, approved, blocking, BRIEF, model, reviewer, deliver, steps } from "./deliver-play.ts";
import { commit, write } from "./helpers.ts";
import { api, box, built, pack, play, start, worktree } from "./workflow-engine.ts";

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

test("deliver notices a commit on top of the approved one", async () => {
  const tree = worktree("one-more");
  play.answers = ["Leave it"];
  await deliver(tree, (n) => write(tree, { "a.py": `one more ${n}\n` }));
  const usual = play.agent;
  play.agent = (call) => {
    const said = usual(call);
    if (call.name.endsWith("-deliver")) write(tree, { "a.py": "and another\n" }), commit(tree, "and another");
    return said;
  };
  play.answers = [PR];
  assert.match((await start("kk-deliver", { repo: "api", task: "D-1", folder: api, model, reviewer })).stop, /is what was approved, but [0-9a-f]{40} came after it\. Look at https/);

  play.agent = (call) => (call.name.endsWith("-deliver") ? { ...(usual(call) as object), pullRequest: "https://example.test/somewhere" } : usual(call));
  play.answers = [PR];
  assert.equal((await start("kk-deliver", { repo: "api", task: "D-1", folder: api, model, reviewer })).pullRequestChecked, false, "an address nobody can look up");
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

test("another model takes over when a subscription runs out, and the reviewer stays a different one", async () => {
  const tree = worktree("fallback");
  const spare = { instanceId: "spare", model: "s" };
  const run = (more: object) => start("kk-deliver", { repo: "api", task: "Do it", folder: api, model, fallback: [spare], ...more });
  const out = new Error("You've hit your usage limit. Try again later.");
  let edits = 0;
  const work = () => (write(tree, { "a.py": `fallback ${++edits}\n` }), built(tree));
  const who = () => play.calls.map((call) => [call.name, (call.model as typeof model | undefined)?.instanceId ?? "same thread"]);

  // Runs out at the start: the spare one builds, and the first one, which cannot, reviews last.
  play.agent = (call) => (call.model === undefined || (call.model as typeof model).instanceId === "builder" ? out : call.name.includes("review") ? approved : work());
  play.answers = ["Leave it"];
  assert.match((await run({})).stop, /left uncommitted/);
  assert.deepEqual(who(), [["implement", "builder"], ["implement-model-2", "spare"], ["round-1-review", "builder"], ["round-1-review-model-2", "spare"]]);

  // Runs out later: a new agent goes on in the same worktree, and is told what there is.
  play.calls = [];
  play.answers = ["Leave it"];
  play.agent = (call) => {
    if (call.name.endsWith("-review")) return call.name.startsWith("round-1") ? { ...approved, verdict: "request changes", findings: [blocking] } : approved;
    return call.name === "round-1-rework" ? out : work();
  };
  assert.match((await run({})).stop, /left uncommitted/);
  assert.deepEqual(who(), [["implement", "builder"], ["round-1-review", "spare"], ["round-1-rework", "same thread"], ["round-1-rework-handover", "spare"], ["round-2-review", "builder"]]);
  const handover = play.calls[3]!.brief;
  assert.ok(handover.includes(tree) && handover.includes("Do it") && /Wrong sum/.test(handover) && /B-01 Rule/.test(handover));
  assert.equal(play.calls[3]!.project, api);

  // T3 already knows: nobody is started in vain.
  write(box, { "limits.json": { accounts: [{ id: "env:builder", limits: { windows: [{ label: "Weekly", remainingPercent: 1, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] } }] } });
  play.calls = [];
  play.answers = ["Leave it"];
  play.agent = (call) => (call.name.endsWith("-review") ? approved : work());
  await run({ reviewer });
  assert.deepEqual(who(), [["implement", "spare"], ["round-1-review", "reader"]]);
  write(box, { "limits.json": "{}" });

  // Any other failure is not a reason to switch. The second try pauses the run if it fails too.
  play.calls = [];
  play.answers = ["Leave it"];
  let first = true;
  play.agent = (call) => (call.name === "implement" && first ? ((first = false), new Error("the agent crashed")) : call.name.endsWith("-review") ? approved : work());
  await run({});
  assert.deepEqual(who().slice(0, 2), [["implement", "builder"], ["implement-again", "builder"]]);
});
