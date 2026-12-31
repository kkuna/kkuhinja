import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { checkAllParity, checkPins, describePin } from "./contracts.ts";
import { type Changed, changedFiles, changes, cleanEnv, editedFiles, git, ignoredFiles, repoStatus, sha256File } from "./git.ts";
import { checkPollution } from "./pollution.ts";
import { readTarget, type Target } from "./preflight.ts";
import { baseOf, fingerprint, saveReceipts, type Receipt, unwatched } from "./receipts.ts";
import type { CheckConfig, Pack, Repo, Result } from "./types.ts";
import { isRecord, matchesAny, plural, readText, Refusal, resolveInside, shellQuote, stripAnsi, tilde, visible } from "./util.ts";

const DIGEST_LINES = 30;
const DEFAULT_TIMEOUT_S = 900;

/** What `{files}` means for a command that does not say, by the repo's stack. */
const stackFiles = (stack = ""): string[] =>
  /python/i.test(stack)
    ? ["*.py"]
    : /react|node|typescript|\bts\b|\bjs\b|vite|next/i.test(stack)
      ? ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.json"]
      : ["*"];

export interface Check extends CheckConfig {
  name: string;
}

const isText = (value: unknown): boolean => typeof value === "string";
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const FIELDS: Record<string, (value: unknown) => boolean> = {
  run: (value) => typeof value === "string" && value.trim() !== "",
  files: isTexts,
  when: isTexts,
  mode: (value) => value === "fast" || value === "full",
  warn_only: (value) => typeof value === "boolean",
  fail_on: (value) => value === "any" || value === "changed-files",
  expect_stdout_file: isText,
  timeout_s: (value) => typeof value === "number" && value > 0,
};

/**
 * The repo's checks. For the string form the name decides when it runs: builds and full suites
 * are for a full verification, and `*_changed` and `contract_test` stand in for them with --fast.
 */
export const checksOf = (repo: Repo): Check[] => {
  const { env: _env, ...all } = repo.config.verify ?? {};
  // `null` is how a local file takes a shared check out.
  const entries = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null));
  const names = Object.keys(entries);
  const full = names.some((name) => name === "test" || name === "test_all");
  const quick = names.some((name) => name === "test_changed" || name === "contract_test");
  return Object.entries(entries).map(([name, value]) => {
    if (isRecord(value) && "run" in value) {
      const wrong = Object.entries(value).find(([field, setting]) => !FIELDS[field]?.(setting));
      if (wrong) {
        throw new Refusal(
          `check ${name} of ${repo.id} has ${wrong[0] in FIELDS ? `a ${wrong[0]} it cannot use: ${JSON.stringify(wrong[1])}` : `an unknown field ${wrong[0]}`}`,
          `it takes ${Object.keys(FIELDS).join(", ")}; mode is fast or full, fail_on is any or changed-files`,
        );
      }
      return { name, ...(value as unknown as CheckConfig) };
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Refusal(`check ${name} of ${repo.id} has no command`, 'write a string, or an object with "run"');
    }
    const check: Check = { name, run: value };
    if (/^(build|cdk_check|e2e)/.test(name) || (quick && /^test(_all)?$/.test(name))) check.mode = "full";
    if (full && (name === "test_changed" || name === "contract_test")) check.mode = "fast";
    return check;
  });
};

/** Every command `verify` could run for the pack as it is now, local files included. */
export const commandLines = (pack: Pack): string[] =>
  pack.repos.flatMap((repo) => {
    const checks = checksOf(repo);
    if (checks.length === 0) return [];
    const env = Object.entries((repo.config.verify?.env as Record<string, string> | undefined) ?? {});
    const where = tilde(path.join(repo.otherClone ? repo.path : repo.configuredPath, repo.config.subdir ?? ""));
    const settings = env.map(([name, value]) => ` ${shellQuote(name)}=${shellQuote(String(value))}`).join("");
    return [
      visible(`  ${repo.id} in ${where}${settings ? ` with${settings}` : ""}`),
      ...checks.map((check) => visible(`    ${check.name}: ${check.run}${check.warn_only ? "  (warns only)" : ""}`)),
    ];
  });

const changedLines = (pack: Pack): string =>
  commandLines(pack).map((line) => (pack.approved.includes(line) ? line : line.replace(/^ /, "+"))).join("\n");

export interface CheckResult {
  repo: string;
  name: string;
  state: "pass" | "fail" | "warn" | "skip";
  detail: string;
  /** The end of a failure's output. */
  digest: string[];
  seconds: number;
}

/** The last lines, plain, blank ones dropped. */
export const digestOf = (output: string): string[] =>
  stripAnsi(output)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-DIGEST_LINES)
    .map((line) => (line.length > 300 ? `${line.slice(0, 299)}…` : line));

/** Enough for any real tool. Past it, only the end is kept, and nothing is compared with it. */
const MAX_OUTPUT = 64 * 1024 * 1024;

interface Ran {
  code: number | null;
  stdout: string;
  output: string;
  /** Some of the output was dropped. */
  cut: boolean;
  timedOut: boolean;
}

/** Leaders of the process groups running now, so that an interrupt ends every one of them. */
const groups = new Set<number>();
const stopGroup = (pid: number): void => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};
const interrupted = (): void => {
  for (const pid of groups) stopGroup(pid);
  process.exit(130);
};
const watch = (pid: number): void => {
  if (groups.size === 0) process.on("SIGINT", interrupted).on("SIGTERM", interrupted);
  groups.add(pid);
};
const unwatch = (pid: number): void => {
  groups.delete(pid);
  if (groups.size === 0) process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
};

const run = (command: string, cwd: string, env: Record<string, string>, timeoutS: number): Promise<Ran> =>
  new Promise((resolve) => {
    // Its own process group, so that a timeout also ends what the command started.
    const child = spawn("sh", ["-c", command], { cwd, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"], detached: true });
    const { pid } = child;
    if (pid !== undefined) watch(pid);
    let stdout = "";
    let output = "";
    let cut = false;
    let timedOut = false;
    const keep = (text: string): string => {
      if (text.length <= 2 * MAX_OUTPUT) return text;
      cut = true;
      return text.slice(-MAX_OUTPUT);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = keep(stdout + chunk);
      output = keep(output + chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      output = keep(output + chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) stopGroup(pid);
    }, timeoutS * 1000);
    const done = (code: number | null): void => {
      clearTimeout(timer);
      if (pid !== undefined) unwatch(pid);
      resolve({ code, stdout, output, cut, timedOut });
    };
    child.on("error", (error) => {
      output += error.message;
      done(null);
    });
    child.on("close", (code) => done(code));
  });

/** Whether a tool's line is about one of the files, however it spells their path. */
const namesOneOf = (line: string, files: string[], subdir: string, cwd: string): boolean => {
  const text = line.replace(/^\s*(?:-->\s*)?/, "").replace(`${cwd}/`, "").replace(/^(?:\.\/)+/, "");
  return files.some((file) =>
    [file, `${subdir}${file}`].some((name) => text.startsWith(name) && /^(?:[:(\s]|$)/.test(text.slice(name.length))),
  );
};

/** Tests and what they compare with. A new one can only add to what is checked. */
const TESTS = [
  /(^|\/)(tests?|specs?|e2e|__tests__|__snapshots__)\//i,
  /(^|\/)(test_[^/]*|[^/]*[._-](test|spec)s?\.[^/]+)$/i,
  /(^|\/)[^/]*Tests?\.(java|kt|cs|php|swift|scala)$/,
];
/** What decides which tests run and how strictly. A new one can turn them off. */
const SETTINGS = [
  // What CI runs.
  /^\.github\/(workflows|actions)\//,
  /(^|\/)(\.gitlab-ci\.yml|\.circleci\/.*|Jenkinsfile|azure-pipelines\.yml|bitbucket-pipelines\.yml)$/,
  // Where commands and the strictness of tools are set.
  /(^|\/)(conftest\.py|sitecustomize\.py|package\.json|(GNU)?Makefile|\.?justfile|Taskfile(\.dist)?\.ya?ml|tox\.ini|noxfile\.py|\.?pytest\.(ini|toml)|setup\.cfg|pyproject\.toml|\.?ruff\.toml|\.?mypy\.ini|\.?coveragerc|biome\.jsonc?|\.mocharc[^/]*|tsconfig[^/]*\.json)$/i,
  /(^|\/)(\.?(eslint|jest|vitest|playwright|cypress)[^/]*(rc|config)[^/]*)$/i,
];

/** Installed tools live here, and nearly every check names one. */
const DEPENDENCIES = /(^|\/)(node_modules|\.?venv|vendor)\//;

/**
 * The edited files that decide what a pass means: tests, CI, tool settings, and any file a check
 * names.
 */
const judgesAmong = (edited: string[], touched: string[], ignored: string[], silent: string[], repo: Repo, checks: Check[]): string[] => {
  const named = new Set(
    checks
      .flatMap((check) => [...check.run.split(/[\s'"`=;|&()<>]+/), check.expect_stdout_file ?? ""])
      .filter(Boolean)
      .map((word) => path.posix.normalize(path.posix.join(repo.config.subdir ?? ".", word))),
  );
  const matches = (patterns: RegExp[], file: string): boolean => patterns.some((pattern) => pattern.test(file));
  // Git cannot say whether the change made these. A wholly ignored folder is listed as one entry.
  const folders = ignored.filter((file) => file.endsWith("/") && !DEPENDENCIES.test(file));
  const within = [...named].filter((file) => folders.some((folder) => file.startsWith(folder)) && !DEPENDENCIES.test(file) && sha256File(path.join(repo.path, file)) !== null);
  const hidden = [...ignored.filter((file) => matches(SETTINGS, file) || named.has(file)), ...within]
    .map((file) => `${file} (ignored by git)`);
  const seen = [...new Set([...edited, ...touched])]
    .filter((file) => named.has(file) || matches(SETTINGS, file) || (matches(TESTS, file) && edited.includes(file)))
    .sort();
  const unseen = silent
    .filter((file) => !seen.includes(file) && (named.has(file) || matches(SETTINGS, file) || matches(TESTS, file)))
    .map((file) => `${file} (git was told not to watch it)`);
  return [...seen, ...hidden.sort(), ...unseen.sort()];
};

/** What changed can only hold up a repo with a check that asks. */
const asksWhatChanged = (check: Check, fast: boolean): boolean =>
  check.mode !== (fast ? "full" : "fast") &&
  (check.when !== undefined || check.fail_on === "changed-files" || /\{files\}|\{base_ref\}/.test(check.run));
/** With or without --fast. */
export const asksAtAll = (repo: Repo): boolean => checksOf(repo).some((check) => asksWhatChanged(check, true) || asksWhatChanged(check, false));

/** Everything in the pack that decides what the repo's checks do. */
export const checksDigest = (repo: Repo): string =>
  createHash("sha256")
    .update(JSON.stringify([repo.config.subdir ?? null, repo.config.stack ?? null, repo.config.verify?.env ?? null, checksOf(repo)]))
    .digest("hex");

const NOTHING: Changed = { base: "HEAD", files: [], touched: [] };

const runCheck = async (
  repo: Repo,
  check: Check,
  changed: Changed,
  fast: boolean,
): Promise<CheckResult> => {
  const result = (state: CheckResult["state"], detail: string, digest: string[] = [], seconds = 0): CheckResult => ({ repo: repo.id, name: check.name, state, detail, digest, seconds });
  if (check.mode === "full" && fast) return result("skip", "not with --fast");
  if (check.mode === "fast" && !fast) return result("skip", "covered by the full suite");
  if (check.when && !changed.touched.some((file) => matchesAny(check.when!, file))) return result("skip", "no change it is about");

  const cwd = resolveInside(repo.path, repo.config.subdir ?? ".");
  const inside = path.relative(repo.path, cwd).split(path.sep).join("/");
  const subdir = inside ? `${inside}/` : "";
  const files = changed.files
    .filter((file) => file.startsWith(subdir) && matchesAny(check.files ?? stackFiles(repo.config.stack), file))
    .map((file) => file.slice(subdir.length));
  if (check.run.includes("{files}") && files.length === 0) return result("skip", "no changed file for it");

  // In one pass, so a file named like a placeholder stays a file name. A leading dash would be
  // read as an option.
  const command = check.run.replace(/\{files\}|\{base_ref\}/g, (token) =>
    token === "{base_ref}"
      ? shellQuote(changed.base)
      : files.map((file) => shellQuote(file.startsWith("-") ? `./${file}` : file)).join(" "),
  );
  const started = Date.now();
  const env = isRecord(repo.config.verify?.env) ? (repo.config.verify.env as Record<string, string>) : {};
  const timeout = check.timeout_s ?? DEFAULT_TIMEOUT_S;
  const ran = await run(command, cwd, env, timeout);
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const failed = (detail: string, digest = digestOf(ran.output)): CheckResult => result(check.warn_only ? "warn" : "fail", detail, digest, seconds);

  if (ran.timedOut) return failed(`stopped after ${timeout}s`);
  if (ran.code !== 0) {
    // The shell could not start the tool, so it found nothing because it never looked.
    const started = ran.code !== 126 && ran.code !== 127;
    if (started && check.fail_on === "changed-files" && ran.code !== null) {
      if (ran.cut) return failed(`exit ${ran.code}, with more output than could be searched`);
      const own = stripAnsi(ran.output).split("\n").filter((line) => namesOneOf(line, files, subdir, cwd));
      if (own.length > 0) return failed(`${plural(own.length, "problem")} in changed files`, own.slice(0, DIGEST_LINES));
      return result("warn", `exit ${ran.code}, but nothing in the changed files`, digestOf(ran.output).slice(-5), seconds);
    }
    return failed(ran.code === 127 ? "command not found" : ran.code === 126 ? "command cannot be run" : `exit ${ran.code ?? "unknown"}`);
  }
  if (check.expect_stdout_file) {
    const wanted = readText(resolveInside(cwd, check.expect_stdout_file));
    if (wanted === null) return failed(`${check.expect_stdout_file} does not exist`, []);
    if (ran.cut) return failed("more output than could be compared", []);
    // Files end in a newline that a command may or may not print.
    if (wanted.replace(/\n+$/, "") !== ran.stdout.replace(/\n+$/, "")) return failed(`${check.expect_stdout_file} differs from what the command prints`, []);
  }
  return result("pass", "", [], seconds);
};

interface Snapshot {
  head: string;
  /** Uncommitted files with the hash of what they hold. */
  files: Map<string, string>;
}

const snapshot = async (repo: Repo): Promise<Snapshot> => {
  const [head, dirty] = await Promise.all([git(repo.path, ["rev-parse", "HEAD"]), changes(repo.path)]);
  return {
    head: head.out,
    files: new Map(dirty.map((change) => [change.path, `${change.status} ${sha256File(path.join(repo.path, change.path))}`])),
  };
};

/** What the checks did to the tree they were checking. */
const differences = (before: Snapshot, after: Snapshot): string[] => {
  const files = [...new Set([...before.files.keys(), ...after.files.keys()])]
    .filter((file) => before.files.get(file) !== after.files.get(file))
    .sort();
  return [...(before.head === after.head ? [] : [`HEAD moved to ${after.head.slice(0, 12)}`]), ...files];
};

export interface VerifyOptions {
  target?: string | undefined;
  repos?: string[] | undefined;
  fast?: boolean | undefined;
  cleanlinessOnly?: boolean | undefined;
  expectClean?: boolean | undefined;
  /** Called with each line as it is known. */
  onLine?: ((line: string) => void) | undefined;
}

export type Verdict = "PASS" | "FAIL" | "NOTHING RAN";

/** Repos with something to verify: uncommitted files or commits the default branch lacks. */
const touched = async (pack: Pack): Promise<Repo[]> => {
  const found = await Promise.all(
    pack.repos.filter((repo) => repo.exists).map(async (repo) => {
      const status = await repoStatus(repo.path, repo.commonDir!, false);
      return status.dirty > 0 || status.ahead > 0 ? [repo] : [];
    }),
  );
  return found.flat();
};

/** The repos a target is about, or those with changes when it names none. */
export const reposToCheck = async (pack: Pack, name: string | undefined, ids: string[] | undefined): Promise<Target> => {
  const target = readTarget(pack, name, ids);
  if (target.repos.length > 0) return target;
  if (target.task) {
    const unknown = target.brief?.unknownRepos ?? [];
    throw new Refusal(
      unknown.length > 0 ? `the brief of ${target.task} names ${unknown.join(", ")}, which is no repo of ${pack.id}` : `nothing says which repo ${target.task} is about`,
      `name it with --repo <id>: ${pack.repos.map((repo) => repo.id).join(", ")}`,
    );
  }
  const repos = await touched(pack);
  if (repos.length === 0) {
    throw new Refusal("no repo of the pack has a change, so there is nothing to verify", "name a repo or ticket to run its checks anyway");
  }
  return { ...target, repos };
};

export const verify = async (pack: Pack, options: VerifyOptions = {}): Promise<Result> => {
  const lines: string[] = [];
  const say = (line: string): void => {
    lines.push(line);
    options.onLine?.(line);
  };
  const fast = options.fast ?? false;
  const target = options.cleanlinessOnly ? readTarget(pack, options.target, options.repos) : await reposToCheck(pack, options.target, options.repos);
  const repos = options.cleanlinessOnly ? [] : target.repos;
  const stranger = repos.find((repo) => repo.exists && !repo.approved);
  if (repos.length > 0 && (!pack.trusted || stranger)) {
    throw new Refusal(
      pack.registered && stranger
        ? `the commands of ${pack.id} were not approved for the clone of ${stranger.id} at ${tilde(stranger.path)}. They are, with what is new marked +:\n${changedLines(pack)}`
        : pack.registered
        ? `the verify commands of ${pack.id} changed since it was registered. What is new has a +:\n${changedLines(pack)}`
        : `${pack.id} is not registered, so nobody approved its verify commands:\n${commandLines(pack).join("\n")}`,
      `show them to the user, and once they agree, kk register ${tilde(pack.root)}`,
    );
  }

  if (target.task && !target.brief && !options.cleanlinessOnly) {
    say(`no brief for ${target.task} in plans/, so this checks ${repos.map((repo) => repo.id).join(", ")} and nothing about the ticket`);
  }

  const results: CheckResult[] = [];
  /** `changed` counts files that differ from the default branch, null when that is unknown. */
  const revisions: { repo: string; path: string; head: string; uncommitted: number; changed: number | null }[] = [];
  /** `files` is null when that could not be worked out. */
  const judges: { repo: string; files: string[] | null }[] = [];
  // All of it before the first command runs: a check may well write into another repo.
  // With --expect-clean that goes for every repo of the pack, verified or not.
  const others = options.expectClean ? pack.repos.filter((repo) => repo.exists && !repos.includes(repo)) : [];
  const beforeOthers = await Promise.all(others.map(snapshot));
  const plans = new Map(
    await Promise.all(
      repos.filter((repo) => repo.exists).map(async (repo) => {
        const checks = checksOf(repo);
        const asks = checks.some((check) => asksWhatChanged(check, fast));
        const changed = await changedFiles(repo.path).catch((error: unknown) => {
          if (asks || !(error instanceof Refusal)) throw error;
          return null;
        });
        const [edited, ignored, silent] = await Promise.all([editedFiles(repo.path), ignoredFiles(repo.path), unwatched(repo.path)]);
        const before = await snapshot(repo);
        // Named before the checks run: what they change was not what they checked.
        const [tree, base] = await Promise.all([fingerprint(repo.path).catch((error: Error) => error), asksAtAll(repo) ? baseOf(repo.path) : null]);
        return [repo.id, { checks, asks, changed, edited, ignored, silent, before, tree, base }] as const;
      }),
    ),
  );
  for (const [index, repo] of repos.entries()) {
    const plan = plans.get(repo.id);
    if (!plan) {
      results.push({ repo: repo.id, name: "checkout", state: "fail", detail: "the repo is not on this machine", digest: [], seconds: 0 });
      say(`FAIL ${repo.id}: the repo is not on this machine`);
      continue;
    }
    const { checks, before, edited } = plan;
    // An earlier repo's checks may have changed this one.
    const changed = index > 0 && plan.asks ? await changedFiles(repo.path) : (plan.changed ?? NOTHING);
    revisions.push({ repo: repo.id, path: repo.path, head: before.head, uncommitted: before.files.size, changed: plan.changed?.touched.length ?? null });
    say(`${repo.id} @ ${before.head.slice(0, 12)}${before.files.size > 0 ? ` with ${plural(before.files.size, "uncommitted file")}` : ""} in ${tilde(repo.path)}`);
    if (checks.length === 0) {
      results.push({ repo: repo.id, name: "checks", state: "fail", detail: "none configured", digest: [], seconds: 0 });
      say(`  FAIL no checks are configured, so nothing proves this repo works`);
      continue;
    }
    for (const check of checks) {
      const result = await runCheck(repo, check, changed, fast);
      results.push(result);
      say(`  ${result.state.toUpperCase()} ${result.name}${result.detail ? `: ${result.detail}` : ""}${result.seconds >= 1 ? ` (${result.seconds}s)` : ""}`);
      for (const line of result.digest) say(`    | ${line}`);
    }
    const files = judgesAmong(edited ?? [], plan.changed?.touched ?? [], plan.ignored, plan.silent, repo, checks);
    if (edited === null) {
      judges.push({ repo: repo.id, files: null });
      say("  WARN cannot tell whether this change edits its own checks: there is no shared history to compare with");
    } else if (files.length > 0) {
      judges.push({ repo: repo.id, files });
      say(`  WARN what checks this change is not as it was, so read that part: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`);
    }
  }
  for (const repo of [...repos, ...others]) {
    const before = plans.get(repo.id)?.before ?? beforeOthers[others.indexOf(repo)];
    const moved = before ? differences(before, await snapshot(repo)) : [];
    if (moved.length === 0) continue;
    const state = options.expectClean ? "fail" : "warn";
    const detail = `the checks changed ${moved.slice(0, 5).join(", ")}${moved.length > 5 ? ` and ${moved.length - 5} more` : ""}`;
    results.push({ repo: repo.id, name: "tree unchanged", state, detail, digest: [], seconds: 0 });
    say(`${state.toUpperCase()} ${repo.id}: ${detail}`);
  }

  const [pins, parity, pollution] = await Promise.all([checkPins(pack), checkAllParity(pack), checkPollution(pack)]);
  const drifted = pins.filter((pin) => pin.state === "drifted" || pin.state === "missing");
  const unequal = parity.filter((copy) => copy.state === "different" || copy.state === "missing");
  for (const pin of drifted) say(`WARN contract ${describePin(pin)}`);
  for (const copy of unequal) say(`FAIL ${copy.name}: ${copy.copy} ${copy.detail}`);
  for (const entry of pollution) say(`FAIL agent file in ${entry.repo}: ${entry.path} (${entry.reason})`);
  const unchecked = [
    ...pins.filter((pin) => pin.state === "unavailable").map(({ pin }) => `${pin.repo}:${pin.file}`),
    ...parity.filter((copy) => copy.state === "unavailable").map((copy) => copy.copy),
  ];
  const absent = unchecked.length;
  if (absent > 0) say(`WARN ${plural(absent, "contract")} not checked, because the repo is not on this machine`);
  if (pack.clientClean && pollution.length === 0) {
    const missing = pack.repos.filter((repo) => !repo.exists).length;
    say(`PASS no agent files in ${plural(pack.repos.length - missing, "repo")}${missing > 0 ? `; ${missing} not on this machine` : ""}`);
  }

  const failures = results.filter((result) => result.state === "fail").length + unequal.length + pollution.length;
  const ran = results.filter((result) => result.state === "pass").length;
  const looked = (pack.clientClean ? pack.repos.filter((repo) => repo.exists).length : 0) + pins.length + parity.length - absent;
  // Per repo: another repo's pass says nothing about one where every check was skipped.
  const unproven = repos.map((repo) => repo.id).filter((id) => !results.some((result) => result.repo === id && (result.state === "pass" || result.state === "fail")));
  const verdict: Verdict = failures > 0 ? "FAIL" : (options.cleanlinessOnly ? looked === 0 : unproven.length > 0) ? "NOTHING RAN" : "PASS";
  const receipts: { repo: string; id: number; tree: string; state: Receipt["state"] }[] = [];
  const after = new Map(await Promise.all([...plans.keys()].map(async (id) => [id, await fingerprint(pack.repos.find((repo) => repo.id === id)!.path).catch(() => null)] as const)));
  const rows = repos.flatMap((repo): Omit<Receipt, "id" | "createdAt">[] => {
    const plan = plans.get(repo.id);
    if (!plan || plan.checks.length === 0) return [];
    if (plan.tree instanceof Error) {
      say(`WARN no receipt for ${repo.id}: ${plan.tree.message}`);
      return [];
    }
    const own = results.filter((result) => result.repo === repo.id);
    const files = judges.find((entry) => entry.repo === repo.id);
    const wrong = own.some((result) => result.state === "fail") || unequal.length + pollution.length > 0;
    return [{
      repo: repo.id,
      path: repo.path,
      head: plan.before.head,
      tree: plan.tree,
      base: plan.base,
      commands: checksDigest(repo),
      fast,
      state: wrong ? "fail" : unproven.includes(repo.id) ? "nothing" : after.get(repo.id) !== plan.tree ? "moved" : "pass",
      task: target.task,
      seconds: Math.round(own.reduce((sum, result) => sum + result.seconds, 0) * 10) / 10,
      // Without output, which may hold anything.
      checks: [
        ...own.map(({ name, state, detail }) => ({ name, state, detail })),
        ...(files ? [{ name: "what checks it", state: "warn", detail: files.files === null ? "cannot tell whether it was edited" : `edited ${files.files.slice(0, 5).join(", ")}${files.files.length > 5 ? ` and ${files.files.length - 5} more` : ""}` }] : []),
        ...(unequal.length > 0 ? [{ name: "copies", state: "fail", detail: `${unequal.length} differ` }] : []),
        ...(pollution.length > 0 ? [{ name: "agent files", state: "fail", detail: `${pollution.length} found` }] : []),
      ],
    }];
  });
  if (rows.length > 0) {
    try {
      const ids = saveReceipts(pack, rows);
      receipts.push(...rows.map((row, index) => ({ repo: row.repo, id: ids[index]!, tree: row.tree, state: row.state })));
      say(`${receipts.length === 1 ? "receipt" : "receipts"} ${receipts.map((entry) => `${entry.id} for ${entry.repo}${entry.state === "moved" ? ", which does not count: the files changed while the checks ran" : ""}`).join(", ")}`);
    } catch (error) {
      say(`WARN no receipt was saved: ${(error as Error).message}`);
    }
  }
  const skipped = results.filter((result) => result.state === "skip").length;
  const warned = results.filter((result) => result.state === "warn").length + drifted.length + (absent > 0 ? 1 : 0) + judges.length;
  say(
    `${verdict}: ${options.cleanlinessOnly ? "cleanliness and contracts only, no repo checks" : `${ran} passed, ${failures} failed, ${warned} warned, ${skipped} skipped`}${unproven.length > 0 ? `. No check passed for ${unproven.join(", ")}, so nothing shows it works` : verdict === "NOTHING RAN" ? ". This is not evidence that anything works" : ""}`,
  );
  return {
    code: verdict === "PASS" ? 0 : 1,
    text: lines.join("\n"),
    data: { verdict, fast, revisions, checks: results, unproven, judges, receipts, contracts: drifted, unchecked, parity: unequal, pollution },
  };
};
