// One task, in a worktree of its own: brief the agent from the pack, let it build, then check the
// result with the repo's real commands. Failures go back to the same agent twice. Nothing is
// pushed and no pull request is opened.
//
//   t3 workflow start kk-implement --key <task> --input '{"repo":"api","task":"AB-12","folder":"/path/to/repo","model":{"instanceId":"<provider>","model":"<model>"}}'
import { realpathSync } from "node:fs";
import { kk, packArgs } from "./kk-lib/kk.ts";

const { workflow, step, agent, title, stop } = T3;

const Payload = Schema.Struct({
  repo: Schema.String,
  /** A ticket with a brief in the pack, or a description of the work. */
  task: Schema.String,
  /** The repo's folder, which is also its T3 project. */
  folder: Schema.String,
  pack: Schema.optional(Schema.String),
  /** Who does it, as T3 names its providers and models. Needed when the project has no default model. */
  model: Schema.optional(Schema.Struct({ instanceId: Schema.String, model: Schema.String })),
});
const Start = Schema.Struct({ briefing: Schema.String, base: Schema.NullOr(Schema.String), head: Schema.String });
const Built = Schema.Struct({
  worktree: Schema.String,
  summary: Schema.String,
  risks: Schema.Array(Schema.String),
});
const Checked = Schema.Struct({
  verdict: Schema.String,
  path: Schema.String,
  /** Null when there is no default branch to compare with. */
  changed: Schema.NullOr(Schema.Number),
  /** Tests, CI and settings the change edited: they decide what a pass is worth. Null when unknown. */
  editedChecks: Schema.NullOr(Schema.Array(Schema.String)),
  /** kk's receipt for exactly these contents. Null when it has none that counts. */
  receipt: Schema.NullOr(Schema.Number),
  failures: Schema.Array(Schema.String),
});

const FIXES = 2;

workflow(
  "kk-implement",
  { version: 4, payload: Payload },
  Effect.fn(function* (payload) {
    const { repo, task, folder, pack, model } = payload;
    yield* title(`${repo}: ${task}`);
    const ticket = /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(task);
    const start = yield* step(
      "preflight",
      { returns: Start },
      kk(folder, ["preflight", ticket ? task : repo, "--repo", repo, ...packArgs(pack)], (data) => ({
        briefing: String(data.text),
        base: (data.repos[0]?.status?.defaultRef ?? null) as string | null,
        head: String(data.repos[0]?.status?.head ?? ""),
      })),
    );

    let built = yield* agent("implement", {
      project: folder,
      title: `${repo}: ${task}`,
      ...(model ? { model } : {}),
      workspace: start.base
        ? { type: "worktree", baseRef: start.base, startFromOrigin: true }
        : { type: "worktree", baseRef: "HEAD" },
      timeout: "3 hours",
      returns: Built,
      brief: [
        `Implement this in the ${repo} repo, in the worktree you are in: ${task}`,
        "Make the smallest change that does it, with a test for each acceptance criterion and for the riskiest failure.",
        "Leave the change uncommitted. Do not push, open a pull request or change a ticket.",
        "Return the absolute path of the worktree's root, a summary, and the risks a reviewer should look at.",
        "",
        "What the project's pack says about this repo. Paths in it may name the main checkout; edit only your worktree.",
        "",
        start.briefing,
      ].join("\n"),
    });

    let home: string | null = null;
    for (let round = 0; ; round++) {
      const { worktree } = built.value;
      const checked: typeof Checked.Type = yield* step(
        `verify-${round}`,
        { returns: Checked },
        kk(worktree, ["verify", repo, ...packArgs(pack)], (data) => {
          const path = String(data.revisions[0]?.path ?? "");
          // Otherwise a wrong path would have the untouched main checkout pass in its place.
          if (path !== realpathSync(worktree)) throw new Error(`checked ${path}, but the work is in ${worktree}`);
          if (path === realpathSync(folder)) throw new Error("the agent worked in the main checkout, not in a worktree");
          // The first worktree still holds the failure, and nobody would look there again.
          if (home !== null && path !== home) throw new Error(`the fix was made in ${path}, but the work is in ${home}`);
          // Without a default branch kk compares with HEAD, and would not see what was committed.
          if (start.base === null && !(start.head && String(data.revisions[0].head).startsWith(start.head))) {
            throw new Error(`HEAD moved in ${path}, and without a remote kk cannot see what was committed`);
          }
          return {
            verdict: String(data.verdict),
            path,
            changed: data.revisions[0].changed as number | null,
            editedChecks: data.judges.some((entry: any) => entry.files === null) ? null : (data.judges.flatMap((entry: any) => entry.files.map(String)) as string[]),
            receipt: (data.receipts[0]?.state === "pass" ? data.receipts[0].id : null) as number | null,
            failures: [
              ...data.checks.filter((check: any) => check.state === "fail").map((check: any) => `${check.name}: ${check.detail}\n${check.digest.join("\n")}`),
              ...data.parity.map((copy: any) => `${copy.copy} ${copy.detail}`),
              ...data.pollution.map((entry: any) => `agent file ${entry.repo}: ${entry.path}`),
            ],
          };
        }),
      );
      home = checked.path;
      // The checks pass on an untouched checkout too.
      if (checked.changed === 0) return yield* stop(`nothing changed in ${worktree}. The agent said: ${built.value.summary.slice(0, 400)}`);
      if (checked.changed === null || checked.editedChecks === null) {
        return yield* stop(`cannot tell what changed in ${worktree}: it shares no history with the default branch`);
      }
      if (checked.verdict === "PASS") return { ...built.value, editedChecks: checked.editedChecks, receipt: checked.receipt, thread: built.thread.threadId };
      if (checked.verdict !== "FAIL") return yield* stop(`no check applied to the change in ${worktree}, so nothing shows it works`);
      if (round === FIXES) {
        return yield* stop(`still failing after ${FIXES} fixes, in ${worktree}: ${checked.failures.join("; ").slice(0, 600)}`);
      }
      built = yield* agent(`fix-${round + 1}`, {
        thread: built.thread,
        timeout: "2 hours",
        returns: Built,
        brief: `The repo's checks fail on your change. Fix the cause, not the check, in the same worktree (${checked.path}), then return the same fields again.\n\n${checked.failures.join("\n\n")}`,
      });
    }
  }),
);
