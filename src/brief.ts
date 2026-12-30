import * as fs from "node:fs";
import * as path from "node:path";
import type { Pack } from "./types.ts";
import { readText } from "./util.ts";

export interface Rules {
  /** Rules that block a merge, continuation lines included. */
  block: string[];
  /** Patterns that exist in the code and must not be copied. */
  deprecated: string[];
}

const RULE = /^[-*] \*\*\[([^\]]+)\]/;
const ROW = /^\|\s*`?\[([^\]]+)\]`?\s*\|/;

const tagsIn = (text: string): string[] => text.split(/[,\s]+/).map((tag) => tag.toLowerCase());

/** The rules of `rules.md` tagged with any of `tags`; all of them when `tags` is null. */
export const readRules = (pack: Pack, tags: ReadonlySet<string> | null): Rules => {
  const wanted = (text: string): boolean => tags === null || tagsIn(text).some((tag) => tags.has(tag));
  const rules: Rules = { block: [], deprecated: [] };
  let section: "block" | "deprecated" | null = null;
  let open = false;
  for (const line of (readText(path.join(pack.root, "rules.md")) ?? "").split("\n")) {
    if (/^#{1,3} /.test(line)) {
      section = /^#+ .*\bBLOCK\b/.test(line) ? "block" : /^#+ .*\bDEPRECATED\b/i.test(line) ? "deprecated" : null;
      open = false;
    } else if (section === "block") {
      const rule = RULE.exec(line);
      if (rule) {
        open = wanted(rule[1]!);
        if (open) rules.block.push(line.replace(/^[-*] /, ""));
      } else if (open && /^\s+\S/.test(line)) {
        rules.block[rules.block.length - 1] += `\n${line}`;
      } else if (line.trim()) {
        open = false;
      }
    } else if (section === "deprecated") {
      const row = ROW.exec(line);
      if (row && wanted(row[1]!)) rules.deprecated.push(line);
    }
  }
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
  const text = (readText(path.join(plans, name)) ?? "").trim();
  const line = text.split("\n").slice(0, 40).find((candidate) => /primary repo/i.test(candidate)) ?? "";
  // Whole ids only: `app` is not named by a line about `app-admin`.
  const words = new Set(line.split(/[^\w./-]+/).map((word) => word.replace(/^[./]+|[./]+$/g, "")));
  return {
    id: name.slice(0, -3),
    file: `plans/${name}`,
    text,
    title: (/^#\s+(.+)$/m.exec(text)?.[1] ?? name).trim(),
    repos: pack.repos.filter((repo) => words.has(repo.id)).map((repo) => repo.id),
  };
};
