import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Something the caller must do differently. Printed as two lines, exit code 2, never retried. */
export class Refusal extends Error {
  readonly next: string;
  constructor(reason: string, next: string) {
    super(reason);
    this.next = next;
  }
}

export const configDir = (): string =>
  process.env.KK_CONFIG_DIR || path.join(os.homedir(), ".config", "kkuhinja");
export const dataDir = (): string =>
  process.env.KK_DATA_DIR || path.join(os.homedir(), ".local", "share", "kkuhinja");

export const expandHome = (p: string): string =>
  p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;

/** Shows a path the way a person would type it. */
export const tilde = (p: string): string => {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
};

/** The physical path, or the absolute path when it does not exist. */
export const realpath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Follows every symlink there is on the way to `p`, including when its last parts do not exist yet. */
export const physical = (p: string): string => {
  const full = path.resolve(p);
  try {
    return fs.realpathSync(full);
  } catch {
    const parent = path.dirname(full);
    return parent === full ? full : path.join(physical(parent), path.basename(full));
  }
};

export const isInside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
};

/** Resolves `rel` under `root`, refusing anything that would leave it, through a symlink too. */
export const resolveInside = (root: string, rel: string): string => {
  const full = physical(path.resolve(root, rel));
  if (!isInside(full, physical(root))) {
    throw new Refusal(`${rel} points outside ${tilde(root)}`, "use a path inside that folder");
  }
  return full;
};

export const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** Reads a file named by a pack, which may not lead out of it. Null when there is none. */
export const readInside = (root: string, rel: string): string | null => readText(resolveInside(root, rel));

export const readJson = <T>(file: string): T | null => {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Refusal(
      `${tilde(file)} is not valid JSON: ${(error as Error).message}`,
      "fix the file and run the command again",
    );
  }
};

/** Replaces the file in one rename, so a reader never sees half of it. */
export const writeFileAtomic = (file: string, text: string, mode?: number): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, text, mode === undefined ? {} : { mode });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
};

export const writeJson = (file: string, value: unknown): void =>
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `override` wins; objects merge key by key, everything else is replaced. */
export const deepMerge = <T>(base: T, override: unknown): T => {
  if (!isRecord(base) || !isRecord(override)) return (override ?? base) as T;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === "__proto__") continue;
    merged[key] = isRecord(merged[key]) && isRecord(value) ? deepMerge(merged[key], value) : value;
  }
  return merged as T;
};

const globCache = new Map<string, RegExp>();

/**
 * Glob match over `/` separated paths. `*` stays within a segment and `**` crosses them. A pattern
 * without a slash is tried against the basename too, as .gitignore does.
 */
export const globMatch = (pattern: string, value: string): boolean => {
  let regex = globCache.get(pattern);
  if (!regex) {
    const source = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\/|\*\*|\*|\?/g, (token) =>
        token === "**/" ? "(?:.*/)?" : token === "**" ? ".*" : token === "*" ? "[^/]*" : "[^/]",
      );
    regex = new RegExp(`^${source}$`, "i");
    globCache.set(pattern, regex);
  }
  if (regex.test(value)) return true;
  return !pattern.includes("/") && regex.test(value.slice(value.lastIndexOf("/") + 1));
};

export const matchesAny = (patterns: readonly string[], value: string): boolean =>
  patterns.some((pattern) => globMatch(pattern, value));

export const shellQuote = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
/** Plain text: no colours, and only the last state of a line that redrew itself. */
export const stripAnsi = (text: string): string =>
  text.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/^.*\r(?!$)/gm, "");

/** Shows control characters instead of obeying them, so a command cannot hide part of itself. */
export const visible = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

export const plural = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** An id that is safe as a file name. */
export const slug = (value: string): string =>
  value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "pack";
