import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, transaction } from "./db.ts";
import { parseFileRef, repoOf } from "./pack.ts";
import type { Pack, Repo, Result } from "./types.ts";
import { dataDir, plural, readText, Refusal, tilde } from "./util.ts";

// One SQLite file for the machine. Finding an overlapping claim and adding a new one has to be a
// single atomic step, which a write transaction is and a lock folder per claim is not.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS locks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pack TEXT NOT NULL,
  repo TEXT NOT NULL,
  checkout TEXT NOT NULL,
  paths TEXT NOT NULL,
  owner TEXT NOT NULL,
  task TEXT,
  pid INTEGER,
  pid_started TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;`;

export interface Lock {
  id: number;
  repo: string;
  /** Claims are per checkout: another worktree of the repo is another place to work. */
  checkout: string;
  /** Path prefixes. Empty means the whole checkout. */
  paths: string[];
  owner: string;
  task: string | null;
  pid: number | null;
  expiresAt: number;
  /** Written by the pack's own v1 lock script, which we honour but never edit. */
  foreign?: boolean;
}

const DEFAULT_TTL_MINUTES = 30;

const lockFile = (): string => path.join(dataDir(), "locks.sqlite");

const processStart = (pid: number): string | null => {
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return ps.status === 0 && ps.stdout.trim() ? ps.stdout.trim() : null;
};

/** Gone, or its number belongs to a newer process. */
const isDead = (pid: number, started: string | null): boolean => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  const now = started === null ? null : processStart(pid);
  // Not being able to read it says nothing about whose it is.
  return now !== null && now !== started;
};

const SHELLS = /^-?(?:sh|bash|zsh|fish|dash|env|sudo|npx|npm|make|timeout)$/;

/** The nearest ancestor that outlives a single command: an agent runs each one in its own shell. */
const sessionProcess = (): { pid: number; started: string } | null => {
  let pid = process.ppid;
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    const ps = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" });
    const found = /^\s*(\d+)\s+(.+?)\s*$/.exec(ps.stdout ?? "");
    if (!found) return null;
    if (!SHELLS.test(path.basename(found[2]!))) {
      const started = processStart(pid);
      return started ? { pid, started } : null;
    }
    pid = Number(found[1]);
  }
  return null;
};

export interface Owner {
  id: string;
  pid: number | null;
  started: string | null;
}

/** Who is asking. A thread or a named owner may lose its process between turns; its claim stays. */
export const currentOwner = (explicit?: string): Owner => {
  if (explicit) return { id: explicit, pid: null, started: null };
  const thread = process.env.T3CODE_THREAD_ID;
  if (thread) return { id: `t3:${thread}`, pid: null, started: null };
  const session = sessionProcess();
  if (session) return { id: `pid:${session.pid}`, ...session };
  return { id: `user:${os.userInfo().username}`, pid: null, started: null };
};

interface Row {
  id: number;
  pack: string;
  repo: string;
  checkout: string;
  paths: string;
  owner: string;
  task: string | null;
  pid: number | null;
  pid_started: string | null;
  expires_at: number;
}

const fromRow = (row: Row): Lock => ({
  id: row.id,
  repo: row.repo,
  checkout: row.checkout,
  paths: JSON.parse(row.paths) as string[],
  owner: row.owner,
  task: row.task,
  pid: row.pid,
  expiresAt: row.expires_at,
});

/** Runs `use` in one write transaction, after dropping claims that ended or whose holder died. */
const transact = <A>(use: (db: DatabaseSync, dropped: number) => A): A => {
  const db = openDatabase(lockFile(), SCHEMA);
  try {
    return transaction(db, "write", () => {
      const over = allRows(db).filter(
        (row) => row.expires_at <= Date.now() || (row.pid !== null && isDead(row.pid, row.pid_started)) || !fs.existsSync(row.checkout),
      );
      const drop = db.prepare("DELETE FROM locks WHERE id = ?");
      for (const row of over) drop.run(row.id);
      return use(db, over.length);
    });
  } finally {
    db.close();
  }
};

const allRows = (db: DatabaseSync): Row[] => db.prepare("SELECT * FROM locks ORDER BY id").all() as unknown as Row[];

/** Claims in this pack's name, or by another pack on a checkout they share. */
const locksOf = (db: DatabaseSync, pack: Pack): Lock[] =>
  allRows(db)
    .filter((row) => row.pack === pack.id || pack.repos.some((repo) => repo.path === row.checkout))
    .map(fromRow);

/** `./src/` and `src` are one place. The root is the empty path. */
const cleanPath = (file: string): string => {
  const clean = path.posix.normalize(file).replace(/^\/+|\/+$/g, "");
  return clean === "." ? "" : clean;
};
/** Any path that is the root makes the claim one on everything. */
export const claimPaths = (files: string[]): string[] => (files.includes("") ? [] : [...new Set(files)].sort());

/** Claims made with a v1 pack's own `bin/lock`, read from its locks folder. */
const foreignLocks = (pack: Pack): Lock[] => {
  const dir = path.join(pack.root, "locks");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".lock.json"));
  } catch {
    return [];
  }
  return names.flatMap((name): Lock[] => {
    try {
      const raw = JSON.parse(readText(path.join(dir, name)) ?? "") as Record<string, unknown>;
      const expiresAt = (Number(raw.created_epoch) + Number(raw.ttl_seconds ?? 1800)) * 1000;
      const repo = pack.repos.find((candidate) => candidate.id === raw.repo);
      if (!repo || !(expiresAt > Date.now())) return [];
      return [
        {
          id: 0,
          repo: repo.id,
          checkout: repo.configuredPath,
          paths: Array.isArray(raw.paths) ? claimPaths(raw.paths.map((file) => cleanPath(String(file)))) : [],
          owner: String(raw.holder ?? name),
          task: raw.ticket ? String(raw.ticket) : null,
          pid: null,
          expiresAt,
          foreign: true,
        },
      ];
    } catch {
      return [];
    }
  });
};

export const activeLocks = (pack: Pack): Lock[] => {
  const own = fs.existsSync(lockFile())
    ? transact((db) => locksOf(db, pack))
    : [];
  return [...own, ...foreignLocks(pack)];
};

export const pathsOverlap = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === 0 ||
  b.length === 0 ||
  a.some((left) => b.some((right) => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)));

/** Thread ids run past a hundred characters, most of them the same in every thread. */
const shortOwner = (owner: string): string => (owner.length > 32 ? `${owner.slice(0, 10)}…${owner.slice(-12)}` : owner);

export const describeLock = (lock: Lock): string => {
  const minutes = Math.max(1, Math.round((lock.expiresAt - Date.now()) / 60_000));
  const what = lock.paths.length > 0 ? lock.paths.join(", ") : "everything";
  return `${lock.repo}: ${what} in ${tilde(lock.checkout)}, held by ${shortOwner(lock.owner)}${lock.task ? ` for ${lock.task}` : ""}, ${minutes} min left`;
};

/** Whether two spellings that differ in case are one file there, as on most Macs. */
const foldsCase = (repo: Pick<Repo, "commonDir">): boolean =>
  repo.commonDir !== null && fs.existsSync(path.join(repo.commonDir, "head")) && !fs.readdirSync(repo.commonDir).includes("head");

/** Other people's claims that touch `paths` of the caller's checkout of `repo`. */
export const conflictsWith = (locks: Lock[], repo: Pick<Repo, "path" | "commonDir">, paths: string[], owner: Owner): Lock[] => {
  const fold = foldsCase(repo) ? (files: string[]) => files.map((file) => file.toLowerCase()) : (files: string[]) => files;
  return locks.filter(
    (lock) => lock.checkout === repo.path && lock.owner !== owner.id && pathsOverlap(fold(lock.paths), fold(paths)),
  );
};

export interface AcquireInput {
  repo?: string | undefined;
  paths?: string[] | undefined;
  owner?: string | undefined;
  task?: string | undefined;
  ttlMinutes?: number | undefined;
}

export const acquire = (pack: Pack, input: AcquireInput): Result => {
  const id = input.repo ?? pack.currentRepo;
  if (!id) throw new Refusal("which repo to lock is not clear", "pass --repo <id>");
  const repo = repoOf(pack, id);
  if (!repo.exists) throw new Refusal(`${id} is not on this machine`, "clone it, then kk setup");
  const ttl = input.ttlMinutes ?? DEFAULT_TTL_MINUTES;
  if (!(ttl > 0 && ttl <= 24 * 60)) throw new Refusal("--ttl is in minutes, up to a day", "kk lock acquire --ttl 30");
  const paths = claimPaths(
    (input.paths ?? []).map((file) => parseFileRef(pack, file.startsWith(`${id}:`) ? file : `${id}:${file}`).file),
  );
  const owner = currentOwner(input.owner);
  const lock = transact((db) => {
    const held = locksOf(db, pack);
    const [conflict] = conflictsWith([...held, ...foreignLocks(pack)], repo, paths, owner);
    if (conflict) {
      throw new Refusal(
        `locked: ${describeLock(conflict)}`,
        process.env.T3CODE_THREAD_ID
          ? "do not wait for it: move to your own worktree with t3_worktree_handoff, or work on other paths"
          : "do not wait for it: use your own git worktree, or work on other paths",
      );
    }
    // Asking again for the same paths renews the claim.
    const key = JSON.stringify(paths);
    db.prepare("DELETE FROM locks WHERE checkout = ? AND owner = ? AND paths = ?").run(repo.path, owner.id, key);
    const expiresAt = Date.now() + ttl * 60_000;
    const added = db
      .prepare("INSERT INTO locks (pack, repo, checkout, paths, owner, task, pid, pid_started, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(pack.id, id, repo.path, key, owner.id, input.task ?? null, owner.pid, owner.started, Date.now(), expiresAt);
    return fromRow(db.prepare("SELECT * FROM locks WHERE id = ?").get(added.lastInsertRowid) as unknown as Row);
  });
  return { code: 0, text: `locked ${describeLock(lock)}`, data: lock };
};

export const release = (pack: Pack, input: { repo?: string | undefined; paths?: string[] | undefined; owner?: string | undefined; id?: number | undefined; force?: boolean }): Result => {
  if (input.repo) repoOf(pack, input.repo);
  const named = (input.paths ?? []).map((file) => parseFileRef(pack, file.includes(":") || !input.repo ? file : `${input.repo}:${file}`));
  /** Whether the paths asked for hold everything the claim does. */
  const covers = (lock: Lock): boolean =>
    named.length === 0 ||
    named.some(({ repo, file }) => repo.path === lock.checkout && file === "") ||
    (lock.paths.length > 0 &&
      lock.paths.every((held) =>
        named.some(({ repo, file }) => {
          const [own, asked] = foldsCase(repo) ? [held.toLowerCase(), file.toLowerCase()] : [held, file];
          return repo.path === lock.checkout && (own === asked || own.startsWith(`${asked}/`));
        }),
      ));
  const owner = currentOwner(input.owner);
  const { released, others } = transact((db) => {
    const locks = locksOf(db, pack)
      .filter(covers)
      .filter((lock) => (!input.repo || lock.repo === input.repo) && (input.id === undefined || lock.id === input.id));
    // Forcing needs a target, so that it cannot sweep away everybody's claims by accident.
    const mine = locks.filter((lock) => lock.owner === owner.id || (input.force === true && input.id !== undefined));
    for (const lock of mine) db.prepare("DELETE FROM locks WHERE id = ?").run(lock.id);
    return { released: mine, others: locks.filter((lock) => !mine.includes(lock)) };
  });
  if (released.length === 0 && others.length > 0) {
    throw new Refusal(
      `not yours: ${describeLock(others[0]!)}`,
      `leave it, or if its owner is gone, kk lock release --id ${others[0]!.id} --force`,
    );
  }
  if (released.length === 0 && named.length > 0) {
    throw new Refusal("no claim is held on just those paths", "kk lock status shows the claims; release one by the paths it was made with, or by --id");
  }
  return { code: 0, text: `released ${plural(released.length, "lock")}`, data: { released } };
};

export const lockStatus = (pack: Pack): Result => {
  const locks = activeLocks(pack);
  return {
    code: 0,
    text: locks.map((lock) => `${lock.foreign ? "v1" : `#${lock.id}`} ${describeLock(lock)}`).join("\n") || "no locks",
    data: locks,
  };
};

export const collectLocks = (): Result => {
  const dropped = fs.existsSync(lockFile()) ? transact((_db, count) => count) : 0;
  return { code: 0, text: `cleared ${plural(dropped, "ended lock")}`, data: { dropped } };
};
