// One task, in a worktree of its own: brief the agent from the pack, let it build, then check the
// result with the repo's real commands. Failures go back to the same agent twice. Nothing is
// pushed and no pull request is opened.
//
//   t3 workflow start kk-implement --key <task> --input '{"repo":"api","task":"AB-12","folder":"/path/to/repo","model":{"instanceId":"<provider>","model":"<model>"}}'
import { implement, prepare, settle } from "./kk-lib/build.ts";
import { Model } from "./kk-lib/kk.ts";

const { workflow, title, stop } = T3;

const Payload = Schema.Struct({
  repo: Schema.String,
  /** A ticket with a brief in the pack, or a description of the work. */
  task: Schema.String,
  /** The repo's folder, which is also its T3 project. */
  folder: Schema.String,
  pack: Schema.optional(Schema.String),
  model: Schema.optional(Model),
});
workflow(
  "kk-implement",
  { version: 5, payload: Payload },
  Effect.fn(function* (payload) {
    yield* title(`${payload.repo}: ${payload.task}`);
    const start = yield* prepare(payload);
    const settled = yield* settle(payload, start, yield* implement(payload, start));
    if (!settled.ok) return yield* stop(settled.why);
    const { work, checked } = settled;
    return { ...work.value, editedChecks: checked.editedChecks, receipt: checked.receipt, thread: work.thread.threadId };
  }),
);
