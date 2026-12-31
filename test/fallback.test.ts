// Who takes over when a subscription runs out, and what happens after any other failure.
import assert from "node:assert/strict";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { approved, blocking, model, reviewer, steps, who } from "./deliver-play.ts";
import { commit, write } from "./helpers.ts";
import { type AgentCall, api, box, built, play, start, worktree } from "./workflow-engine.ts";

const spare = { instanceId: "spare", model: "s" };
const run = (more: object = {}, name = "kk-deliver") => start(name, { repo: "api", task: "Do it", folder: api, model, fallback: [spare], ...more });
const usedUp = new Error("You've hit your session limit \u00B7 resets 3pm");
const back = { ...approved, verdict: "request changes", findings: [blocking] };
const isReview = (call: AgentCall) => call.name.includes("-review");
const limits = (instance: string | null, remainingPercent = 1) =>
  write(box, {
    "limits.json": { accounts: instance ? [{ id: `env:${instance}`, limits: { windows: [{ label: "Weekly", remainingPercent, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] } }] : [] },
  });
/** Plays builders in a worktree of its own: `failures` says which calls fail, and how. */
const cast = (name: string, failures: Record<string, Error>, review: (call: AgentCall) => object = () => approved) => {
  const tree = worktree(name);
  let edits = 0;
  write(box, { "thread-of-implement.json": { thread: { worktreePath: tree } } });
  play.agent = (call) => {
    if (failures[call.name]) return failures[call.name];
    if (isReview(call)) return review(call);
    if (call.name.includes("-deliver")) return { commit: commit(tree, "delivered"), pullRequest: null };
    write(tree, { "a.py": `${name} ${++edits}\n` });
    return built(tree);
  };
  play.answers = ["Leave it"];
  return tree;
};
beforeEach(() => limits(null));

test("a builder that runs out halfway is followed by another one in the same worktree", async () => {
  const tree = cast("halfway", { implement: usedUp });
  assert.match((await run()).stop, /left uncommitted/);
  assert.deepEqual(who(), [["implement", "builder"], ["implement-2", "spare"], ["round-1-review", "builder"]]);
  assert.deepEqual(play.calls[1]!.workspace, { type: "existing_worktree", worktreePath: tree });
  assert.match(play.calls[1]!.brief, /cut off halfway[^]*Finish it[^]*B-01 Rule/);
  assert.equal(play.asked[0]!.data.builtBy, "b, s", "both had a hand in it");
});

test("a builder that never got a worktree is followed by one that starts afresh", async () => {
  cast("afresh", { implement: new Error("the agent could not be started: usage limit reached") });
  await run();
  assert.equal(play.calls[1]!.workspace!.type, "worktree");
  assert.equal(play.asked[0]!.data.builtBy, "s");
  assert.deepEqual(who()[2], ["round-1-review", "builder"]);

  play.calls = [];
  cast("no-worktree", { implement: usedUp });
  write(box, { "thread-of-implement.json": { thread: { worktreePath: null } } });
  await run();
  assert.equal(play.calls[1]!.workspace!.type, "worktree");

  play.calls = [];
  cast("unreadable", { implement: usedUp });
  write(box, { "thread-of-implement.json": "not json" });
  await assert.rejects(run(), /could not read thread/, "work that may be there is not passed over");
  assert.deepEqual(steps(), ["implement"]);
});

test("a later handover goes on in the same worktree, and further rounds stay with the new agent", async () => {
  const tree = cast("later", { "round-1-rework": usedUp }, (call) => (/^round-[12]-/.test(call.name) ? back : approved));
  play.answers = ["Commit only"];
  const result = await run();
  assert.equal(result.rounds, 3);
  assert.deepEqual(who(), [
    ["implement", "builder"],
    ["round-1-review", "spare"],
    ["round-1-rework", "same thread"],
    ["round-1-rework-2", "spare"],
    ["round-2-review", "builder"],
    ["round-2-rework", "same thread"],
    ["round-3-review", "builder"],
    ["round-3-deliver", "same thread"],
  ]);
  const handover = play.calls[3]!;
  assert.deepEqual([handover.project, handover.workspace], [api, { type: "existing_worktree", worktreePath: tree }]);
  assert.deepEqual(play.asked[0]!.data.builtBy, "b, s", "a rework adds to who built it");
  assert.match(handover.brief, /Do it[^]*do nothing twice[^]*Wrong sum[^]*B-01 Rule/);
  for (const call of [play.calls[5]!, play.calls[7]!]) assert.deepEqual(call.thread, { threadId: "thread-of-round-1-rework-2" });
});

test("only a used-up subscription hands work over", async () => {
  const cut = (text: string) => `the agent's turn was cut short: failed: ${text}`;
  const over = ["You've hit your weekly limit", "You've hit your Opus limit", "You\u2019ve hit your usage limit.", "You're out of extra usage", "You're out of usage credits", "429 Too Many Requests", "You exceeded your current quota", "insufficient_quota", "5-hour limit reached", "You are out of free messages"];
  const not = [
    cut("the process crashed"),
    cut("Disk quota exceeded"),
    cut("context window limit reached"),
    cut("You've reached your context window limit"),
    "the agent's turn was stopped: interrupted",
    "the agent's turn was stopped: it was not done after 3 hours",
    `${cut("You've hit your usage limit")}; its turn could not be stopped`,
    "the agent's result did not fit: no quota",
  ];
  const second = async (text: string) => {
    play.calls = [];
    play.asked = [];
    play.answers = ["Leave it"];
    const failures: Record<string, Error> = { implement: new Error(text) };
    play.agent = (call) => failures[call.name] ?? new Error("the agent's turn was stopped: enough");
    write(box, { "thread-of-implement.json": { thread: { worktreePath: box } } });
    const result = await run({}, "kk-implement");
    return { result, steps: steps() };
  };
  for (const text of over) assert.deepEqual((await second(text)).steps, ["implement", "implement-2"], text);
  for (const text of not) {
    const { result, steps: did } = await second(text);
    assert.deepEqual(did, ["implement"], text);
    assert.match(play.asked[0]!.title, /stopped before it was done/);
    assert.ok(result.stop.includes(text), "the person's no ends the run");
  }

  // T3's own reading decides when the message does not tell, but not over a person's stop.
  const failing = async (text: string) => {
    play.calls = [];
    play.answers = ["Leave it", "Leave it"];
    // Read as full before the start, and as used up afterwards.
    play.agent = (call) => (limits("builder"), call.name === "implement" ? new Error(text) : new Error("the agent's turn was stopped: enough"));
    limits("builder", 50);
    await run({}, "kk-implement");
    return steps();
  };
  assert.deepEqual(await failing("no words for it"), ["implement", "implement-2"]);
  assert.deepEqual(await failing("the agent's turn was stopped: interrupted"), ["implement"]);
});

test("after another failure a person decides, and the agent goes on in its own thread", async () => {
  cast("crash", { implement: new Error("it crashed"), "round-1-rework": new Error("it crashed") }, (call) => (call.name.startsWith("round-1") ? back : approved));
  play.answers = [{ choice: "Try again", reason: "the disk was full" }, "Try again", "Leave it"];
  await run();
  assert.deepEqual(who(), [
    ["implement", "builder"],
    ["implement-2", "same thread"],
    ["round-1-review", "spare"],
    ["round-1-rework", "same thread"],
    ["round-1-rework-2", "same thread"],
    ["round-2-review", "spare"],
  ]);
  assert.deepEqual(play.calls[1]!.thread, { threadId: "thread-of-implement" });
  assert.match(play.calls[1]!.brief, /cut off[^]*the disk was full/);
  assert.match(play.calls[4]!.brief, /Wrong sum/, "what was asked is said again");
});

test("with nobody left a person decides, and everyone may be tried again", async () => {
  cast("nobody", { implement: usedUp, "implement-2": usedUp, "implement-3": usedUp });
  write(box, { "thread-of-implement-2.json": { thread: { worktreePath: path.join(box, "nobody") } } });
  play.answers = ["Try again", "Leave it"];
  await run();
  assert.deepEqual(who().slice(0, 4), [["implement", "builder"], ["implement-2", "spare"], ["implement-3", "same thread"], ["implement-4", "builder"]]);
  assert.match(play.asked[0]!.data.why, /session limit/);
});

test("nobody is started on a subscription T3 knows to be used up", async () => {
  cast("known", {});
  limits("builder");
  await run({ reviewer });
  assert.deepEqual(who(), [["implement", "spare"], ["round-1-review", "reader"]]);
});

test("a reviewer that had to build does not review while another model can", async () => {
  const third = { instanceId: "third", model: "t" };
  cast("own-work", { implement: usedUp });
  await run({ reviewer: spare, fallback: [spare, third] });
  assert.deepEqual(who(), [["implement", "builder"], ["implement-2", "spare"], ["round-1-review", "third"]]);

  // Without anyone to fall back on, a named reviewer is not replaced.
  play.calls = [];
  play.asked = [];
  cast("empty-list", { "round-1-review": usedUp });
  assert.match((await run({ reviewer, fallback: [] })).stop, /round-1-review was not done/);
  assert.deepEqual(who(), [["implement", "builder"], ["round-1-review", "reader"]]);
});

test("a replacement that cannot be started is started again, and never sent into the old thread", async () => {
  const tree = cast("no-start", { implement: usedUp, "implement-2": new Error("the agent could not be started: no connection") });
  play.answers = [{ choice: "Try again", reason: "the network is back" }, "Leave it"];
  await run();
  assert.deepEqual(who().slice(0, 3), [["implement", "builder"], ["implement-2", "spare"], ["implement-3", "spare"]]);
  assert.deepEqual(play.calls[2]!.workspace, { type: "existing_worktree", worktreePath: tree });
  assert.match(play.calls[2]!.brief, /Finish it[^]*the network is back/);
});

test("no answer ends the run, and says where the work is", async () => {
  const tree = cast("silence", { implement: new Error("it crashed"), "round-1-rework": new Error("it crashed") }, () => back);
  play.answers = [];
  assert.match((await run()).stop, /implement was not done, in thread thread-of-implement: .*it crashed/);
  assert.deepEqual(steps(), ["implement"]);
  play.answers = ["Try again"];
  const { stop } = await run();
  assert.ok(stop.startsWith(`round-1-rework was not done, in ${tree}, in thread thread-of-implement`), stop);
});

test("a delivery that is tried again holds only for what was approved", async () => {
  const tree = cast("days-later", { "round-1-deliver": new Error("the agent's turn was stopped: interrupted") });
  play.answers = ["Commit only", { choice: "Try again", meanwhile: () => write(tree, { "a.py": "slipped in\n" }) }];
  assert.match((await run()).stop, /round-1-deliver was not done, in .*days-later.*the approval no longer counts/);
  assert.equal(steps().at(-1), "round-1-deliver", "nobody was asked to commit it");

  play.calls = [];
  play.answers = ["Commit only", "Try again"];
  assert.match((await run()).commit, /^[0-9a-f]{40}$/);
  assert.equal(steps().at(-1), "round-1-deliver-2");
});
