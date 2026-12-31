import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, transaction } from "./db.ts";
import { changes, defaultRef, git, sha256File } from "./git.ts";
import type { Pack, Repo } from "./types.ts";
import { dataDir, isInside, realpath } from "./util.ts";

const BATCH = 200;
/** Years of use, and still a small file. */
const KEEP = 5000;

const must = async (repo: string, args: string[]): Promise<string> => {
  const ran = await git(repo, args, 60_000);
  if (!ran.ok) throw new Error(`git ${args[0]} failed in ${repo}: ${ran.err}`);
  return ran.out;
};

/** Files git was told not to look at (assume-unchanged, skip-worktree), so status is silent on them. */
export const unwatched = async (repo: string): Promise<string[]> => {
  const flagged = (await must(repo, ["ls-files", "-v", "-z"])).split("\0").filter((line) => /^[a-zS] /.test(line));
  if (flagged.length === 0) return [];
  // A sparse checkout leaves files out on purpose; those are as they are in HEAD.
  const sparse = (await git(repo, ["config", "--type=bool", "core.sparseCheckout"])).out === "true";
  return flagged
    .filter((line) => !sparse || !/^S/i.test(line) || fs.lstatSync(path.join(repo, line.slice(2)), { throwIfNoEntry: false }))
    .map((line) => line.slice(2));
};

/**
 * The files of a repo that lies in this one without belonging to it. Read here rather than by git,
 * which would run the filters that repo's own config names. Installed dependencies are left out, as
 * they are everywhere.
 */
const strangerIn = async (root: string): Promise<string> => {
  const hash = createHash("sha256").update((await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).out);
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if ([".git", "node_modules", ".venv"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        if (entry.isFile() && sha256File(full) === null) throw new Error(`cannot read ${full}`);
        const held = entry.isSymbolicLink() ? fs.readlinkSync(full) : entry.isFile() ? sha256File(full) : null;
        hash.update(`${path.relative(root, full)}\0${fs.lstatSync(full).mode}\0${held}\0`);
      }
    }
  };
  walk(root);
  return hash.digest("hex");
};

/** What git would record for the files on disk that differ from HEAD. Writes no objects. */
const overlay = async (repo: string, entries: Map<string, string>): Promise<void> => {
  const paths = [...new Set([...(await changes(repo, "--ignore-submodules=none")).map((change) => change.path.replace(/\/$/, "")), ...(await unwatched(repo))])];
  if (paths.length === 0) return;
  const [mode, format] = await Promise.all([git(repo, ["config", "--type=bool", "core.fileMode"]), git(repo, ["rev-parse", "--show-object-format"])]);
  const files: { file: string; mode: string }[] = [];
  for (const file of paths) {
    const full = path.join(repo, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const target = fs.readlinkSync(full, { encoding: "buffer" });
      entries.set(file, `120000 ${createHash(format.out === "sha256" ? "sha256" : "sha1").update(`blob ${target.length}\0`).update(target).digest("hex")}`);
    } else if (stat?.isDirectory() && fs.existsSync(path.join(full, ".git"))) {
      if (!(await git(repo, ["ls-files", "--stage", "--", `:(literal)${file}`])).out.startsWith("160000 ")) {
        entries.set(file, `stranger ${await strangerIn(full)}`);
        continue;
      }
      // A submodule. The status of this repo has just looked into it in the same way.
      const head = await git(full, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      const now = await fingerprint(full);
      const clean = head.ok && now === (await fingerprint(full, head.out));
      entries.set(file, `160000 ${clean ? head.out : `edited ${now}`}`);
    } else if (stat?.isFile()) {
      const before = entries.get(file)?.slice(0, 6);
      const executable = mode.out === "false" ? before === "100755" : (stat.mode & 0o100) !== 0;
      files.push({ file, mode: executable ? "100755" : "100644" });
    } else {
      entries.delete(file);
    }
  }
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const ids = (await must(repo, ["hash-object", "--", ...batch.map(({ file }) => file)])).split("\n");
    if (ids.length !== batch.length) throw new Error(`git hash-object skipped a file in ${repo}`);
    batch.forEach((entry, index) => entries.set(entry.file, `${entry.mode} ${ids[index]}`));
  }
};

/**
 * Names the contents of a checkout, or of one commit. Both give the same answer for the same files,
 * so committing what was checked changes nothing. Files git ignores are not in it, nor is what
 * `leaveOut` names.
 */
export const fingerprint = async (repo: string, commit?: string, leaveOut: (file: string, entry: string) => boolean = () => false): Promise<string> => {
  const entries = new Map<string, string>();
  const from = commit ?? ((await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"])).out || null);
  if (from) {
    for (const line of (await must(repo, ["ls-tree", "-r", "-z", "--full-tree", from])).split("\0")) {
      const tab = line.indexOf("\t");
      const [mode, , id] = line.slice(0, tab).split(" ");
      if (tab > 0) entries.set(line.slice(tab + 1), `${mode} ${id}`);
    }
  }
  if (!commit) await overlay(repo, entries);
  const hash = createHash("sha256");
  for (const file of [...entries.keys()].filter((name) => !leaveOut(name, entries.get(name)!)).sort()) hash.update(`${entries.get(file)}\0${file}\0`);
  return hash.digest("hex");
};

/**
 * The contents of a pack's repo. A pack that lives in the repo keeps its reviews there, and writing
 * down what a review found does not change what it was about. Only plain notes right in that folder:
 * a link, a program or a file that instructs agents still counts.
 */
export const contentsOf = (pack: Pack, repo: Repo, commit?: string): Promise<string> => {
  const root = realpath(pack.root);
  const home = [repo.path, repo.configuredPath].map(realpath).find((folder) => isInside(root, folder));
  const reviews = home === undefined ? null : `${path.relative(home, path.join(root, "reviews")).split(path.sep).join("/")}/`;
  return fingerprint(repo.path, commit, (file, entry) => {
    if (reviews === null || !file.startsWith(reviews) || !entry.startsWith("100644 ")) return false;
    const name = file.slice(reviews.length);
    return /^[^/]+\.md$/.test(name) && !/^(agents|claude|gemini|template)\b/i.test(name);
  });
};

/** Where a commit left the default branch, which decides what counts as changed. */
export const baseOf = async (repo: string, commit = "HEAD"): Promise<string | null> => {
  const ref = await defaultRef(repo);
  return ref ? (await git(repo, ["merge-base", ref, commit])).out || null : null;
};

export interface Receipt {
  id: number;
  createdAt: string;
  repo: string;
  path: string;
  head: string;
  tree: string;
  /** Null when no check asks what changed. */
  base: string | null;
  /** Digest of the repo's checks. */
  commands: string;
  fast: boolean;
  /** `moved`: the files changed while the checks ran, so nobody knows which ones were checked. */
  state: "pass" | "fail" | "nothing" | "moved";
  task: string | null;
  seconds: number;
  checks: { name: string; state: string; detail: string }[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  head TEXT NOT NULL,
  tree TEXT NOT NULL,
  base TEXT,
  commands TEXT NOT NULL,
  fast INTEGER NOT NULL,
  state TEXT NOT NULL,
  task TEXT,
  seconds REAL NOT NULL,
  checks TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS receipts_repo ON receipts (repo, id);`;

const receiptFile = (pack: Pack): string => path.join(dataDir(), "receipts", `${pack.id}.sqlite`);

const using = <A>(pack: Pack, use: (db: DatabaseSync) => A): A => {
  const db = openDatabase(receiptFile(pack), SCHEMA);
  try {
    return use(db);
  } finally {
    db.close();
  }
};

/** Returns the new ids, in order. */
export const saveReceipts = (pack: Pack, receipts: Omit<Receipt, "id" | "createdAt">[]): number[] =>
  using(pack, (db) =>
    transaction(db, "write", () => {
      const now = new Date().toISOString();
      const insert = db.prepare(
        "INSERT INTO receipts (created_at, repo, path, head, tree, base, commands, fast, state, task, seconds, checks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const ids = receipts.map((r) =>
        Number(insert.run(now, r.repo, r.path, r.head, r.tree, r.base, r.commands, r.fast ? 1 : 0, r.state, r.task, r.seconds, JSON.stringify(r.checks)).lastInsertRowid),
      );
      db.prepare("DELETE FROM receipts WHERE id <= (SELECT MAX(id) FROM receipts) - ?").run(KEEP);
      return ids;
    }),
  );

const read = (row: Record<string, unknown>): Receipt => {
  const { created_at, fast, checks, ...rest } = row;
  return { ...rest, createdAt: created_at, fast: fast === 1, checks: JSON.parse(String(checks)) } as Receipt;
};

/** Newest first. Reading never creates the file. */
const select = (pack: Pack, where: string, ...values: (string | number)[]): Receipt[] =>
  fs.existsSync(receiptFile(pack))
    ? using(pack, (db) => db.prepare(`SELECT * FROM receipts WHERE ${where} ORDER BY id DESC LIMIT 200`).all(...values).map(read))
    : [];

export const receiptsFor = (pack: Pack, repo: string, tree: string): Receipt[] => select(pack, "repo = ? AND tree = ?", repo, tree);
export const recentReceipts = (pack: Pack, repo: string): Receipt[] => select(pack, "repo = ?", repo);
