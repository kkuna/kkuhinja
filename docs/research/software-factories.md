# Software factories compared with kkuhinja

Researched 2026-12-31 against kkuhinja `5c96025`. Star counts and activity were read from GitHub that day.

## Answer

kkuhinja is not a software factory. It is the context and checking layer a factory needs, plus three T3 workflows that cover part of the loop. Its approach to rules, contracts and command approval is good, and none of the factories read here offers the same thing across several repos.

Two things hold it back:

1. **Some green results are not earned.** Seven cases were reproduced, listed below. A factory multiplies whatever its gate lets through, so these come first.
2. **The loop is open.** Implementation ends with uncommitted files. Nothing starts the review, sends its findings back, opens a pull request, follows CI, or records whether the change held up.

Recommendation: fix the gate, connect the existing workflows, then measure. Do not build another orchestrator.

## What counts as a factory here

A system that takes work in, has agents build it in isolation, judges the result, sends failures back, and delivers or hands off. Spec tools (Spec Kit, OpenSpec), skill packs and agent CLIs do not qualify.

"Active" means qualifying commits in the last 12 full weeks. Bots and merge commits were filtered out.

| Project | Stars | Active weeks | What it is | Catch |
|---|---:|---:|---|---|
| [Archon](https://github.com/coleam00/Archon) | 24,247 | 12/12 | Workflow engine; its [factory pack](https://github.com/dynamous-community/archon-software-factory) takes issues to merged PRs on your machine | The pack itself has 60 stars and is about seven weeks old |
| [Agent Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator) | 16,362 | 12/12 | Desktop app: one agent, branch and worktree per task, with CI and review failures sent back | Stronger at running many agents than at defining a process |
| [Open SWE, now "Robin"](https://github.com/langchain-ai/open-swe) | 11,379 | 12/12 | Issue to PR, review, CI babysitting | Takes no outside issues or contributions; tied to LangChain's hosted runtime |
| [SuperPlane](https://github.com/superplanehq/superplane) | 11,286 | 12/12 | Factory with intake, implement, verify and done stages | Apache 2.0 except `/ee`, which has an enterprise licence |
| [zeroshot](https://github.com/the-open-engine/zeroshot) | 2,511 | 12/12 | Engine: agents judge, a typed graph decides what runs next | Smaller; you design the process |
| [Fabro](https://github.com/fabro-sh/fabro) | 2,063 | 11/12 | Single binary running workflow graphs, with a git checkpoint per stage | Smaller; last tagged release was in June |

Useful for ideas, but not active: [OpenAI Symphony](https://github.com/openai/symphony) (28,787 stars, 0/12 weeks) and [StrongDM Attractor](https://github.com/strongdm/attractor) (1,403 stars, 0/12). [Warp](https://github.com/warpdotdev/warp) has 66,476 stars, but its repo is mainly the terminal client. Its public factory work is a [spec](https://github.com/warpdotdev/open-factory-spec), active in 2 of 12 weeks.

[i247](https://github.com/maddevsio/i247) is too young and small for this table (since November 2026, 54 stars, active every week), but it is the closest in kind: a factory for one GitHub repo that runs inside T3 Code. It drives T3 from chats and timers and keeps its own state, where `kk` uses T3's workflows. `kk-deliver` borrows four of its ideas: an approval tied to the brief, a limit on returns before a person is asked, commits checked against what was approved, and a look at usage limits before starting.

OpenHands, Paperclip, Multica and gstack are popular and active in the same area. Their loops were not traced, so they are neither ranked nor ruled out.

## Side by side

| Stage | Active factories | kkuhinja now |
|---|---|---|
| Intake | Labels, issues, Slack, Sentry, failed CI | A person starts `kk-implement` |
| Context | Agent files, prompts, policy text | **Strong.** Rules by repo, contracts, decisions tied to files, patterns not to copy |
| Isolation | Worktree or cloud sandbox | Worktree through T3, no sandbox |
| Real checks | CI, scripts, app previews | **Good base.** Approved commands, exact revision shown, two repair rounds; false passes below |
| Independent review | Fresh reviewer; rejection returns to the builder | `kk-review` exists but stands alone |
| Delivery | PR, CI follow-up, merge gate at an exact commit | None: changes stay uncommitted |
| Limits | Caps on returns, reruns and concurrent work | Two repairs and time limits; no cost cap |
| After merge | Archon checks the landing branch and orders a fix | None; drift watches contracts and decisions |
| Measurement | Archon publishes replays and shadow runs | No run history |
| Several repos | Usually one repo per item | **Strong.** Contracts, identical-file checks, client-clean repos |

## What is good

- **Small and inspectable.** About 3,900 lines, no runtime dependencies, no service to run.
- **Commands need a person's approval.** Changed commands are refused until approved again.
- **It refuses clearly.** Agents get an exit code and a next step rather than a wait.
- **Rules stay targeted.** A [2026 study](https://arxiv.org/abs/2602.11988) found context files do not generally raise task success and add over 20% cost on average, but agents do follow their instructions. It concludes they suit non-standard practices. That supports `rules.md` and argues against adding repository overviews.
- **It can sit outside the client's repo.** That also makes a pack a natural place for acceptance checks the builder does not see.
- **Tests pass.** All 117, along with the typecheck.

## What is bad

Each of these was reproduced in throwaway repos. They describe `5c96025`; all seven were fixed the same day, `kk receipt` covers improvement 2, and `kk-deliver` covers improvement 3 up to the pull request.

| # | Problem | Result today | Where |
|---|---|---|---|
| 1 | Two repos verified, every check in one skipped | `PASS`. The same repo alone gives `NOTHING RAN` | `src/verify.ts:396` |
| 2 | A `fail_on: "changed-files"` tool is not installed (exit 127) | A warning, and `PASS` if another check passes | `src/verify.ts:227` |
| 3 | The agent changes nothing | `kk-implement` returns success | `kk-implement.ts` |
| 4 | A repair returns a different worktree | Accepted, although the first one is still broken | `kk-implement.ts` |
| 5 | The agent replaces a test script with `true` | `FAIL` becomes `PASS`, with no mention of the edit | `src/verify.ts` |
| 6 | The reviewer approves with no commit and no criteria | Saved as `approve` | `kk-review.ts` |
| 7 | Drift is fixed, then the same drift returns | Never asked about again | `kk-drift.ts` |

Numbers 1, 2, 3 and 6 break the project's own rule B-05, "No false pass".

Other gaps:

- **Evidence is thin.** `verify` reports HEAD and a count of uncommitted files. Editing the same file twice gives the same identity, so a result cannot be tied to exact contents.
- **No usage evidence yet.** All 13 commits are from one day, and on the machine checked no decision is recorded and the three workflows are not installed. The benefit is plausible, not shown.

## What the evidence says

- **Merge counts flatter a factory.** A [study of two factories](https://arxiv.org/abs/2610.36254) saw daily merges rise from 2.2 to about 35 in one of them. At least 25 of its 450 "fixed" issues were wrong or incomplete, and none was reopened. Agents wrote 40 of 58 PRs that changed CI, and 7 loosened checks. This was one organization over 15 to 17 days, with no control group.
- **Approval can become a rubber stamp.** In that study one reviewer approved 502 PRs without requesting a change.
- **Builders game visible tests.** [StrongDM](https://factory.strongdm.ai/) reports agents writing `return true`, so it keeps scenarios outside the codebase. This is the company's own account.
- **Automatic decisions need a trial first.** Archon ran its landing policy in shadow on 23 changes. It [would have landed 1](https://github.com/dynamous-community/archon-software-factory/blob/main/evals/landgate/results/2026-12-02-live-shadow-policy.md); the operator landed 21. Its records also show that policy sometimes never reached the gate.
- **Speed claims are weak evidence.** OpenAI reports [500% more landed PRs](https://openai.com/index/open-source-codex-orchestration-symphony/) on some teams in three weeks. That is a vendor's count of output, not of lasting value.

## What to improve

### 1. Make green mean something

- Judge coverage per repo. A named repo with no passing check must not be part of a `PASS`.
- Treat a missing tool as a failure, whatever `fail_on` says.
- In `kk-implement`, require a real change and keep the same worktree through repairs.
- List changed tests, check scripts and CI files in the verdict. Send them to review rather than failing outright, because many are legitimate.
- In `kk-review`, resolve the commit in code. Reject an approval that skips a criterion or names another commit.
- Clear the remembered drift once it is resolved.

### 2. Save a receipt

Have `verify` write a small record: repo, commit, hash of the uncommitted contents, commands, results and time. Review and delivery then accept only a receipt that matches what is in front of them. Archon merges at exactly the commit its gate read; this is the local equivalent.

### 3. Close the loop with what exists

    brief -> implement -> verify -> fresh review -> person approves -> PR -> CI
                 ^            |           |                             |
                 +------------+-----------+--------- max 3 returns -----+

Keep it in T3 workflows. Have code decide what happens next and agents supply the judgment. Stop at a person before the PR, and again before merge.

### 4. Hide some acceptance checks

Let a brief carry checks that `verify` runs but the builder's briefing leaves out. If one fails, report the behaviour that failed, not the check. A sidecar pack is well placed for this, though an agent with full disk access could still read it.

### 5. Measure before automating more

Record for each run: passed first time, repair rounds, review returns, time, cost, and whether a fix was needed within 14 days. Replay about 20 finished tasks with and without the pack. That shows whether kkuhinja helps.

## What not to build

- **An orchestrator, dashboard or sandbox fleet.** T3 and the projects above already do this, with far more people.
- **Automatic merge.** Not until receipts, hidden checks and a shadow period exist.
- **Issue-tracker intake, for now.** More input before the gate is sound only produces more doubtful changes.
- **Vector memory.** There are no recorded decisions yet for it to search.

If you want issue-to-merge on GitHub now, try Archon's factory pack on a low-risk repo and call `kk preflight` and `kk verify` from it. It is the closest match to a local setup. This has not been tested.

## Method and limits

- Factories were judged from their source, configuration and documentation. None was installed or run.
- The kkuhinja cases ran in temporary repos. Workflow cases used scripted agents, not real models.
- GitHub search can miss projects that do not call themselves factories.
- Stars show attention, not quality.
