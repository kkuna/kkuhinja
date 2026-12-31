# kkuhinja files on disk

- **Verdict:** request changes
- **Reviewed:** files on disk, contents `2f91c2b74f00a74dfe3c397df67527fde0fba6e13d756d3f3a368744b51f284d` against `3bd5bea75e2e276732fbbe95560a8ea910f866d0`
- **Checks:** passed: receipt 9 of 2026-12-31 18:38 UTC. Warnings: what checks it: edited test/workflows.test.ts

## Acceptance criteria

| AC | Holds | Evidence |
|---|---|---|


## Confirmed issues

### Blocking: Files that changed during the review can still be reported as having passed checks (`templates/t3-workflows/kk-review.ts:189-191 (with the `checks` line at 215 and the return at 237)`)

- **Trigger:** In a review of files on disk, the files are edited while the agent runs and `kk verify` then passes on the edited contents, for example when another agent fixes a failure during the review (timeout up to 2 hours).
- **Impact:** `checked` is the receipt of the after-contents, which nobody is shown to have reviewed. The review file says `Reviewed: files that changed meanwhile` next to `Checks: passed: receipt N`, and the run returns `checks.passed: true` with `tree: null`. For `request changes` or `needs discussion` there is no refusal line either. Reproduced in a scratch copy: the before-contents failed the check, the after-contents passed, and the result was `checks.passed: true`.
- **Breaks:** B-05 (no false pass), and the README statement that the run says whether what it reviewed has a receipt.
- **Smallest fix:** When `checked.tree !== before.tree`, set `verified: false` with a reason such as `the files changed during the review` and drop the warnings. Add a test that verifies the edited files during the agent step.

### With an in-repo pack, the review file changes the checkout that was just reviewed (`templates/t3-workflows/kk-review.ts:167 and :219-231`)

- **Trigger:** A review without `change` and without `worktree` (so `place` is `folder`) in a repo whose pack is its own `.kkuhinja`, as this repo's is.
- **Impact:** The review is written as an untracked file under `.kkuhinja/reviews/`, which the fingerprint includes. The reported `tree` no longer matches the checkout, the receipt stops holding, and a second review of the same code reports the checks as not shown to pass until `kk verify` runs again. Committing the review with the work also gives a tree other than the approved one. The review file also makes the checkout count as changed, and later reviews read it as part of the change. Reproduced in a scratch copy: the first run had `checks.passed: true`, the second, with no other edit, `false`, with a different `tree`.
- **Breaks:** The promise added here that the reported contents are the same before and after they are committed, and that nothing needs a commit first. It fails towards not passed, so it is not a false pass.
- **Smallest fix:** Leave the pack's reviews folder out of what the on-disk review compares and checks, or say in the header and README that writing the review ends the receipt for an in-repo pack's own checkout.


## Open questions

- In a repo without a remote, work that is committed but has nothing uncommitted stops with `nothing in <place> differs from the default branch`, because `ahead` is 0 when there is no default ref. Is that intended? It is not a false pass.
- The preflight briefing and the criteria are read from `folder`, not from `worktree`, so the briefing's branch and dirty count describe the other checkout, and a brief that exists only in the worktree is not held against the change. Reading rules from outside the change may well be intended.

## Dismissed

- Committing during the review keeps the tree the same: the files read are the same, so the approval of those contents still holds.
- A repo missing from disk, or a failed git status, in the `changes` step: the first preflight or the step stops the run, so neither reads as a pass.
- `reason` now appends `data.problems` in commit mode too: `kk receipt --commit` returns no problems, so the text there is unchanged.
- The workflow's steps changed and its `version` was raised from 4 to 5, as the project instructions require.
- The new test can fail: it checks the refusals, the tree of the commit against the approved tree, and the moved-files case.

## Not checked

- No real run in T3 Code. The workflow was exercised only through the test stand-in, so replay of version 4 runs and the agent actually reading another worktree from `project: folder` were not observed.
- No ticket or brief was named, so there are no acceptance criteria to trace.
- `npm run check` was run in a scratch copy of the files, not in the repo: 140 tests passed. `kk verify kkuhinja` was not run, to leave the repo and its receipts unchanged.
