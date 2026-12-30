# Rules

## BLOCK

- **[global] B-01 No runtime dependency, no build:** `kk` runs from a clone with Node alone. Anything else is a development dependency.
- **[global] B-02 Repos are read-only to kk:** only the pack's own folder, `~/.config/kkuhinja`, `~/.local/share/kkuhinja` and the places an install command names are written to. A deliberate `git fetch` is the one exception.
- **[global] B-03 Commands need approval:** `verify` runs nothing that `kk register` did not list for the person.
- **[global] B-04 Never wait for another agent:** a conflict is refused at once, exit code 2, with a `next:` line.
- **[global] B-05 No false pass:** a check that was skipped, missing or could not run never reads as one that passed.
- **[global] B-06 Generic:** no client names, ticket ids, secrets or paths from one machine, in code, docs or commit messages.

## DEPRECATED / DO NOT COPY

| Scope | Pattern | Where it lives | Why not | Use instead |
|---|---|---|---|---|
| `[global]` | A lock folder made with `mkdir` | Common in shell scripts | Overlapping paths need a check and a claim in one atomic step | A `BEGIN IMMEDIATE` transaction, as in `src/locks.ts` |
| `[global]` | The parent process id as a lock's owner | Common in shell scripts | Agents run each command in a shell that exits at once | `currentOwner()` in `src/locks.ts` |
| `[global]` | `PRAGMA journal_mode = WAL` | Common SQLite advice | Fails as busy without waiting when several processes open a new database | The default journal, with `busy_timeout` |
