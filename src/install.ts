import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Result } from "./types.ts";
import { realpath, Refusal, tilde, writeFileAtomic } from "./util.ts";

const REPO = path.join(import.meta.dirname, "..");

/** Codex reads ~/.agents/skills itself, so a link in ~/.codex would list the skill twice. */
const links = (): { from: string; to: string }[] => {
  const home = os.homedir();
  const skill = path.join(REPO, "skills", "kkuhinja");
  return [
    ...["kk", "kkuhinja"].map((name) => ({ from: path.join(home, ".local", "bin", name), to: path.join(REPO, "bin", "kk") })),
    ...[".agents/skills", ".claude/skills", ".gemini/config/skills"].map((dir) => ({ from: path.join(home, dir, "kkuhinja"), to: skill })),
  ];
};

const existing = (file: string): fs.Stats | undefined => fs.lstatSync(file, { throwIfNoEntry: false });

export const installGlobal = (): Result => {
  const wanted = links();
  // Every place is checked before the first link is made.
  for (const { from, to } of wanted) {
    if (existing(from) && realpath(from) !== realpath(to)) {
      throw new Refusal(`${tilde(from)} is something else already`, "move it away, then install again");
    }
  }
  const made = wanted.filter(({ from }) => !existing(from));
  for (const { from, to } of made) {
    fs.mkdirSync(path.dirname(from), { recursive: true });
    fs.symlinkSync(to, from);
  }
  const lines = wanted.map((link) => `${made.includes(link) ? "linked" : "kept  "} ${tilde(link.from)}`);
  const bin = path.join(os.homedir(), ".local", "bin");
  if (!(process.env.PATH ?? "").split(path.delimiter).includes(bin)) lines.push(`${tilde(bin)} is not on PATH`);
  return { code: 0, text: lines.join("\n"), data: { linked: made.map(({ from }) => from) } };
};

const MARK = /^\/\/ Installed by kk\. Digest ([0-9a-f]{64})\. .*\n/;
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

const workflowsDir = (): string =>
  process.env.T3CODE_WORKFLOWS || path.join(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"), "workflows");

/** Copies the workflows, leaving alone any that were edited since they were installed. */
export const installWorkflows = (options: { only?: string[]; force?: boolean } = {}): Result => {
  const from = path.join(REPO, "templates", "t3-workflows");
  const to = workflowsDir();
  const names = fs.readdirSync(from).filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"));
  const ids = names.map((name) => name.slice(0, -3));
  const unknown = options.only?.find((id) => !ids.includes(id));
  if (unknown) throw new Refusal(`there is no workflow ${unknown}`, `choose from ${ids.join(", ")}`);
  const wanted = options.only?.length ? options.only.map((id) => `${id}.ts`) : names;
  // The helpers first: the server loads each workflow as soon as it appears.
  const helpers = fs.readdirSync(path.join(from, "kk-lib")).sort().map((name) => path.join("kk-lib", name));
  const files = [...helpers, ...wanted].map((name) => {
    const body = fs
      .readFileSync(path.join(from, name), "utf8")
      .replace('"{{node}}"', () => JSON.stringify(process.execPath))
      .replace('"{{kk}}"', () => JSON.stringify(path.join(REPO, "bin", "kk")));
    return { name, target: path.join(to, name), text: `// Installed by kk. Digest ${digest(body)}. Edit it and kk will leave it alone.\n${body}` };
  });
  const lines: string[] = [];
  const written: string[] = [];
  for (const file of files) {
    const current = existing(file.target) ? fs.readFileSync(file.target, "utf8") : null;
    if (current === file.text) {
      lines.push(`current ${file.name}`);
      continue;
    }
    const mark = current === null ? null : MARK.exec(current);
    if (current !== null && !options.force && (!mark || digest(current.slice(mark[0].length)) !== mark[1])) {
      lines.push(`kept    ${file.name}, which was edited (--force replaces it)`);
      continue;
    }
    writeFileAtomic(file.target, file.text);
    written.push(file.name);
    lines.push(`${current === null ? "added  " : "updated"} ${file.name}`);
  }
  lines.push(`in ${tilde(to)}. They run once Workflows is on in T3 Code: Settings, Labs, Workflows.`);
  if (wanted.includes("kk-drift.ts")) lines.push("kk-drift then runs by itself at 09:00 on weekdays.");
  return { code: 0, text: lines.join("\n"), data: { dir: to, written } };
};
