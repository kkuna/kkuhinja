# kkuhinja files on disk (KK-2)

- **Verdict:** approve
- **Reviewed:** files on disk, contents `5fba47df3b51e1b46925860e5714b7e047959bca676c452ba27f28a2ebe1f4f3` against `509a871c6c653ccc3b65377f621bba168c5d5582`
- **Checks:** passed: receipt 19 of 2026-12-31 19:08 UTC. Warnings: what checks it: edited test/locks.test.ts
- **Brief:** as of `0c63e037ea74`

## Acceptance criteria

| AC | Holds | Evidence |
|---|---|---|
| AC-1 | yes | Code: src/cli.ts:157 sends both `status` and `list` to `locks.lockStatus(pack)`, so text, exit code and `--json` data come from one path. Test: 'lock list shows what lock status shows, and changes no claim' (test/locks.test.ts) compares code, stdout and stderr of the two, with and without `--json`, with no claim and with one. It passes on the change and fails with the base src/cli.ts. |
| AC-2 | yes | Code: the refusal for an unknown or missing action still throws `Refusal` (exit code 2), and its `next:` line at src/cli.ts:176 and the usage at src/cli.ts:149 now include `list`. Test: 'a lock action that does not exist is refused, and the refusal and usage name list' checks `lock lists` and bare `lock` for exit 2 and `list` on the next line, and `lock --help` for `\| list \|`. It passes on the change and fails with the base src/cli.ts. |

## Confirmed issues

None.

## Open questions

None.

## Dismissed

- README.md and skills/kkuhinja/SKILL.md do not mention `lock list`: neither lists the lock actions, so nothing there became wrong.
- The `next:` text in `release` (src/locks.ts) still says `kk lock status`: that command still exists and KK-2 keeps it.
- The test compares minutes left between separate runs: a fresh 30-minute claim keeps the same rounded value for about 30 seconds, far longer than these calls take.

## Not checked

- `kk verify KK-2` was not run. `npm run check` was run on a copy of the worktree in a scratch folder: typecheck and 152 tests passed, none skipped.
- The change is uncommitted on 509a871. The local default branch is at 9f1146a, ahead of this head, and the change was not tried merged with it.
