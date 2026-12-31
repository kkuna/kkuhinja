# kkuhinja t3/kkuhinja-kk-1 (KK-1)

- **Verdict:** approve
- **Reviewed:** `776c1f370222121a3242cc822320abc02d82f64f` against `0343b19e52025826855ae67e42cb79e313932844`
- **Checks:** passed: receipt 7 of 2026-12-31 18:35 UTC. Warnings: what checks it: edited test/receipt.test.ts

## Acceptance criteria

| AC | Holds | Evidence |
|---|---|---|
| AC-1 | yes | Code: lastRun() in src/status-html.ts prints receipt.state and about(receipt), which gives the id, UTC date and time to the minute, and ', --fast' for a quick run. gather() takes recentReceipts(pack, repo.id)[0], and that list is ordered by id DESC. Test: 'status says how the newest run ended and when, and points to kk receipt for now' in test/receipt.test.ts covers pass, --fast, fail, nothing and moved. |
| AC-2 | yes | Code: a null receipt renders as 'never verified on this machine', in the text and the HTML. Test: 'status lists a repo that was never verified or is not on this machine, and creates nothing' covers both a present and an absent repo, checks that neither output contains 'pass', and checks that data/receipts is not created. |
| AC-3 | yes | Code: the line reads 'last verify ended <state>, ...; for the code as it is now: kk receipt <repo>', the HTML column is headed 'Last verify', and README.md says status does not tell whether a run still holds. No fingerprint is computed. Test: the first new test edits a file, confirms kk receipt exits 1, then checks that the status line still reports only the last run, has no 'verified' or 'passed', and ends with 'kk receipt api'. |
| AC-4 | yes | Code: Status.repos[].receipt is Receipt \| null, and statusCommand returns the status object as data for --json. The HTML escapes lastRun() in its own cell, and the header and the not-on-this-machine row (colspan 4) both make 6 columns. Test: 'status gives the newest receipt as JSON, and the page says what the text says, escaped' checks the newest id, state and fast flag, null for a repo with no receipt, the same wording in the HTML, and that an injected '<b>' is escaped. |

## Confirmed issues

None.

## Open questions

None.

## Dismissed

- A receipts database that is corrupt or cannot be opened would now make kk status throw. gather() already reads the locks and decisions stores the same unguarded way, and no realistic trigger specific to this change was found.
- The newest receipt can come from another worktree of the repo than the checkout shown in the row. The brief asks for the newest receipt per repo, and the line is worded as the last run and points to kk receipt.
- A verify run that saves no receipt (no checks planned, or the save failed) leaves an older one shown as the last verify. This is how receipts were already recorded and read at the base, and verify warns when a save fails.
- Reading could create the receipts file: select() returns early when the file does not exist, and a test covers this.
- The longer row could break the HTML layout: the table already sits in a horizontally scrolling wrapper.

## Not checked

- The HTML page was not rendered in a browser.
- kk verify KK-1 was not run against the repo. npm run check was run on an exported copy of the head commit in a scratch folder, with the repo's node_modules linked in: 139 tests, 139 passed, 0 skipped.
