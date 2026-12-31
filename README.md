# kkuhinja

Coding agents start every session cold. They miss the rule that blocks the merge, copy the pattern you are trying to remove, and call it done without running anything.

`kk` keeps what the code does not say in a **pack**: rules, contracts between repos, ticket briefs, check commands. One command loads the parts that matter for a task, and another checks the result. It needs Node 24 and git. There is no build, no daemon, no vector database and no runtime dependency.

## Install

```sh
git clone git@github.com:kkuna/kkuhinja.git
kkuhinja/bin/kk install-global
```

This links `kk` into `~/.local/bin`, and its skill into the skill folders of Claude Code, Codex, Antigravity and T3 Code. It replaces nothing that is already there.

## Make a pack

| Where | Command | Use it for |
|---|---|---|
| In the repo, `.kkuhinja/` | `kk init` | Your own repos |
| Beside the repos | `kk init --sidecar --repo ../api --repo ../web` | Several repos, or a client's repo that must stay free of agent files |

Then write down the first rule in `rules.md`:

```markdown
## BLOCK

- **[api] B-01 Company scope:** take it from the login, never from the request body.
```

A tag is `global`, a repo id, or one of the repo's `rule_tags`. A rule without one is shown everywhere. After that, `kk` finds the pack from anywhere in those repos, their git worktrees and other clones of them, with nothing added to a client's repo.

## Daily use

You talk to your agent as usual. With the skill installed it runs these itself.

| Command | What you get |
|---|---|
| `kk preflight AB-12` | Rules, patterns not to copy, contracts, decisions, locks, drift and the brief in `plans/AB-12.md` |
| `kk verify AB-12` | The repo's own checks on its real commands, then contracts, copies and stray agent files |
| `kk receipt AB-12` | Whether the code as it is now is what `kk verify` passed, without running anything |
| `kk decide --title … --body … --cite api:src/auth.py` | A lesson tied to a file, flagged once that file changes. `kk vote <id> confirm` clears the flag |
| `kk recall "webhook signature"` | Up to four earlier decisions, or nothing when none is relevant |
| `kk contract pin api:openapi.json` | A warning when a file other repos rely on moves |
| `kk lock acquire --paths src/auth` | A claim in a shared checkout, refused at once if someone holds it |
| `kk doctor` | Wrong git account, paths from one machine, dead links |
| `kk status --html page.html` | All of it on one page |

`kk help` lists everything. Every command takes `--json`, and a refusal is then `{"refused": …, "next": …}`. Exit codes are 0 for done, 1 for a check that failed or never ran, and 2 for refused, with a `next:` line that says what to do instead.

## workspace.json

```json
{
  "schema_version": 2,
  "id": "shop",
  "client_clean": true,
  "repos": {
    "api": {
      "path": "../api",
      "remote": "github.com/acme/api",
      "stack": "python",
      "rule_tags": ["backend"],
      "contracts": ["contracts/api.md"],
      "memory": "memory/api.md",
      "verify": {
        "env": { "AWS_REGION": "eu-central-1" },
        "lint": "ruff check {files}",
        "test": { "run": "uv run pytest", "timeout_s": 600 },
        "types": { "run": "uvx ty check", "warn_only": true },
        "deploy": { "run": "npm run build", "when": ["infra/**"], "mode": "full" }
      }
    }
  }
}
```

A check is a command, or an object with `run` and any of these:

| Field | Meaning |
|---|---|
| `files` | Globs for what `{files}` expands to. Default: the stack's source files. Only changed files are passed |
| `when` | Run only if a changed file matches, deleted and renamed ones included |
| `mode` | `full` leaves it out of `--fast`; `fast` runs it only there |
| `warn_only` | Report a failure without failing |
| `fail_on: "changed-files"` | Fail only when the output names a changed file, for a repo with old errors |
| `expect_stdout_file` | The output must equal this file, for generated files. Only newlines at the end may differ |
| `timeout_s` | Default 900 |

`{base_ref}` is the remote's default branch.

`kk verify` passes only if at least one check passed in every repo it covers. A tool that is not installed fails, `fail_on` or not. When a change edits existing tests, or edits or adds CI files, tool settings or a script that a check names, the verdict lists them as a `WARN`: a pass is worth less until someone has read that part. It goes by file names, so it points at the usual places and does not prove that nothing else was weakened.

**Receipts.** Every `kk verify` saves what it checked: a fingerprint of the files, the checks and how each ended. `kk receipt` compares that with the files now. Committing the same files keeps a receipt valid. An edit, a new untracked file, a changed check or a newer failure ends it, and so does another merge base when a check looks at what changed. `--commit <commit>` asks about a commit, and `--history` lists earlier runs. `kk status` shows how the last run of each repo ended, not whether it still holds. Files git ignores, installed dependencies included, are not part of the fingerprint, and neither are the reviews of a pack that lives in the repo. If the files change while the checks run, the receipt does not count. A receipt catches stale results, not someone who forges one.

In the string form, a check's name decides when it runs. `build…`, `cdk_check…` and `e2e…` are left out of `--fast`. If there is a `test_changed` or `contract_test`, `--fast` runs that and a full run uses `test` or `test_all`.

Three files are merged, later ones winning:

1. `workspace.json`, shared with the team
2. `workspace.local.json` beside it, ignored by git. `kk setup` writes it when your clones are somewhere else
3. `~/.config/kkuhinja/overrides/<pack-id>.json`, for settings you don't want in the pack at all

In a later file, `null` removes a check.

**Files that must stay identical** go under `parity`, at the top level. `kk verify` fails when a copy differs. A `file` with a `*` covers every match, and none is fine:

```json
"parity": [{
  "name": "order schema",
  "source": { "repo": "api", "file": "schema/order.json" },
  "copies": [{ "repo": "web", "file": "**/order.json" }]
}]
```

**Commands need approval.** `kk verify` lists commands nobody approved and stops. `kk register` lists a pack's check commands and approves exactly those. If one changes, or you work in another clone, `kk verify` refuses until you register again. Git worktrees of an approved clone need nothing.

## Accounts

`~/.config/kkuhinja/identity.json` says who commits where, and `kk doctor` checks it:

```json
{ "rules": [{ "remote": "github.com/acme/*", "email": "*@acme.com", "gh": "me-acme" }] }
```

## T3 Code

- `kk setup --wire-t3` prints the command that adds a pack and its repos as one T3 project. Add `--apply` to run it.
- `kk install-workflows` copies four durable workflows into `~/.t3/workflows`. They need Workflows turned on under Settings, Labs. `kk` never changes T3's settings. All but `kk-drift` take a `model`, which they need when the T3 project has no default one, and a `fallback` list of models.
  - `kk-deliver` takes one task from its brief to a commit or a pull request. It builds as `kk-implement` does, then has a fresh agent (`reviewer`, best on another model) review the files. Findings go back to the builder. Then it asks you, and commits or opens a pull request only if you say so. It never merges. It also asks you when a review has sent the work back three times or the checks keep failing. If the brief or the files changed after the review, the approval does not count. A `fallback` list says who takes over, in order, when a subscription runs out, also halfway: the next model goes on in the same worktree. After any other failure, or with nobody left, it asks you before it tries again. T3 itself restarts a crashed agent once, in a new worktree: what the first attempt wrote stays in the old one. It does not start when every model it could use is used up. A model that built part of the work reviews it only if no other can.
  - `kk-implement` builds one task in its own worktree, runs the real checks and sends failures back twice. It stops if nothing changed.
  - `kk-review` reviews one change against the pack and saves the verdict in the pack. An approval counts only if the change is named as a pull request, branch, commit or range, the reviewed commit matches it, and every acceptance criterion holds. Without a `change` it reviews the files in `worktree` as they are, so nothing needs a commit first, and the approval counts only if they stay the same meanwhile. It also says whether what it reviewed has a receipt.
  - `kk-drift` looks at every pack on weekday mornings and asks only when something new has drifted.
- `kk mcp` serves preflight, recall, decide and verify over stdio, for clients without a shell. Agents with a shell should use the command: it costs fewer tokens.

## Where things live

| Path | Holds |
|---|---|
| `~/.config/kkuhinja/` | Which packs exist, approvals, account rules, overrides |
| `~/.local/share/kkuhinja/` | Decisions and receipts, one SQLite file per pack each, and locks |

Decisions stay on your machine. Rules, contracts and briefs are files in the pack, so commit those to share them.

## Limits

- Recall matches words, not meaning. Search for the terms a note would use.
- Locks bind only agents that ask for them, on one machine.
- Agent files hidden by a `.gitignore` are not reported.
- Approving a pack's commands does not vet the code they run. A repo's own tests can do anything you can.
