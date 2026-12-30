import * as fs from "node:fs";
import * as path from "node:path";
import { changes, defaultRef, git } from "./git.ts";
import type { Pack, Repo } from "./types.ts";
import { globMatch, matchesAny, readText } from "./util.ts";

const NAMES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".claude", ".agents", ".factory", ".kkuhinja", ".cursorrules", ".windsurfrules"];
const GLOBS = ["*review*.md", "*.factory.lock", "*.lock.json"];
/** Hook managers a repo may well use for itself. */
const KNOWN_HOOK = /git[- ]lfs|pre-commit|lefthook|husky|simple-git-hooks/i;

export interface Violation {
  repo: string;
  path: string;
  reason: string;
}

const inspect = async (pack: Pack, repo: Repo): Promise<Violation[]> => {
  const policy = pack.config.pollution_policy ?? {};
  const names = policy.forbidden_untracked_or_new_names ?? NAMES;
  const forbidden = new Set([...names, ".kkuhinja"].map((name) => name.toLowerCase()));
  const globs = policy.forbidden_untracked_globs ?? GLOBS;
  const allowed = (file: string): boolean =>
    (policy.allow ?? []).some((entry) => {
      const colon = entry.indexOf(":");
      return colon > 0 && entry.slice(0, colon) === repo.id && globMatch(entry.slice(colon + 1), file);
    });
  const found = new Map<string, Violation>();
  const add = (file: string, reason: string): void => {
    if (!allowed(file) && !found.has(file)) found.set(file, { repo: repo.id, path: file, reason });
  };
  const isForbidden = (file: string): boolean =>
    file.toLowerCase().split("/").some((part) => forbidden.has(part));

  const base = await defaultRef(repo.path);
  const [local, committed] = await Promise.all([
    changes(repo.path),
    // Already committed on this branch. Names only: a document about reviews may be the product's.
    base ? git(repo.path, ["diff", "--name-only", "--no-renames", "-z", "--diff-filter=A", `${base}...HEAD`]) : null,
  ]);
  for (const change of local) {
    // Files the repo already tracks are the client's own.
    if (change.status !== "??" && !change.status.includes("A")) continue;
    if (isForbidden(change.path)) add(change.path, "agent file");
    else if (matchesAny(globs, path.posix.basename(change.path))) add(change.path, "agent output");
  }
  // Without shared history, what the default branch does not have is still the answer.
  const added = committed && !committed.ok ? await git(repo.path, ["diff", "--name-only", "--no-renames", "-z", "--diff-filter=A", base!, "HEAD"]) : committed;
  for (const file of added?.ok ? added.out.split("\0") : []) {
    if (file && isForbidden(file)) add(file, "agent file committed on this branch");
  }
  const hooks = path.join(repo.commonDir!, "hooks");
  for (const name of fs.existsSync(hooks) ? fs.readdirSync(hooks) : []) {
    if (name.endsWith(".sample") || name.startsWith(".")) continue;
    const file = path.join(hooks, name);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile() && !KNOWN_HOOK.test(readText(file) ?? "")) {
      add(`.git/hooks/${name}`, "git hook");
    }
  }
  return [...found.values()];
};

/** Agent files in repos that are not ours to put them in. Empty for a pack without `client_clean`. */
export const checkPollution = async (pack: Pack): Promise<Violation[]> => {
  if (!pack.clientClean) return [];
  return (await Promise.all(pack.repos.filter((repo) => repo.exists).map((repo) => inspect(pack, repo)))).flat();
};
