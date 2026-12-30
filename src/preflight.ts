import * as path from "node:path";
import { readBrief, readRules, ruleTags, type Brief, type Rules } from "./brief.ts";
import { checkPins, describePin, type PinStatus } from "./contracts.ts";
import { repoStatus, type RepoStatus } from "./git.ts";
import { activeLocks, conflictsWith, currentOwner, claimPaths, describeLock, type Lock } from "./locks.ts";
import { recallDecisions, recentDecisions, renderDecisions, type Decision } from "./memory.ts";
import { parseFileRef, repoOf } from "./pack.ts";
import { checkPollution, type Violation } from "./pollution.ts";
import type { Pack, Repo, Result } from "./types.ts";
import { plural, readInside, Refusal, tilde, truncate } from "./util.ts";

export interface Target {
  /** The ticket or brief asked for, whether or not a brief exists. */
  task: string | null;
  brief: Brief | null;
  /** Empty when nothing says which repo this is about. */
  repos: Repo[];
}

/** Reads a target the way people name one: a repo id, a ticket, or nothing for the current repo. */
export const readTarget = (pack: Pack, target: string | undefined, repoIds: string[] = []): Target => {
  const named = repoIds.map((id) => repoOf(pack, id));
  if (!target) {
    if (named.length > 0) return { task: null, brief: null, repos: named };
    const only = pack.repos.length === 1 ? pack.repos[0]!.id : null;
    const current = pack.currentRepo ?? only;
    return { task: null, brief: null, repos: current ? [repoOf(pack, current)] : [] };
  }
  const repo = pack.repos.find((candidate) => candidate.id === target);
  if (repo) return { task: null, brief: null, repos: [repo, ...named.filter((other) => other !== repo)] };
  const brief = readBrief(pack, target);
  if (!brief && !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(target)) {
    throw new Refusal(
      `${target} is not a repo or a brief of pack ${pack.id}`,
      `use a ticket id or one of: ${pack.repos.map((candidate) => candidate.id).join(", ")}`,
    );
  }
  const from = named.length > 0 ? named : (brief?.repos ?? []).map((id) => repoOf(pack, id));
  const repos = from.length > 0 ? from : pack.currentRepo ? [repoOf(pack, pack.currentRepo)] : [];
  return { task: brief?.id ?? target.toUpperCase(), brief, repos };
};

export interface PreflightOptions {
  target?: string | undefined;
  repos?: string[] | undefined;
  /** Files about to be edited, `<repo>:<path>` or relative to the target repo. */
  paths?: string[] | undefined;
  fetch?: boolean | undefined;
  compact?: boolean | undefined;
}

export interface PreflightData {
  pack: { id: string; root: string; mode: Pack["mode"]; registered: boolean; trusted: boolean };
  task: string | null;
  brief: Brief | null;
  repos: { id: string; path: string; workdir: string; stack: string | null; status: RepoStatus | null; error: string | null }[];
  rules: Rules;
  contracts: string[];
  contractProblems: PinStatus[];
  pollution: Violation[];
  locks: Lock[];
  conflicts: Lock[];
  decisions: Decision[];
  verify: string;
  /** The same as a person would read it. */
  text: string;
}

/** `## Goal` and the title say what a brief is about; the rest is mostly process. */
const topicOf = (brief: Brief): string => {
  const goal = /^##\s+Goal\b.*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(brief.text)?.[1] ?? "";
  return `${brief.title} ${goal.slice(0, 600)}`;
};

/** The command that checks the same repos this preflight was about, from wherever it is run. */
const verifyCommand = (task: string | null, brief: Brief | null, repos: Repo[]): string => {
  const ids = repos.map((repo) => repo.id);
  if (task && brief && brief.repos.join() === ids.join()) return `kk verify ${task}`;
  if (task) return ["kk verify", task, ...ids.map((id) => `--repo ${id}`)].join(" ");
  return ["kk verify", ...ids.slice(0, 1), ...ids.slice(1).map((id) => `--repo ${id}`)].join(" ");
};

export const preflight = async (pack: Pack, options: PreflightOptions = {}): Promise<Result> => {
  const { task, brief, repos } = readTarget(pack, options.target, options.repos);
  const shown = repos.length > 0 ? repos : pack.repos;
  const first = repos[0];
  const paths = (options.paths ?? []).map((ref) =>
    parseFileRef(pack, ref.includes(":") || !first ? ref : `${first.id}:${ref}`),
  );

  const [statuses, pins, pollution] = await Promise.all([
    Promise.all(
      shown.map(async (repo): Promise<PreflightData["repos"][number]> => {
        const base = {
          id: repo.id,
          path: repo.path,
          workdir: path.join(repo.path, repo.config.subdir ?? ""),
          stack: repo.config.stack ?? null,
        };
        if (!repo.exists) return { ...base, status: null, error: "no git repo there; kk setup looks for clones" };
        try {
          return { ...base, status: await repoStatus(repo.path, repo.commonDir!, (options.fetch ?? false) && pack.trusted && repo.approved), error: null };
        } catch (error) {
          return { ...base, status: null, error: (error as Error).message };
        }
      }),
    ),
    checkPins(pack),
    checkPollution(pack),
  ]);

  const locks = activeLocks(pack);
  const owner = currentOwner();
  const conflicts = repos.flatMap((repo) => {
    const planned = paths.filter((entry) => entry.repo === repo).map((entry) => entry.file);
    // With paths named for other repos only, this one is not going to be edited.
    return paths.length > 0 && planned.length === 0 ? [] : conflictsWith(locks, repo, claimPaths(planned), owner);
  });

  const query = [brief ? topicOf(brief) : "", ...paths.map((entry) => entry.file)].join(" ").trim();
  const prefixes = paths.map((entry) => `${entry.repo.id}:${entry.file}`);
  const recalled = query
    ? recallDecisions(pack, query, { paths: prefixes })
    : { items: repos.length > 0 ? relevantToRepos(recentDecisions(pack, 50), repos) : [], searched: 0 };

  const contracts = [...new Set(repos.flatMap((repo) => repo.config.contracts ?? []))];
  const data: PreflightData = {
    pack: { id: pack.id, root: pack.root, mode: pack.mode, registered: pack.registered, trusted: pack.trusted },
    task,
    brief,
    repos: statuses,
    rules: readRules(pack, repos.length > 0 ? ruleTags(pack, repos.map((repo) => repo.id)) : null),
    contracts,
    contractProblems: pins.filter((pin) => pin.state === "drifted" || pin.state === "missing"),
    pollution,
    locks,
    conflicts,
    decisions: recalled.items,
    verify: verifyCommand(task, brief, repos),
    text: "",
  };
  data.text = render(pack, data, repos, options.compact ?? false);
  return { code: 0, text: data.text, data };
};

const relevantToRepos = (decisions: Decision[], repos: Repo[]): Decision[] =>
  decisions
    .filter((decision) => decision.unhelpful <= decision.helpful)
    .filter((decision) => decision.citations.some((c) => repos.some((repo) => repo.id === c.repo)))
    .slice(0, 4);

const render = (pack: Pack, data: PreflightData, repos: Repo[], compact: boolean): string => {
  const out: string[] = [];
  const section = (title: string, lines: string[]): void => {
    if (lines.length > 0) out.push("", `## ${title}`, ...lines);
  };

  out.push(`pack ${pack.id} (${pack.mode}) at ${tilde(pack.root)}${data.task ? `, task ${data.task}` : ""}`);
  if (!pack.registered) out.push("not registered: kk verify will not run its commands until kk register");
  else if (!pack.trusted) out.push("its verify commands changed since kk register, or this is another clone: kk verify lists them for approval");
  for (const repo of data.repos) {
    if (!repo.status) {
      out.push(`${repo.id}: MISSING at ${tilde(repo.path)} (${repo.error})`);
      continue;
    }
    const { branch, head, defaultRef, ahead, behind, dirty, fetchWarning } = repo.status;
    const against = defaultRef ? `${behind} behind and ${ahead} ahead of ${defaultRef}` : "no remote";
    out.push(
      `${repo.id}: ${repo.workdir} on ${branch} @ ${head}, ${against}, ${dirty > 0 ? plural(dirty, "uncommitted file") : "clean"}${repo.stack ? `, ${repo.stack}` : ""}${fetchWarning ? ` (${truncate(fetchWarning, 120)})` : ""}`,
    );
  }

  section("Needs attention", [
    ...(data.brief?.unknownRepos ?? []).map((name) => `- BRIEF ${data.brief!.file} names ${name}, which is no repo of this pack`),
    ...data.conflicts.map((lock) => `- LOCKED ${describeLock(lock)}. Do not wait for it: use another worktree or other paths.`),
    ...data.contractProblems.map((pin) => `- CONTRACT ${describePin(pin)}`),
    ...data.pollution.map((entry) => `- AGENT FILE ${entry.repo}: ${entry.path} (${entry.reason})`),
  ]);
  const others = data.locks.filter((lock) => !data.conflicts.includes(lock));
  section("Other locks", others.map((lock) => `- ${describeLock(lock)}`));

  if (repos.length === 0 && pack.repos.length > 1) {
    const { block, deprecated } = data.rules;
    out.push("", `${plural(block.length, "blocking rule")} and ${plural(deprecated.length, "pattern")} not to copy: name a repo or ticket to see the ones that apply.`);
  } else {
    // Whole even when compact: the part that gets cut off is the part someone then breaks.
    section("Rules that block a merge", data.rules.block.map((rule) => `- ${rule}`));
    section(
      "In the code, but do not copy (scope | pattern | where | why | instead)",
      data.rules.deprecated.map((row) => (compact ? compactRow(row) : row)),
    );
  }
  section("Contracts to read before changing what they cover", data.contracts.map((file) => `- ${tilde(path.join(pack.root, file))}`));
  if (data.decisions.length > 0) {
    out.push("", "## From earlier work", renderDecisions(data.decisions, data.decisions.length));
  }

  const notes = [...new Set(repos.flatMap((repo) => repo.config.memory ?? []))];
  for (const file of notes) {
    const text = compact ? null : readInside(pack.root, file)?.trim();
    if (text) section(`Repo notes (${file})`, [text]);
    else section("Repo notes", [`- ${tilde(path.join(pack.root, file))}`]);
  }

  if (data.brief) {
    const { brief } = data;
    const criteria = brief.text.split("\n").filter((line) => /\bAC-\d+/.test(line) && /^\s*[-*|]/.test(line));
    section(`Brief ${brief.id} (${brief.file})`, compact ? [brief.title, ...criteria.map((line) => truncate(line, 260))] : [brief.text]);
  } else if (data.task) {
    section(`Brief ${data.task}`, [`none in plans/. Write plans/${data.task}.md in the pack before a change that spans repos.`]);
  }
  out.push("", `When done: ${data.verify}`);
  return out.join("\n");
};

/** Drops the "where" and "why" columns, which only matter once someone doubts the rule. */
const compactRow = (row: string): string => {
  const cells = row.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim());
  return cells.length >= 5 ? `- ${cells[0]} ${truncate(cells[1]!, 140)} -> ${truncate(cells[4]!, 160)}` : `- ${truncate(row, 260)}`;
};
