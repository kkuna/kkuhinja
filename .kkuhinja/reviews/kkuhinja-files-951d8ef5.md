# kkuhinja files on disk

- **Verdict:** approve
- **Reviewed:** files on disk, contents `40fa1a29bc9812f81a20c81242de6656555e576e491bf8fb443ea4eee3e10796` against `978b5cf0059ad6f6d18c67b16c7c0cc99e2a3859`
- **Checks:** passed: receipt 13 of 2026-12-31 18:57 UTC. Warnings: what checks it: edited test/install.test.ts, test/workflows.test.ts

## Acceptance criteria

| AC | Holds | Evidence |
|---|---|---|


## Confirmed issues

### The delivery check looks only at the commit id the agent returns, not at what the branch or pull request holds (`templates/t3-workflows/kk-deliver.ts:122`)

- **Trigger:** The deliver agent commits the approved files as A, then adds another commit (for example a fix after a failing pre-push hook, or a hook that commits by itself), pushes, and returns A.
- **Impact:** The receipt for A matches the approved tree, so the run reports success while the branch and pull request hold files that were never reviewed or approved.
- **Breaks:** The stated promise that what was committed is checked against what was approved.
- **Smallest fix:** Before succeeding, require the worktree's HEAD (commitOf(place, "HEAD")) to equal the returned commit. When a pull request was opened, also require its head on origin, which headsOf already reads, to equal it.

### A changed brief replaces the starting HEAD, so a repo without a default branch fails the run (`templates/t3-workflows/kk-deliver.ts:94`)

- **Trigger:** The repo has no default branch, the brief is edited while the approval question is open (up to 7 days), and the main checkout has gained a commit since the run started.
- **Impact:** prepare() reruns preflight in the main checkout and takes its new HEAD as start.head. The next verify compares that with the worktree's unchanged HEAD and throws 'HEAD moved', so the run fails after the rework has already been done.
- **Breaks:** The brief-changed path of kk-deliver (rework, check and review again).
- **Smallest fix:** Take only the new briefing and brief id from the second preflight and keep the original head and base: start = { ...fresh, head: start.head, base: start.base }.


## Open questions

- usage.ts matches accounts by the last part of the id, whatever comes before it. If `t3 usage limits` ever lists accounts of other environments under the same instance name, a used-up account elsewhere would stop a local run. The output on this machine lists one environment, so this could not be settled.

## Dismissed

- Upgrading the installed workflows could leave a cached old kk-lib/kk.ts without the new exports: the T3 loader source found on this machine reloads a workflow's local imports too.
- Helpers read the T3, Schema and Effect globals at module top level: the same loader source sets them on globalThis before importing the workflow and its helpers.
- kk-review and kk-implement changing behaviour in the move to shared helpers: step names and stop paths are kept, the workflow versions are raised, and the existing tests pass. The added `brief` field and the 'Brief:' line only add to the output.
- The builder never gets the new brief text when the brief changes during the build or a review that does not approve: the reviewer judges against the new brief and its points go back to the builder, and no approval is wrongly counted.
- The usage check does nothing when no model is named: the instance is then unknown, and the usage code is written not to hold an unreadable limit against a run.

## Not checked

- No live run of any workflow in T3 Code; the tests use a stand-in engine.
- The T3 loader was checked against a source copy found on this machine, which may differ from the installed app.
- `kk verify kkuhinja` was not run; `npm run check` was run instead (typecheck clean, 148 tests pass, git status unchanged afterwards).
- The two findings were traced in the code and not reproduced by running them.
