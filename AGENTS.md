# kkuhinja

`kk` gives coding agents a project's rules, contracts, decisions, locks and checks in one command. See [README.md](README.md) for what it does and [skills/kkuhinja/SKILL.md](skills/kkuhinja/SKILL.md) for how agents use it.

## Working here

- Node 24 runs the TypeScript in `src/` directly. There is no build and there are no runtime dependencies. Keep both true. Only erasable syntax works: no `enum`, `namespace` or parameter properties.
- Run `npm install` once: the tests and the typecheck need the development dependencies.
- `npm run check` typechecks and runs every test. Tests use throwaway folders and never touch the real registry, home folder or git config: call `sandbox()` first in a test file.
- Commands return a `Result` (`code`, `text`, `data`) and print nothing. `src/cli.ts` and `src/mcp.ts` do the printing.
- Something the caller must do differently is a `Refusal` with a `next` step, exit code 2. Never wait, poll or retry on another agent's behalf.
- Read repos through `git()` in `src/git.ts`. It takes no optional locks, never prompts and ignores a hook's environment.
- Never write into a repo a pack covers. `verify` runs only commands that `kk register` approved.
- An empty or skipped check must not read as a pass.

## Keep out

This repo is generic. No client names, ticket ids, tokens or paths from one machine, in code, tests, docs or commit messages. `kk doctor` checks for machine paths, and for words listed in a local override.

When a workflow in `templates/t3-workflows/` changes its steps, raise its `version`: T3 Code replays unfinished runs against the version they started on.
