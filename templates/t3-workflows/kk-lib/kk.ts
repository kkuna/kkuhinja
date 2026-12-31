// Runs kk as its own process, so a long check never holds up the T3 server.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";

// Filled in by `kk install-workflows`: the server may not have either on its PATH.
const NODE = "{{node}}";
const KK = "{{kk}}";

/** kk's JSON. Exit code 1 is an answer (a check failed); 2 is a refusal, which fails the step. */
const run = (cwd: string, args: readonly string[]): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: `${path.dirname(NODE)}${path.delimiter}${process.env.PATH ?? ""}` };
    execFile(
      NODE,
      ["--disable-warning=ExperimentalWarning", KK, ...args, "--json"],
      { cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: 2 * 60 * 60 * 1000 },
      (error, stdout, stderr) => {
        try {
          if (error && error.code !== 1) throw new Error(stderr.trim() || error.message);
          resolve(JSON.parse(stdout));
        } catch (cause) {
          reject(new Error(`kk ${args[0]}: ${stderr.trim() || (cause as Error).message}`));
        }
      },
    ).stdin?.end();
  });

export const kk = <A>(cwd: string, args: readonly string[], pick: (data: any) => A) =>
  Effect.tryPromise({
    try: async () => pick(await run(cwd, args)),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** As in kk's src/git.ts: no prompts, no optional locks, and not the repo of a hook that is running. */
const git = (cwd: string, args: readonly string[]): Promise<string | null> =>
  new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") || name.startsWith("GIT_CONFIG") || name.startsWith("GIT_SSH")));
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", "-C", cwd, ...args],
      { env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, timeout: 30_000 },
      (error, stdout) => resolve(error ? null : stdout.trim()),
    ).stdin?.end();
  });

/** The full id of a commit this repo has, or null. */
export const commitOf = async (repo: string, name: string): Promise<string | null> =>
  name.trim() === "" ? null : git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name.trim()}^{commit}`]);

/**
 * The commits a change's name can stand for: a pull request's head on the remote, or a branch,
 * commit or range here and on origin. Empty when the words name none of these, and null when they
 * name a pull request that origin does not show.
 */
export const headsOf = async (repo: string, change: string): Promise<string[] | null> => {
  const text = change.trim();
  const pull = async (number: string): Promise<string[] | null> => {
    const listed = await git(repo, ["ls-remote", "origin", `refs/pull/${number}/head`, `refs/merge-requests/${number}/head`]);
    return listed ? listed.split("\n").map((line) => line.split("\t")[0]!) : null;
  };
  const exact = /^[#!]?(\d{1,6})$/.exec(text)?.[1] ?? /^https?:\/\/\S+\/(?:pull|merge_requests)\/(\d+)(?:[/?#]\S*)?$/.exec(text)?.[1];
  if (exact) return pull(exact);
  const name = text.replace(/^(?:branch|commit|range)\s+/i, "");
  if (/\s/.test(name)) {
    // Not next to a character a branch name could have: `pr41-fix` is a branch.
    const numbers = new Set([...name.matchAll(/(?<![\w./-])(?:pull request|merge request|pr|mr)\s*[#!]?(\d{1,6})(?![\w/-]|\.\w)/gi)].map((match) => match[1]!));
    return numbers.size === 1 ? pull([...numbers][0]!) : [];
  }
  const range = /^.*?\.{2,3}(.*)$/.exec(name);
  const head = range ? range[1] || "HEAD" : name;
  const found = await Promise.all([commitOf(repo, head), commitOf(repo, `origin/${head}`)]);
  const commits = [...new Set(found.filter((commit) => commit !== null))];
  const short = /^(?:pr|mr)[#!]?(\d{1,6})$/i.exec(name)?.[1];
  return commits.length === 0 && short ? pull(short) : commits;
};

export const packArgs = (pack: string | undefined): string[] => (pack ? ["--pack", pack] : []);

/** Who does a step, as T3 names its providers and models. Needed when the project has no default model. */
export const Model = Schema.Struct({ instanceId: Schema.String, model: Schema.String });

/** Names the text of a task's brief, so that a later change of what was asked is noticed. */
export const briefId = (data: any): string | null =>
  data.brief ? createHash("sha256").update(String(data.brief.text)).digest("hex").slice(0, 12) : null;

/** Only a ticket has a brief to look up; any other task is a description. */
export const isTicket = (task: string): boolean => /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(task);
