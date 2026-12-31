# KK-2 Let `kk lock list` show the locks

- **Primary Repo(s):** `kkuhinja`
- **Ready:** yes

## Goal

People and agents type `kk lock list`, because `kk list` exists, and get a refusal. It should show the locks, as `kk lock status` does.

## Acceptance Criteria

- **AC-1:** `kk lock list` prints the same as `kk lock status`, with the same exit code, and with `--json` the same data.
- **AC-2:** `kk lock` with an action that does not exist is still refused with exit code 2, and its `next:` line and the usage name `list`.

## Out of scope

Removing or renaming `kk lock status`.

## Proof

A test in `test/locks.test.ts`.
