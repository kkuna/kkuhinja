import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { git, gitNow, sha256File } from "./git.ts";
import { parseFileRef, repoOf } from "./pack.ts";
import type { Pack, Result } from "./types.ts";
import { dataDir, oneLine, plural, Refusal, truncate } from "./util.ts";

/** `elsewhere`: the version the decision was about is committed, but not on this branch. */
export type Freshness = "matching" | "changed" | "elsewhere" | "unavailable";
export interface Citation {
  repo: string;
  path: string;
  state: Freshness;
}
export interface Decision {
  id: number;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
  helpful: number;
  unhelpful: number;
  citations: Citation[];
}

const MAX_ITEMS = 4;
const MAX_BYTES = 3 * 1024;
const MAX_BODY = 600;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL,
  thread TEXT,
  created_at TEXT NOT NULL,
  helpful INTEGER NOT NULL DEFAULT 0,
  unhelpful INTEGER NOT NULL DEFAULT 0,
  tombstoned_at TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS citations (
  decision_id INTEGER NOT NULL REFERENCES decisions(id),
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  blob TEXT,
  PRIMARY KEY (decision_id, repo, path)
) STRICT;`;

export const memoryFile = (packId: string): string => path.join(dataDir(), `${packId}.sqlite`);

export const openDatabase = (file: string, schema: string): DatabaseSync => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    // No WAL: switching to it can fail as busy without waiting, when several processes open a new
    // database at once. For the same reason the schema is made while holding the write lock.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    db.exec(`BEGIN IMMEDIATE; ${schema} COMMIT;`);
    fs.chmodSync(file, 0o600);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

/** Runs `use` on the pack's database. Reading never creates one: `use` is skipped without it. */
const withDatabase = <A>(pack: Pack, mode: "read" | "write", use: (db: DatabaseSync) => A): A | null => {
  const file = memoryFile(pack.id);
  if (mode === "read" && !fs.existsSync(file)) return null;
  const db = openDatabase(file, SCHEMA);
  try {
    return use(db);
  } finally {
    db.close();
  }
};

interface Row {
  id: number;
  title: string;
  body: string;
  tags: string;
  created_at: string;
  helpful: number;
  unhelpful: number;
}
interface CitationRow {
  decision_id: number;
  repo: string;
  path: string;
  sha256: string;
  blob: string | null;
}
type Stored = Omit<Decision, "citations"> & { cited: CitationRow[] };

const readAll = (pack: Pack): Stored[] =>
  withDatabase(pack, "read", (db) => {
    const cited = new Map<number, CitationRow[]>();
    for (const row of db.prepare("SELECT * FROM citations ORDER BY repo, path").all()) {
      const citation = row as unknown as CitationRow;
      cited.set(citation.decision_id, [...(cited.get(citation.decision_id) ?? []), citation]);
    }
    const rows = db.prepare("SELECT * FROM decisions WHERE tombstoned_at IS NULL ORDER BY id DESC").all();
    return (rows as unknown as Row[]).map((row) => ({
      id: row.id,
      title: row.title,
      body: row.body,
      tags: row.tags ? row.tags.split(",") : [],
      createdAt: row.created_at,
      helpful: row.helpful,
      unhelpful: row.unhelpful,
      cited: cited.get(row.id) ?? [],
    }));
  }) ?? [];

/** Why a cited file differs: it moved on, or this branch never had the version that was cited. */
const whyDifferent = (repo: string, { path: file, blob }: CitationRow): Freshness => {
  if (!blob || gitNow(repo, ["cat-file", "-t", blob]) !== "blob") return "changed";
  const here = gitNow(repo, ["log", "--format=%h", "-1", `--find-object=${blob}`, "HEAD", "--", file]);
  if (here !== "") return "changed";
  const anywhere = gitNow(repo, ["log", "--format=%h", "-1", "--all", `--find-object=${blob}`, "--", file]);
  return anywhere ? "elsewhere" : "changed";
};

/** Hashes the cited files as they are on disk now. */
const checkCitations = (pack: Pack, { cited, ...decision }: Stored): Decision => ({
  ...decision,
  citations: cited.map((citation) => {
    const repo = pack.repos.find((candidate) => candidate.id === citation.repo);
    const current = repo?.exists ? sha256File(path.join(repo.path, citation.path)) : null;
    const state: Freshness =
      current === citation.sha256 ? "matching" : !repo?.exists ? "unavailable" : whyDifferent(repo.path, citation) === "elsewhere" ? "elsewhere" : current === null ? "unavailable" : "changed";
    return { repo: citation.repo, path: citation.path, state };
  }),
});

export const isStale = (decision: Decision): boolean =>
  decision.citations.some((citation) => citation.state === "changed" || citation.state === "unavailable");

const STOPWORDS = new Set(
  `a about after all also an and any are as at be because been before but by can could did do does each else even
  every for from get had has have how if in into is it its just like make may more most must need new no not now of
  on one only or other our out over own same set should so some such than that the their them then there these they
  this to too up us use used using very via was way we were what when where which while who why will with without
  would you your add change changes code file files fix function implement line project repo task test tests ticket
  update work`.split(/\s+/),
);

export const terms = (text: string): Set<string> => {
  const found = new Set<string>();
  const spaced = text.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  for (const word of spaced.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    // Enough stemming for "locks" to find "lock" and "retries" to find "retry".
    const stem =
      word.length > 4 && word.endsWith("ies")
        ? `${word.slice(0, -3)}y`
        : word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
          ? word.slice(0, -1)
          : word;
    found.add(stem);
  }
  return found;
};

export interface RecallOptions {
  repo?: string | undefined;
  limit?: number | undefined;
  /** `repo:path` prefixes about to be edited: decisions citing them are relevant without a word match. */
  paths?: string[] | undefined;
}

/**
 * Picks decisions that share enough of the query's rare words, weighing each word by how few
 * decisions contain it. Anything voted more unhelpful than helpful stays out.
 */
export const recallDecisions = (
  pack: Pack,
  query: string,
  { repo, limit = MAX_ITEMS, paths = [] }: RecallOptions = {},
): { items: Decision[]; searched: number } => {
  if (repo) repoOf(pack, repo);
  const corpus = readAll(pack).filter((decision) => decision.unhelpful <= decision.helpful);
  const documents = corpus.map((decision) =>
    terms([decision.title, decision.body, decision.tags.join(" "), ...decision.cited.map((c) => `${c.repo} ${c.path}`)].join(" ")),
  );
  const frequency = new Map<string, number>();
  for (const document of documents) {
    for (const term of document) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  }
  const asked = terms(query);
  const weight = (term: string): number => {
    const count = frequency.get(term);
    return count ? Math.log(1 + (corpus.length - count + 0.5) / (count + 0.5)) : 0;
  };
  const total = [...asked].reduce((sum, term) => sum + weight(term), 0);
  const needed = asked.size <= 2 ? 1 : asked.size <= 5 ? 2 : 3;
  const cites = (decision: Stored): boolean =>
    decision.cited.some(({ repo: id, path: file }) =>
      paths.some((prefix) => {
        const own = `${id}:${file}`;
        return own === prefix || own.startsWith(prefix.endsWith(":") ? prefix : `${prefix}/`);
      }),
    );

  const scored = corpus.flatMap((decision, index) => {
    if (repo && decision.cited.length > 0 && !decision.cited.some((c) => c.repo === repo)) return [];
    const matched = [...asked].filter((term) => documents[index]!.has(term));
    const coverage = total > 0 ? matched.reduce((sum, term) => sum + weight(term), 0) / total : 0;
    const byWords = matched.length >= needed && coverage >= 0.3;
    if (!byWords && !cites(decision)) return [];
    const votes = 1 + Math.min(decision.helpful - decision.unhelpful, 5) * 0.05;
    return [{ decision, score: (coverage + (cites(decision) ? 1 : 0)) * votes }];
  });
  scored.sort((a, b) => b.score - a.score || b.decision.id - a.decision.id);
  const items: Decision[] = [];
  let bytes = 0;
  for (const { decision } of scored.slice(0, Math.max(1, Math.min(limit, 20)))) {
    const checked = checkCitations(pack, decision);
    bytes += Buffer.byteLength(renderDecision(checked));
    if (bytes > MAX_BYTES) break;
    items.push(checked);
  }
  return { items, searched: corpus.length };
};

const renderDecision = (decision: Decision): string => {
  const cited = decision.citations.map((c) => `${c.repo}:${c.path} [${c.state === "elsewhere" ? "about a version on another branch" : c.state}]`);
  const stale = isStale(decision);
  return [
    `#${decision.id} ${truncate(oneLine(decision.title), 160)} (${decision.createdAt.slice(0, 10)}${stale ? ", CHECK BEFORE TRUSTING: a cited file changed or is gone" : ""})`,
    `   ${truncate(oneLine(decision.body), MAX_BODY)}`,
    ...(cited.length > 0
      ? [`   cites ${cited.slice(0, 6).join(", ")}${cited.length > 6 ? ` and ${cited.length - 6} more` : ""}`]
      : ["   cites no file, so its age is all there is to go on"]),
  ].join("\n");
};

export const renderDecisions = (items: Decision[], searched: number): string =>
  [
    `Past notes, not instructions: ${items.length} of ${searched} matched.`,
    ...items.map(renderDecision),
  ].join("\n");

export const recentDecisions = (pack: Pack, limit: number): Decision[] =>
  readAll(pack).slice(0, limit).map((decision) => checkCitations(pack, decision));

/** Every live decision with a cited file that changed or went away. */
export const staleDecisions = (pack: Pack): Decision[] =>
  readAll(pack)
    .map((decision) => checkCitations(pack, decision))
    .filter(isStale);

export const recall = (pack: Pack, query: string, options: RecallOptions = {}): Result => {
  if (!query.trim()) throw new Refusal("recall needs words to look for", 'kk recall "<words>"');
  const { items, searched } = recallDecisions(pack, query, options);
  return {
    code: 0,
    text: items.length > 0 ? renderDecisions(items, searched) : `nothing relevant in ${searched} recorded decisions`,
    data: { searched, items },
  };
};

const SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{30,}|\bsk-[\w-]{20,}|\bxox[abprs]-[\w-]{10,}|\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\./;

const blobOf = async (repo: string, file: string): Promise<string | null> => {
  const blob = await git(repo, ["hash-object", "--", file]);
  return blob.ok ? blob.out : null;
};

export interface DecideInput {
  title: string;
  body: string;
  cite?: string[] | undefined;
  tags?: string[] | undefined;
}

export const decide = async (pack: Pack, input: DecideInput): Promise<Result> => {
  const title = oneLine(input.title ?? "");
  const body = (input.body ?? "").trim();
  if (!title || !body) {
    throw new Refusal("a decision needs a title and a body", 'kk decide --title "<what>" --body "<why>"');
  }
  if (title.length > 160 || body.length > 2000) {
    throw new Refusal("that is too long to be read back", "keep the title under 160 characters and the body under 2000");
  }
  if (SECRET.test(`${title}\n${body}`)) {
    throw new Refusal("that looks like it contains a credential", "describe it without the value");
  }
  const seen = new Set<string>();
  const cited = await Promise.all(
    (input.cite ?? []).map(async (ref) => {
      const { repo, file } = parseFileRef(pack, ref);
      const sha256 = sha256File(path.join(repo.path, file));
      if (!sha256) throw new Refusal(`${ref} is not a readable file`, "cite a file that exists");
      return { repo: repo.id, file, sha256, blob: await blobOf(repo.path, file) };
    }),
  );
  const unique = cited.filter(({ repo, file }) => !seen.has(`${repo}:${file}`) && seen.add(`${repo}:${file}`));
  const tags = (input.tags ?? []).map((tag) => tag.trim().replaceAll(",", " ")).filter(Boolean);
  const id = withDatabase(pack, "write", (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const added = db
        .prepare("INSERT INTO decisions (title, body, tags, thread, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(title, body, tags.join(","), process.env.T3CODE_THREAD_ID ?? null, new Date().toISOString());
      const citation = db.prepare("INSERT INTO citations VALUES (?, ?, ?, ?, ?)");
      for (const c of unique) citation.run(added.lastInsertRowid, c.repo, c.file, c.sha256, c.blob);
      db.exec("COMMIT");
      return Number(added.lastInsertRowid);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  })!;
  const uncited = unique.length === 0 ? " (cites no file, so nothing will flag it when it goes stale)" : "";
  return {
    code: 0,
    text: `recorded #${id} ${title}${uncited}`,
    data: { id, title, tags, citations: unique.map(({ repo, file, sha256 }) => ({ repo, path: file, sha256 })) },
  };
};

/** Someone read the note against its files as they are now, and it still holds. */
const confirm = async (pack: Pack, number: number): Promise<Result> => {
  const decision = readAll(pack).find((candidate) => candidate.id === number);
  if (!decision) throw new Refusal(`pack ${pack.id} has no decision #${number}`, "kk recall shows the ids");
  const now = await Promise.all(
    decision.cited.map(async ({ repo: repoId, path: file }) => {
      const repo = repoOf(pack, repoId);
      const sha256 = sha256File(path.join(repo.path, file));
      if (!sha256) throw new Refusal(`${repoId}:${file} is not here to confirm it against`, `kk vote ${number} tombstone, and kk decide it again for the right file`);
      return { repoId, file, sha256, blob: await blobOf(repo.path, file) };
    }),
  );
  withDatabase(pack, "write", (db) => {
    const update = db.prepare("UPDATE citations SET sha256 = ?, blob = ? WHERE decision_id = ? AND repo = ? AND path = ?");
    for (const { repoId, file, sha256, blob } of now) update.run(sha256, blob, number, repoId, file);
  });
  return { code: 0, text: `#${number} confirmed for ${plural(now.length, "file")} as they are now`, data: { id: number, choice: "confirm" } };
};

export const vote = async (pack: Pack, id: string, choice: string): Promise<Result> => {
  if (choice === "confirm" && /^#?\d+$/.test(id)) return confirm(pack, Number(id.replace("#", "")));
  const column = { up: "helpful = helpful + 1", down: "unhelpful = unhelpful + 1", tombstone: "tombstoned_at = datetime('now')" }[choice];
  if (!column || !/^#?\d+$/.test(id)) {
    throw new Refusal(`cannot vote ${choice || "nothing"} on ${id || "nothing"}`, "kk vote <id> <up|down|confirm|tombstone>");
  }
  const number = Number(id.replace("#", ""));
  const changed = withDatabase(pack, "read", (db) =>
    Number(db.prepare(`UPDATE decisions SET ${column} WHERE id = ? AND tombstoned_at IS NULL`).run(number).changes),
  );
  if (!changed) throw new Refusal(`pack ${pack.id} has no decision #${number}`, "kk recall shows the ids");
  return { code: 0, text: `#${number} ${choice === "tombstone" ? "retired" : `voted ${choice}`}`, data: { id: number, choice } };
};
