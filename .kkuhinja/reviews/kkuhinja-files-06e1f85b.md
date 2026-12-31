# kkuhinja files on disk

- **Verdict:** approve
- **Reviewed:** files on disk, contents `f3c3693f55668ded64f42b6b6b8434f1684f38a256cb020b5d987c21b62b16b4` against `3bd5bea75e2e276732fbbe95560a8ea910f866d0`
- **Checks:** passed: receipt 10 of 2026-12-31 18:42 UTC. Warnings: what checks it: edited test/receipt.test.ts, test/workflows.test.ts

## Acceptance criteria

| AC | Holds | Evidence |
|---|---|---|


## Confirmed issues

### An earlier review file alone still counts as a change to review (`templates/t3-workflows/kk-review.ts, the `changes` step (`status.dirty > 0 || status.ahead > 0`)`)

- **Trigger:** A pack that lives in the repo, a checkout with nothing changed except an untracked (or committed, unpushed) .kkuhinja/reviews/*.md from an earlier review, and kk-review started without `change`. Reproduced in a scratch copy.
- **Impact:** Instead of stopping with `nothing in <place> differs from the default branch`, the run starts a reviewer. With no criteria it can end as `approve` with `checks.passed: true`, and it writes another review file, over a change that is only the old review. The fingerprint leaves those files out, but this gate counts them.
- **Breaks:** The workflow's own stop for an empty change, and the new rule that writing down a review does not change what was reviewed (near B-05: an empty check should not read as a pass).
- **Smallest fix:** Decide `touched` without the pack's reviews/*.md files, with the same filter `contentsOf` uses, for example by having kk report it. Add the case to the workflow test.


## Open questions

- In a repo with no remote default branch, work that is committed and has nothing uncommitted stops with `nothing in <place> differs from the default branch`, because `ahead` is 0 without a default ref. kk-implement has a test for not passing over commits without a remote. Is this stop intended for kk-review?

## Dismissed

- The two issues in the untracked earlier review are addressed. A moved tree now forces `verified: false` and drops warnings, and the test verifies the edited files during the agent step. The pack's reviews/*.md files are left out of the fingerprint in both `verify` and `receipt`.
- Receipts saved before this change for a repo with committed review files no longer match. This fails towards not verified, once.
- Leaving out reviews/*.md could hide a change that matters to a check. Only markdown under the pack's own reviews folder is left out; other files there, rules.md and a product `reviews/` folder still count, and the test covers this.
- A linked worktree with the in-repo pack registered in the main checkout: the reviews path is worked out from `configuredPath` and applied to the worktree, so it is left out there too.
- Workflow steps changed and `version` was raised from 4 to 5.
- `reason` now appends `data.problems` in commit mode too: `kk receipt --commit` returns none, so the text is unchanged there.
- The new tests can fail: they assert both the excluded and the still-counted files, the refusals, the approved tree against the commit, and the moved-files case.

## Not checked

- No acceptance criteria or ticket were named for this change, so there are none to trace.
- No real run in T3 Code: the workflow was exercised only through the test stand-in, so replay of unfinished version 4 runs and a reviewer reading another worktree were not observed.
- `npm run check` was run in a scratch copy (141 of 141 passed). `kk verify kkuhinja` was not run, to leave the repo and its receipts unchanged.
