// The building half of kk-implement and kk-deliver: brief an agent from the pack, check its work with
// the repo's real commands, and send failures back to it.
import { realpathSync } from "node:fs";
import { goOn, type Models, type More, placeOf, start as startAgent, type Who } from "./agents.ts";
import { briefId, isTicket, kk, packArgs } from "./kk.ts";

const { step } = T3;

export interface BuildOptions {
  readonly repo: string;
  readonly task: string;
  readonly folder: string;
  readonly pack?: string | undefined;
  /** Who builds, in order: the next one takes over when a subscription runs out. */
  readonly models: Models;
}

const Start = Schema.Struct({
  briefing: Schema.String,
  base: Schema.NullOr(Schema.String),
  head: Schema.String,
  /** Names the brief as it was, null when the task is only a description. */
  brief: Schema.NullOr(Schema.String),
});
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

type Codec<A> = NonNullable<Parameters<typeof T3.agent<A>>[1]["returns"]>;
type Thread = { readonly threadId: string };
export interface Work {
  readonly value: typeof Built.Type;
  readonly thread: Thread;
  readonly who: Who | null;
  /** Everyone who had a hand in it. */
  readonly by: Models;
}

const FIXES = 2;

export const prepare = ({ repo, task, folder, pack }: Omit<BuildOptions, "models">, label = "") =>
  step(
    `${label}preflight`,
    { returns: Start },
    kk(folder, ["preflight", isTicket(task) ? task : repo, "--repo", repo, ...packArgs(pack)], (data) => ({
      briefing: String(data.text),
      base: (data.repos[0]?.status?.defaultRef ?? null) as string | null,
      head: String(data.repos[0]?.status?.head ?? ""),
      brief: briefId(data),
    })),
  );

/** What an agent is told that takes over another one's worktree. */
const takenOver = ({ repo, task }: BuildOptions, start: typeof Start.Type, path: string, more: string, asked: string): string =>
  [
    `Another agent worked on this in the ${repo} repo and cannot go on: ${task}`,
    `Its work is in the worktree ${path}, where you are now. Edit only there. ${more}`,
    "",
    asked,
    "",
    "What the project's pack says about this repo. Paths in it may name the main checkout; edit only your worktree.",
    "",
    start.briefing,
  ].join("\n");

const HOW = [
  "Make the smallest change that does it, with a test for each acceptance criterion and for the riskiest failure.",
  "Leave the change uncommitted. Do not push, open a pull request or change a ticket.",
  "Return the absolute path of the worktree's root, a summary, and the risks a reviewer should look at.",
].join("\n");

export const implement = (options: BuildOptions, start: typeof Start.Type) => {
  const { repo, task, folder, models } = options;
  const common = { project: folder, title: `${repo}: ${task}`, timeout: "3 hours", returns: Built };
  const afresh = (who: { readonly model?: Who }) => ({
    ...common,
    ...who,
    workspace: start.base
      ? { type: "worktree" as const, baseRef: start.base, startFromOrigin: true }
      : { type: "worktree" as const, baseRef: "HEAD" },
    brief: [
      `Implement this in the ${repo} repo, in the worktree you are in: ${task}`,
      HOW,
      "",
      "What the project's pack says about this repo. Paths in it may name the main checkout; edit only your worktree.",
      "",
      start.briefing,
    ].join("\n"),
  });
  return startAgent<typeof Built.Type>("implement", models, afresh, (who, left, name) =>
    Effect.gen(function* () {
      const path = left ? yield* placeOf(`${name}-place`, left) : null;
      if (path === null) return afresh(who);
      return {
        ...common,
        ...who,
        workspace: { type: "existing_worktree" as const, worktreePath: path },
        brief: takenOver(options, start, path, "It was cut off halfway, so read what it changed first: some of it may be unfinished.", `Finish it.\n${HOW}`),
      };
    }),
  );
};

/** Goes on with the work where it is, with another model if the builder's has run out. */
export const carryOn = <A>(
  name: string,
  options: BuildOptions,
  start: typeof Start.Type,
  work: Work,
  path: string,
  asked: { readonly timeout: string; readonly returns: Codec<A>; readonly brief: string },
  refuse?: More["refuse"],
) =>
  goOn<A>(name, work, options.models, asked, (who) => ({
    ...asked,
    ...who,
    project: options.folder,
    title: `${options.repo}: ${options.task} (taken over)`,
    workspace: { type: "existing_worktree", worktreePath: path },
    brief: takenOver(
      options,
      start,
      path,
      `It may have begun on what is asked below, so look at the files, the last commits and any pull request first, and do nothing twice. What it said when it was last done: ${work.value.summary}`,
      asked.brief,
    ),
  }), { place: path, ...(refuse ? { refuse } : {}) });

/** Sends the builder back to its own work, in the worktree it already has. */
export const rework = (name: string, options: BuildOptions, start: typeof Start.Type, work: Work, path: string, why: string) =>
  Effect.map(
    carryOn<typeof Built.Type>(name, options, start, work, path, {
      timeout: "2 hours",
      returns: Built,
      brief: `${why}\n\nWork in the same worktree (${path}) and leave the change uncommitted, then return its path, a summary and the risks again.`,
    }),
    (done): Work => ({ ...done, by: [...work.by, ...done.by.filter((who) => !work.by.some((other) => other?.instanceId === who?.instanceId && other?.model === who?.model))] }),
  );

export type Settled =
  | { readonly ok: true; readonly work: Work; readonly checked: typeof Checked.Type }
  | { readonly ok: false; readonly work: Work; readonly path: string; readonly why: string };

/** Checks the work and has failures fixed, until it passes or it is plain that it will not. */
export const settle = Effect.fn(function* (
  options: BuildOptions,
  start: typeof Start.Type,
  first: Work,
  known: string | null = null,
  label = "",
) {
  const { repo, folder, pack } = options;
  let work = first;
  let home = known;
  for (let round = 0; ; round++) {
    const { worktree } = work.value;
    const checked: typeof Checked.Type = yield* step(
      `${label}verify-${round}`,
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
    const stuck = (why: string): Settled => ({ ok: false, work, path: checked.path, why });
    // The checks pass on an untouched checkout too.
    if (checked.changed === 0) return stuck(`nothing changed in ${worktree}. The agent said: ${work.value.summary.slice(0, 400)}`);
    if (checked.changed === null || checked.editedChecks === null) {
      return stuck(`cannot tell what changed in ${worktree}: it shares no history with the default branch`);
    }
    if (checked.verdict === "PASS") return { ok: true, work, checked } satisfies Settled as Settled;
    if (checked.verdict !== "FAIL") return stuck(`no check applied to the change in ${worktree}, so nothing shows it works`);
    if (round === FIXES) return stuck(`still failing after ${FIXES} fixes, in ${worktree}: ${checked.failures.join("; ").slice(0, 600)}`);
    work = yield* rework(`${label}fix-${round + 1}`, options, start, work, checked.path, `The repo's checks fail on your change. Fix the cause, not the check.\n\n${checked.failures.join("\n\n")}`);
  }
});
