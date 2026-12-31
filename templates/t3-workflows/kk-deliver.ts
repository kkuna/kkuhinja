// One task from brief to a commit or pull request: build, check, a fresh review, and then a person
// decides. Findings go back to the builder. Work that stays stuck is put to the person too. Nothing
// is committed or pushed before they say so, and nothing is ever merged.
//
//   t3 workflow start kk-deliver --key <task> --input '{"repo":"api","task":"AB-12","folder":"/path/to/repo","model":{"instanceId":"<provider>","model":"<model>"},"reviewer":{"instanceId":"<provider>","model":"<model>"}}'
import { available, type Models, modelsOf, namesOf, reviewersOf } from "./kk-lib/agents.ts";
import { carryOn, implement, prepare, rework, type Settled, settle, type Work } from "./kk-lib/build.ts";
import { briefId, commitOf, headsOf, isTicket, kk, Model, packArgs } from "./kk-lib/kk.ts";
import { review } from "./kk-lib/review.ts";

const { workflow, step, ask, title, stop } = T3;

const Payload = Schema.Struct({
  repo: Schema.String,
  /** A ticket with a brief in the pack, or a description of the work. */
  task: Schema.String,
  /** The repo's folder, which is also its T3 project. */
  folder: Schema.String,
  pack: Schema.optional(Schema.String),
  model: Schema.optional(Model),
  /** Reviews the work. Default: the first model that did not build it, if there is one. With a `fallback`, also when this one built it. */
  reviewer: Schema.optional(Model),
  /** Who takes over, in order, when a subscription runs out. */
  fallback: Schema.optional(Schema.Array(Model)),
});
const Delivered = Schema.Struct({ commit: Schema.String, pullRequest: Schema.NullOr(Schema.String) });

/** How often a review may send the work back before a person is asked. */
const RETURNS = 2;
const PULL_REQUEST = "Open a pull request";
const COMMIT = "Commit only";
const BACK = "Send it back";
const LEAVE = "Leave it";
const AGAIN = "Another round";

workflow(
  "kk-deliver",
  { version: 2, payload: Payload },
  Effect.fn(function* (payload, run) {
    const { repo, task, folder, pack, model } = payload;
    const models = modelsOf(model, payload.fallback);
    const options = { ...payload, models };
    // A named reviewer is only replaced by someone who was named as well.
    const reviewers = (builders: Models): Models =>
      payload.reviewer && !payload.fallback?.length ? [payload.reviewer] : reviewersOf(payload.reviewer, models, builders);
    /** The brief and the files as they are now, to hold against what was approved. */
    const current = (label: string, place: string) =>
      Effect.gen(function* () {
        const brief = yield* step(
          `${label}brief-now`,
          { returns: Schema.NullOr(Schema.String) },
          kk(folder, ["preflight", isTicket(task) ? task : repo, "--repo", repo, "--no-fetch", ...packArgs(pack)], briefId),
        );
        const files = yield* step(
          `${label}files-now`,
          { returns: Schema.Struct({ tree: Schema.String, verified: Schema.Boolean }) },
          kk(place, ["receipt", repo, ...packArgs(pack)], (data) => ({ tree: String(data.repos[0].tree), verified: data.verified === true })),
        );
        return { brief, ...files };
      });
    yield* title(`Deliver ${repo}: ${task}`);
    // Without anyone to build or to review there is no point in starting.
    for (const [name, who] of [["limits", models], ["reviewer-limits", reviewers([model ?? null])]] as const) {
      const left = yield* available(name, who);
      if (left.models.length === 0) return yield* stop(`not started: ${left.why.join("; ")}`);
    }

    let start = yield* prepare(options);
    let work: Work = yield* implement(options, start);
    let home: string | null = null;
    let returns = 0;
    for (let round = 1; ; round++) {
      const label = `round-${round}-`;
      const settled: Settled = yield* settle(options, start, work, home, label);
      work = settled.work;
      const place: string = settled.ok ? settled.checked.path : settled.path;
      home = place;
      let why: string;
      let stuck: string | null = null;
      if (!settled.ok) {
        why = `Your change is not there yet: ${settled.why}`;
        stuck = settled.why;
      } else {
        const found = yield* review(
          { repo, folder, worktree: place, pack, models: reviewers(work.by), ...(isTicket(task) ? { task } : { asked: task }) },
          run.id,
          label,
        );
        const points = [
          ...found.refused,
          ...found.findings.map((f) => `${f.blocking ? "Blocking: " : ""}${f.title} (${f.location}). Trigger: ${f.trigger} Impact: ${f.impact} Smallest fix: ${f.fix}`),
          ...found.questions.map((question) => `Question: ${question}`),
        ];
        if (found.verdict === "approve" && found.checks.passed) {
          const answer = yield* ask(`${label}approve`, {
            title: `${repo}: ${task} is built, checked and reviewed. What now?`,
            choices: [PULL_REQUEST, COMMIT, BACK, LEAVE],
            data: { summary: work.value.summary, risks: work.value.risks, worktree: place, builtBy: namesOf(work.by), reviewedBy: found.by, warnings: found.checks.warnings, notes: points, review: found.file },
            timeout: "7 days",
          });
          if (Option.isNone(answer) || answer.value.choice === LEAVE) return yield* stop(`approved by review, left uncommitted in ${place}`);
          if (answer.value.choice === BACK) {
            returns = 0;
            why = `The person who asked for this sent it back${answer.value.reason ? `: ${answer.value.reason}` : ". They gave no reason, so reread what was asked and the reviewer's notes."}${points.length > 0 ? `\n\nThe reviewer noted:\n\n${points.join("\n\n")}` : ""}`;
          } else {
            // The answer may come days later. It was about this brief and these files.
            const now = yield* current(label, place);
            if (now.brief !== found.brief) {
              // Only what was asked is new: the worktree still starts where it did.
              const { briefing, brief } = yield* prepare(options, `${label}new-`);
              start = { ...start, briefing, brief };
              why = `The brief changed after your work was reviewed. Make the change match it as it is now.\n\n${start.briefing}`;
            } else if (now.tree !== found.tree || !now.verified) {
              // Edited since: whoever did it, it needs checks and a review of its own.
              continue;
            } else {
              const wanted = answer.value.choice === PULL_REQUEST;
              const sent = yield* carryOn<typeof Delivered.Type>(`${label}deliver`, options, start, work, place, {
                timeout: "1 hour",
                returns: Delivered,
                brief: [
                  `The person who asked for this approved it. Commit the files in ${place} exactly as they are now, untracked ones included, on the branch you are on. Change nothing in them.`,
                  "Follow the repo's own conventions for commit messages.",
                  wanted
                    ? "Then push the branch and open a pull request, with what changed, why, and how it was checked. Do not merge it."
                    : "Do not push anything.",
                  "Return the full id of the commit, and the pull request's address or null.",
                ].join("\n"),
              }, (name) =>
                Effect.map(current(`${name}-`, place), (then) =>
                  then.brief === found.brief && then.tree === found.tree && then.verified ? null : "the brief or the files changed after they were approved, so the approval no longer counts",
                ),
              );
              const { pullRequest } = sent.value;
              const commit = sent.value.commit.trim().toLowerCase();
              const committed = yield* step(
                `${label}delivered`,
                { returns: Schema.String },
                kk(place, ["receipt", repo, "--commit", commit, ...packArgs(pack)], (data) => String(data.repos[0].tree)),
              );
              if (committed !== found.tree) {
                return yield* stop(`${commit} does not hold what was approved${pullRequest ? `, and ${pullRequest} shows it` : ""}. Look at it before you merge: a commit hook or the agent changed the files`);
              }
              // The commit is right. So must be what the branch and the pull request show.
              const last = yield* step(
                `${label}last-commits`,
                { returns: Schema.Struct({ branch: Schema.NullOr(Schema.String), request: Schema.NullOr(Schema.Array(Schema.String)) }) },
                Effect.promise(async () => ({ branch: await commitOf(place, "HEAD"), request: pullRequest ? await headsOf(place, pullRequest) : [] })),
              );
              const other = [last.branch, ...(pullRequest ? (last.request ?? []) : [])].find((id) => !id?.startsWith(commit));
              if (other !== undefined) return yield* stop(`${commit} is what was approved, but ${other} came after it${pullRequest ? `. Look at ${pullRequest} before you merge` : ""}`);
              if (wanted && !pullRequest) return yield* stop(`committed as ${commit} in ${place}, but no pull request was opened`);
              // Not every host lets git ask for a pull request, and not every address is one.
              return { commit, pullRequest, pullRequestChecked: pullRequest !== null && (last.request?.length ?? 0) > 0, worktree: place, review: found.file, rounds: round };
            }
          }
        } else {
          returns++;
          why = `A reviewer looked at your change and it is not ready. Check each point against the code first: fix what is right, and say in your summary why you left the rest.\n\n${points.join("\n\n") || `The review ended as "${found.verdict}" without saying why. The checks were ${found.checks.passed ? "passed" : "not shown to pass"}.`}`;
          if (returns > RETURNS) stuck = `the review sent it back ${returns} times: ${points.join("; ").slice(0, 600)}`;
        }
      }
      if (stuck !== null) {
        const answer = yield* ask(`${label}stuck`, {
          title: `${repo}: ${task} is stuck. Go on?`,
          choices: [AGAIN, LEAVE],
          data: { why: stuck, worktree: place, summary: work.value.summary },
          timeout: "7 days",
        });
        if (Option.isNone(answer) || answer.value.choice === LEAVE) return yield* stop(`stuck, left in ${place}: ${stuck}`);
        returns = 0;
        if (answer.value.reason) why = `${why}\n\nThe person who asked for this says: ${answer.value.reason}`;
      }
      work = yield* rework(`${label}rework`, options, start, work, place, why);
    }
  }),
);
