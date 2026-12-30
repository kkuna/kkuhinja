import { spawn } from "node:child_process";
import * as path from "node:path";
import { checkAllParity, checkPins, describePin } from "./contracts.ts";
import { changedFiles, changes, cleanEnv, git, repoStatus, sha256File } from "./git.ts";
import { checkPollution } from "./pollution.ts";
import { readTarget } from "./preflight.ts";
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
  run: isText,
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
    if (isRecord(value) && typeof value.run === "string") {
      const wrong = Object.entries(value).find(([field, setting]) => !FIELDS[field]?.(setting));
      if (wrong) {
        throw new Refusal(
          `check ${name} of ${repo.id} has ${wrong[0] in FIELDS ? `a ${wrong[0]} it cannot use: ${JSON.stringify(wrong[1])}` : `an unknown field ${wrong[0]}`}`,
          `it takes ${Object.keys(FIELDS).join(", ")}; mode is fast or full, fail_on is any or changed-files`,
        );
      }
      return { name, ...(value as unknown as CheckConfig) };
    }
    if (typeof value !== "string") {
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
    const where = tilde(path.join(repo.configuredPath, repo.config.subdir ?? ""));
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

const MAX_OUTPUT = 4 * 1024 * 1024;

interface Ran {
  code: number | null;
  stdout: string;
  output: string;
  timedOut: boolean;
}

const run = (command: string, cwd: string, env: Record<string, string>, timeoutS: number): Promise<Ran> =>
  new Promise((resolve) => {
    // Its own process group, so that a timeout also ends what the command started.
    const child = spawn("sh", ["-c", command], { cwd, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let output = "";
    let timedOut = false;
    const keep = (text: string, chunk: string): string => (text + chunk).slice(-MAX_OUTPUT);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = keep(stdout, chunk);
      output = keep(output, chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      output = keep(output, chunk);
    });
    const stop = (): void => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const interrupted = (): void => {
      stop();
      process.exit(130);
    };
    process.once("SIGINT", interrupted).once("SIGTERM", interrupted);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutS * 1000);
    const done = (code: number | null): void => {
      clearTimeout(timer);
      process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
      resolve({ code, stdout, output, timedOut });
    };
    child.on("error", (error) => {
      output += error.message;
      done(null);
    });
    child.on("close", (code) => done(code));
  });

const runCheck = async (
  repo: Repo,
  check: Check,
  changed: { base: string; files: string[] },
  fast: boolean,
): Promise<CheckResult> => {
  const result = (state: CheckResult["state"], detail: string, digest: string[] = [], seconds = 0): CheckResult => ({ repo: repo.id, name: check.name, state, detail, digest, seconds });
  if (check.mode === "full" && fast) return result("skip", "not with --fast");
  if (check.mode === "fast" && !fast) return result("skip", "covered by the full suite");
  if (check.when && !changed.files.some((file) => matchesAny(check.when!, file))) return result("skip", "no change it is about");

  const subdir = repo.config.subdir ? `${repo.config.subdir.replace(/\/+$/, "")}/` : "";
  const cwd = resolveInside(repo.path, subdir || ".");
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
    if (check.fail_on === "changed-files" && ran.code !== null) {
      const own = stripAnsi(ran.output).split("\n").filter((line) => files.some((file) => line.startsWith(`${file}(`) || line.startsWith(`${file}:`)));
      if (own.length > 0) return failed(`${plural(own.length, "problem")} in changed files`, own.slice(0, DIGEST_LINES));
      return result("warn", `exit ${ran.code}, but nothing in the changed files`, digestOf(ran.output).slice(-5), seconds);
    }
    return failed(ran.code === 127 ? "command not found" : `exit ${ran.code ?? "unknown"}`);
  }
  if (check.expect_stdout_file) {
    const wanted = readText(resolveInside(cwd, check.expect_stdout_file));
    if (wanted === null) return failed(`${check.expect_stdout_file} does not exist`, []);
    if (wanted.trim() !== ran.stdout.trim()) return failed(`${check.expect_stdout_file} differs from what the command prints`, []);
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

export const verify = async (pack: Pack, options: VerifyOptions = {}): Promise<Result> => {
  const lines: string[] = [];
  const say = (line: string): void => {
    lines.push(line);
    options.onLine?.(line);
  };
  const fast = options.fast ?? false;
  const target = readTarget(pack, options.target, options.repos);
  let repos = target.repos;
  if (options.cleanlinessOnly) repos = [];
  else if (repos.length === 0) {
    if (target.task) {
      const unknown = target.brief?.unknownRepos ?? [];
      throw new Refusal(
        unknown.length > 0 ? `the brief of ${target.task} names ${unknown.join(", ")}, which is no repo of ${pack.id}` : `nothing says which repo ${target.task} is about`,
        `name it with --repo <id>: ${pack.repos.map((repo) => repo.id).join(", ")}`,
      );
    }
    repos = await touched(pack);
    if (repos.length === 0) {
      throw new Refusal("no repo of the pack has a change, so there is nothing to verify", "name a repo or ticket to run its checks anyway");
    }
  }
  if (repos.length > 0 && !pack.trusted) {
    throw new Refusal(
      pack.registered
        ? `the verify commands of ${pack.id} changed since it was registered. What is new has a +:\n${changedLines(pack)}`
        : `${pack.id} is not registered, so nobody approved its verify commands:\n${commandLines(pack).join("\n")}`,
      `show them to the user, and once they agree, kk register ${tilde(pack.root)}`,
    );
  }

  if (target.task && !target.brief && !options.cleanlinessOnly) {
    say(`no brief for ${target.task} in plans/, so this checks ${repos.map((repo) => repo.id).join(", ")} and nothing about the ticket`);
  }

  const results: CheckResult[] = [];
  const revisions: { repo: string; path: string; head: string; uncommitted: number }[] = [];
  for (const repo of repos) {
    if (!repo.exists) {
      results.push({ repo: repo.id, name: "checkout", state: "fail", detail: "the repo is not on this machine", digest: [], seconds: 0 });
      say(`FAIL ${repo.id}: the repo is not on this machine`);
      continue;
    }
    const before = await snapshot(repo);
    revisions.push({ repo: repo.id, path: repo.path, head: before.head, uncommitted: before.files.size });
    say(`${repo.id} @ ${before.head.slice(0, 12)}${before.files.size > 0 ? ` with ${plural(before.files.size, "uncommitted file")}` : ""} in ${tilde(repo.path)}`);
    const checks = checksOf(repo);
    if (checks.length === 0) {
      results.push({ repo: repo.id, name: "checks", state: "fail", detail: "none configured", digest: [], seconds: 0 });
      say(`  FAIL no checks are configured, so nothing proves this repo works`);
      continue;
    }
    const changed = await changedFiles(repo.path);
    for (const check of checks) {
      const result = await runCheck(repo, check, changed, fast);
      results.push(result);
      say(`  ${result.state.toUpperCase()} ${result.name}${result.detail ? `: ${result.detail}` : ""}${result.seconds >= 1 ? ` (${result.seconds}s)` : ""}`);
      for (const line of result.digest) say(`    | ${line}`);
    }
    const moved = differences(before, await snapshot(repo));
    if (moved.length > 0) {
      const state = options.expectClean ? "fail" : "warn";
      const detail = `the checks changed ${moved.slice(0, 5).join(", ")}${moved.length > 5 ? ` and ${moved.length - 5} more` : ""}`;
      results.push({ repo: repo.id, name: "tree unchanged", state, detail, digest: [], seconds: 0 });
      say(`  ${state.toUpperCase()} ${detail}`);
    }
  }

  const [pins, parity, pollution] = await Promise.all([checkPins(pack), checkAllParity(pack), checkPollution(pack)]);
  const drifted = pins.filter((pin) => pin.state === "drifted" || pin.state === "missing");
  const unequal = parity.filter((copy) => copy.state === "different" || copy.state === "missing");
  for (const pin of drifted) say(`WARN contract ${describePin(pin)}`);
  for (const copy of unequal) say(`FAIL ${copy.name}: ${copy.copy} ${copy.detail}`);
  for (const entry of pollution) say(`FAIL agent file in ${entry.repo}: ${entry.path} (${entry.reason})`);
  if (pack.clientClean && pollution.length === 0) {
    const missing = pack.repos.filter((repo) => !repo.exists).length;
    say(`PASS no agent files in ${plural(pack.repos.length - missing, "repo")}${missing > 0 ? `; ${missing} not on this machine` : ""}`);
  }

  const failures = results.filter((result) => result.state === "fail").length + unequal.length + pollution.length;
  const ran = results.filter((result) => result.state === "pass").length;
  const verdict: Verdict =
    failures > 0 ? "FAIL" : ran === 0 && !options.cleanlinessOnly ? "NOTHING RAN" : "PASS";
  const skipped = results.filter((result) => result.state === "skip").length;
  const warned = results.filter((result) => result.state === "warn").length + drifted.length;
  say(
    `${verdict}: ${options.cleanlinessOnly ? "cleanliness and contracts only, no repo checks" : `${ran} passed, ${failures} failed, ${warned} warned, ${skipped} skipped`}${verdict === "NOTHING RAN" ? ". This is not evidence that anything works" : ""}`,
  );
  return {
    code: verdict === "PASS" ? 0 : 1,
    text: lines.join("\n"),
    data: { verdict, fast, revisions, checks: results, contracts: drifted, parity: unequal, pollution },
  };
};
