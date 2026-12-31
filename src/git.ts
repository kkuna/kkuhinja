import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { realpath, Refusal, tilde } from "./util.ts";

export interface GitOutput {
  ok: boolean;
  out: string;
  err: string;
}

/**
 * Git exports these to its hooks. Left in place they would point every `git -C <repo>` below at
 * the repository whose hook is running.
 */
const HOOK_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
];

export const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of HOOK_ENV) delete env[name];
  return { ...env, ...extra };
};

/** A repo's own config or a bare repo hidden in its tree must not get to run a program. */
const SAFE = ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", "-c", "log.showSignature=false"];

/** Runs git without prompting and without refreshing the index of a repo we only read. */
export const git = (cwd: string, args: string[], timeout = 15_000): Promise<GitOutput> =>
  new Promise((resolve) => {
    const child = execFile(
      "git",
      [...SAFE, "-C", cwd, ...args],
      {
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        env: cleanEnv({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }),
      },
      (error, stdout, stderr) =>
        resolve({
          ok: error === null,
          out: stdout.replace(/\n$/, ""),
          err: stderr.trim() || (error?.killed ? `git ${args[0]} timed out` : (error?.message ?? "")),
        }),
    );
    child.stdin?.end();
  });

/** `git()` for the few places that cannot wait on a promise. Null on failure. */
export const gitNow = (cwd: string, args: string[]): string | null => {
  const ran = spawnSync("git", [...SAFE, "-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 10_000,
    env: cleanEnv({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" }),
  });
  return ran.status === 0 ? ran.stdout.trim() : null;
};

export interface Checkout {
  toplevel: string;
  commonDir: string;
  /** Made by `git worktree add`, so nobody else's edits are in it. */
  linked: boolean;
}

export const checkoutAt = async (dir: string): Promise<Checkout | null> => {
  if (!fs.existsSync(dir)) return null;
  const found = await git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
    "--git-dir",
  ]);
  if (!found.ok) return null;
  const [toplevel, commonDir, gitDir] = found.out.split("\n");
  if (!toplevel || !commonDir || !gitDir) return null;
  return {
    toplevel: realpath(toplevel),
    commonDir: realpath(commonDir),
    linked: realpath(commonDir) !== realpath(gitDir),
  };
};

/** `origin/<default>`, read from the remote's HEAD rather than assumed. Null without a remote. */
export const defaultRef = async (repo: string): Promise<string | null> => {
  const head = await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.out) return head.out;
  const refs = await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]);
  const names = refs.ok ? refs.out.split("\n") : [];
  for (const name of ["origin/main", "origin/master", "origin/develop", "origin/trunk"]) {
    if (names.includes(name)) return name;
  }
  return null;
};

export interface FileChange {
  /** Porcelain XY status. */
  status: string;
  path: string;
}

/** Every uncommitted change, untracked files one by one. A rename is a deletion and an addition. */
export const changes = async (repo: string, ...more: string[]): Promise<FileChange[]> => {
  const status = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", ...more], 30_000);
  if (!status.ok) throw new Error(`git status failed in ${repo}: ${status.err}`);
  return status.out
    .split("\0")
    .filter((field) => field.length > 3)
    .map((field) => ({ status: field.slice(0, 2), path: field.slice(3) }));
};

export interface RepoStatus {
  branch: string;
  head: string;
  defaultRef: string | null;
  ahead: number;
  behind: number;
  dirty: number;
  fetchWarning: string | null;
}

const FETCH_FRESH_MS = 5 * 60_000;

/** Fetches `origin` unless someone did in the last few minutes. Returns a warning, or null. */
const refresh = async (repo: string, commonDir: string): Promise<string | null> => {
  try {
    if (Date.now() - fs.statSync(path.join(commonDir, "FETCH_HEAD")).mtimeMs < FETCH_FRESH_MS) {
      return null;
    }
  } catch {
    // Never fetched.
  }
  const remote = await git(repo, ["remote", "get-url", "origin"]);
  if (!remote.ok) return null;
  const fetched = await git(repo, ["fetch", "--quiet", "--no-tags", "origin"], 20_000);
  return fetched.ok ? null : `fetch failed: ${fetched.err.split("\n")[0]}`;
};

export const repoStatus = async (
  repo: string,
  commonDir: string,
  fetch: boolean,
): Promise<RepoStatus> => {
  const fetchWarning = fetch ? await refresh(repo, commonDir) : null;
  const [ref, branch, head, dirty] = await Promise.all([
    defaultRef(repo),
    git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(repo, ["rev-parse", "--short", "HEAD"]),
    changes(repo),
  ]);
  const counts = ref
    ? await git(repo, ["rev-list", "--left-right", "--count", `${ref}...HEAD`])
    : null;
  const [behind = 0, ahead = 0] = counts?.ok ? counts.out.split(/\s+/).map(Number) : [];
  return {
    branch: branch.ok ? branch.out : "(detached)",
    head: head.ok ? head.out : "(no commits)",
    defaultRef: ref,
    ahead,
    behind,
    dirty: dirty.length,
    fetchWarning,
  };
};

export interface Changed {
  /** The default branch's ref. */
  base: string;
  /** Changed files that are there to be read. */
  files: string[];
  /** Those, and the ones deleted or renamed away. */
  touched: string[];
}

/** What differs from the default branch's merge base, committed or not. */
export const changedFiles = async (repo: string): Promise<Changed> => {
  const ref = await defaultRef(repo);
  const touched = new Set<string>();
  if (ref) {
    const base = await git(repo, ["merge-base", ref, "HEAD"]);
    const committed = base.ok ? await git(repo, ["diff", "--name-only", "--no-renames", "-z", base.out, "HEAD"]) : base;
    if (!committed.ok) {
      // An empty answer here would skip every check about a changed file.
      throw new Refusal(`cannot tell what changed in ${tilde(repo)}: it shares no history with ${ref}`, "if it is a shallow clone, git fetch --unshallow");
    }
    for (const file of committed.out.split("\0")) if (file) touched.add(file);
  }
  for (const change of await changes(repo)) touched.add(change.path);
  const all = [...touched].sort();
  return { base: ref ?? "HEAD", files: all.filter((file) => fs.existsSync(path.join(repo, file))), touched: all };
};

/**
 * Files the default branch already has that differ now, committed or not, deleted ones included.
 * Null when there is nothing to compare with.
 */
export const editedFiles = async (repo: string): Promise<string[] | null> => {
  const ref = await defaultRef(repo);
  const base = await git(repo, ref ? ["merge-base", ref, "HEAD"] : ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const edited = base.ok ? await git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=a", "-z", base.out], 30_000) : base;
  return edited.ok ? edited.out.split("\0").filter(Boolean) : null;
};

/** Files git ignores, a wholly ignored folder as one entry that ends in a slash. */
export const ignoredFiles = async (repo: string): Promise<string[]> => {
  const listed = await git(repo, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], 30_000);
  if (!listed.ok) throw new Error(`git ls-files failed in ${repo}: ${listed.err}`);
  return listed.out.split("\0").filter(Boolean);
};

export const sha256File = (file: string): string | null => {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
};

/** `host/org/repo` in lower case for any spelling of a git URL, or null. */
export const normalizeRemote = (url: string): string | null => {
  const text = url.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(text);
  const full = /^[a-z+]+:\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::\d+)?\/(.+)$/i.exec(text);
  const match = full ?? scp;
  if (match) {
    // `github.com-work` is the usual ssh_config alias for a second account. Over any other
    // protocol it would be a different host.
    const ssh = full === null || /^(?:git\+)?ssh:/i.test(text);
    const host = ssh
      ? match[1]!.replace(/^(github\.com|gitlab\.com|bitbucket\.org)-[\w-]+$/i, "$1")
      : match[1]!;
    return `${host}/${match[2]!.replace(/^\/+/, "")}`.toLowerCase();
  }
  if (/^[\w.-]+\.[a-z]+\/[\w./-]+$/i.test(text)) return text.toLowerCase();
  return /^[\w.-]+\/[\w.-]+$/.test(text) ? `github.com/${text}`.toLowerCase() : null;
};

export const originOf = async (repo: string): Promise<string | null> => {
  const url = await git(repo, ["remote", "get-url", "origin"]);
  return url.ok ? normalizeRemote(url.out) : null;
};
