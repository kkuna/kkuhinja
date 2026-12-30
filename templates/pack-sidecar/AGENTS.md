# {{id}}

Shared context for the repos in `workspace.json`. It lives outside them on purpose.

- Before changing a repo, run `kk preflight <ticket-or-repo>` and follow what it prints. Work in the paths it gives.
- When done, run `kk verify <ticket-or-repo>`. Report what it said, failures included.
- Leave no agent files in the repos: no `CLAUDE.md`, `AGENTS.md`, `.claude/`, review notes, lock files or git hooks. Briefs go in `plans/`, reviews in `reviews/`.
- Record a decision worth keeping with `kk decide`, citing the file it is about.
- `kk` is your tool. Tell people what you found, not which commands to run.
- Write paths as repo ids or relative to this folder, never as absolute paths.
