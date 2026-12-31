# KK-1 Show each repo's last check in `kk status`

- **Primary Repo(s):** `kkuhinja`
- **Ready:** yes

## Goal

Someone who opens `kk status` sees which repos were checked last, when, and how it ended, without asking `kk receipt` for each one.

## Acceptance Criteria

- **AC-1:** The text of `kk status` says for each repo how its newest receipt ended (`pass`, `fail`, `nothing` or `moved`) and when, and that it was a quick run when `--fast` was used.
- **AC-2:** A repo without a receipt reads as never verified, not as passed.
- **AC-3:** It never reads as if the code as it is now had passed: the line is about the last run, and names `kk receipt` as the way to find out about now.
- **AC-4:** `kk status --json` has the newest receipt per repo, or null, and the HTML page shows the same as the text, escaped.

## Exact shapes

`Status.repos[]` in `src/status-html.ts` gets `receipt: Receipt | null`, from `recentReceipts` in `src/receipts.ts`. Nothing else in the JSON changes.

## Riskiest path

Reading must not create the receipts file, and a repo that is not on this machine must still be listed.

## Out of scope

Working out whether the receipt matches the files now. That hashes the checkout, and `kk receipt` does it.

## Proof

Tests in `test/receipt.test.ts` or `test/doctor-and-setup.test.ts`.
