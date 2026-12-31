// One reviewer for one change, held to the pack's rules and the ticket's criteria. The verdict is
// written to the pack's reviews folder and nowhere else: not to the repo, not to the pull request.
//
// Without a `change` it reviews the files as they are in `worktree`, committed or not. That is what
// kk-implement leaves behind.
//
//   t3 workflow start kk-review --key <change> --input '{"repo":"api","task":"AB-12","folder":"/path/to/repo","change":"pull request 41","model":{"instanceId":"<provider>","model":"<model>"}}'
import { modelsOf } from "./kk-lib/agents.ts";
import { Model } from "./kk-lib/kk.ts";
import { review } from "./kk-lib/review.ts";

const { workflow, title } = T3;

const Payload = Schema.Struct({
  repo: Schema.String,
  folder: Schema.String,
  /** A pull request, a branch, a commit or a range. An approval of anything vaguer does not count. */
  change: Schema.optional(Schema.String),
  /** Instead of a change: the checkout whose files to review as they are. Default: `folder`. */
  worktree: Schema.optional(Schema.String),
  task: Schema.optional(Schema.String),
  pack: Schema.optional(Schema.String),
  model: Schema.optional(Model),
  /** Who takes over, in order, when a subscription runs out. */
  fallback: Schema.optional(Schema.Array(Model)),
});
workflow(
  "kk-review",
  { version: 7, payload: Payload },
  Effect.fn(function* (payload, run) {
    yield* title(`Review ${payload.repo}: ${payload.change ?? "files on disk"}`);
    const { findings, questions: _questions, ...result } = yield* review({ ...payload, models: modelsOf(payload.model, payload.fallback) }, run.id);
    return { ...result, findings: findings.length };
  }),
);
