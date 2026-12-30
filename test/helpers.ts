import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after } from "node:test";

/** A throwaway HOME, so no test can read or write the real registry, database or git config. */
export const sandbox = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kk-test-")));
  process.env.HOME = path.join(dir, "home");
  process.env.KK_CONFIG_DIR = path.join(dir, "config");
  process.env.KK_DATA_DIR = path.join(dir, "data");
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("T3CODE_")) delete process.env[name];
  }
  fs.mkdirSync(process.env.HOME);
  fs.writeFileSync(
    process.env.GIT_CONFIG_GLOBAL,
    "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n",
  );
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

export const write = (root: string, files: Record<string, unknown>): void => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
};

export const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A committed repo. With `remote`, it is a clone, so it has origin/HEAD. */
export const makeRepo = (
  root: string,
  files: Record<string, unknown> = { "README.md": "hi\n" },
  options: { remote?: boolean; branch?: string } = {},
): string => {
  const seed = options.remote ? `${root}.origin` : root;
  fs.mkdirSync(seed, { recursive: true });
  sh(seed, "init", "-q", "-b", options.branch ?? "main");
  write(seed, files);
  commit(seed, "first");
  if (options.remote) {
    execFileSync("git", ["clone", "-q", seed, root], { stdio: "ignore" });
  }
  return root;
};

export const commit = (repo: string, message: string): string => {
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", message);
  return sh(repo, "rev-parse", "HEAD");
};

const KK = path.join(import.meta.dirname, "..", "bin", "kk");

export const kk = (
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): { code: number | null; out: string; err: string } => {
  const run = spawnSync(KK, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
