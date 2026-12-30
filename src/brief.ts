import * as fs from "node:fs";
import * as path from "node:path";
import type { Pack } from "./types.ts";
import { readInside } from "./util.ts";

export interface Rules {
  /** Rules that block a merge, continuation lines included. */
  block: string[];
  /** Patterns that exist in the code and must not be copied. */
  deprecated: string[];
  /** Every tag the file uses, wanted or not. */
  tags: string[];
}

const RULE = /^(?:[-*]|\d+[.)])\s+(?:\*\*)?(?:\[([^\]]+)\](?!\())?/;
const DIVIDER = /^\|[\s:|-]+\|?\s*$/;

const tagsIn = (text: string): string[] => text.split(/[,\s]+/).filter(Boolean).map((tag) => tag.toLowerCase());

/**
 * The rules of `rules.md` tagged with any of `tags`; all of them when `tags` is null. A rule
 * without a tag holds everywhere: showing one too many is better than losing one.
 */
export const readRules = (pack: Pack, tags: ReadonlySet<string> | null): Rules => {
  const used = new Set<string>();
  const wanted = (text: string | undefined): boolean => {
    const own = tagsIn(text ?? "global");
    for (const tag of own) used.add(tag);
    return tags === null || own.some((tag) => tags.has(tag));
  };
  const rules: Rules = { block: [], deprecated: [], tags: [] };
  let section: "block" | "deprecated" | null = null;
  let level = 0;
  let open = false;
  let blank = true;
  const lines = (readInside(pack.root, "rules.md") ?? "").replace(/<!--[\s\S]*?-->/g, "").split("\n");
  lines.forEach((line, index) => {
    const heading = /^(#{1,6}) /.exec(line)?.[1]?.length;
    if (heading) {
      const named = /\bdeprecated\b|\bdo not copy\b/i.test(line) ? "deprecated" : /\bblock(?:s|ers?|ing)?\b/i.test(line) ? "block" : null;
      // A heading below the section's own only divides it.
      if (named || heading <= level) {
        section = named;
        level = heading;
      }
      open = false;
    } else if (section === "block") {
      const rule = RULE.exec(line);
      if (rule) {
        open = wanted(rule[1]);
        if (open) rules.block.push(line.replace(/^(?:[-*]|\d+[.)])\s+/, ""));
      } else if (line.trim() && !/^\s/.test(line) && blank) {
        // A paragraph of its own is about the list, not part of a rule.
        open = false;
      } else if (open && line.trim()) {
        rules.block[rules.block.length - 1] += `\n${/^\s/.test(line) ? line : `  ${line}`}`;
      }
    } else if (section === "deprecated" && line.startsWith("|") && !DIVIDER.test(line) && !DIVIDER.test(lines[index + 1] ?? "")) {
      const scope = (line.split("|")[1] ?? "").replace(/[`*[\]]/g, "").trim();
      if (wanted(scope || undefined)) rules.deprecated.push(line);
    }
    blank = !line.trim();
  });
  rules.tags = [...used];
  return rules;
};

export const ruleTags = (pack: Pack, repoIds: string[]): Set<string> =>
  new Set(
    pack.repos
      .filter((repo) => repoIds.includes(repo.id))
      .flatMap((repo) => ["global", repo.id, ...(repo.config.rule_tags ?? [])])
      .map((tag) => tag.toLowerCase()),
  );

export interface Brief {
  id: string;
  /** Relative to the pack. */
  file: string;
  text: string;
  title: string;
  /** Repos named on its `Primary Repo` line. */
  repos: string[];
  /** Names on that line that are no repo of the pack. */
  unknownRepos: string[];
}

export const readBrief = (pack: Pack, target: string): Brief | null => {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(target)) return null;
  const plans = path.join(pack.root, "plans");
  let names: string[];
  try {
    names = fs.readdirSync(plans);
  } catch {
    return null;
  }
  const name = names.find((candidate) => candidate.toLowerCase() === `${target.toLowerCase()}.md`);
  if (!name || name.toLowerCase() === "template.md") return null;
  const text = (readInside(pack.root, `plans/${name}`) ?? "").trim();
  const line = text.split("\n").slice(0, 40).find((candidate) => /primary repo/i.test(candidate)) ?? "";
  // Whole ids only: `app` is not named by a line about `app-admin`.
  const words = new Set(line.split(/[^\w./-]+/).map((word) => word.replace(/^[./]+|[./]+$/g, "")));
  return {
    id: name.slice(0, -3),
    file: `plans/${name}`,
    text,
    title: (/^#\s+(.+)$/m.exec(text)?.[1] ?? name).trim(),
    repos: pack.repos.filter((repo) => words.has(repo.id)).map((repo) => repo.id),
    unknownRepos: [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]!).filter((name) => !pack.repos.some((repo) => repo.id === name)),
  };
};
