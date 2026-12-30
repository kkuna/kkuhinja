import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readRules, ruleTags } from "./brief.ts";
import { git, originOf } from "./git.ts";
import type { IdentityRule, Pack, Result } from "./types.ts";
import { configDir, globMatch, matchesAny, plural, readJson, readText, tilde } from "./util.ts";

export interface Finding {
  level: "ok" | "info" | "warn" | "fail";
  area: "account" | "files" | "tools" | "pack";
  text: string;
}

const run = (command: string, args: string[]): Promise<{ found: boolean; ok: boolean; out: string }> =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000, env: { ...process.env, TWG_AGENT_DEFAULTS: "1" } }, (error, stdout, stderr) =>
      resolve({ found: (error as NodeJS.ErrnoException | null)?.code !== "ENOENT", ok: error === null, out: `${stdout}\n${stderr}` }),
    ).stdin?.end();
  });

/** Accounts `gh` is logged in to, the active one first. Names only. */
export const parseGhAccounts = (output: string): string[] => {
  const accounts: { name: string; active: boolean }[] = [];
  for (const line of output.split("\n")) {
    const account = /Logged in to \S+ account ([^\s(]+)/.exec(line);
    if (account) accounts.push({ name: account[1]!, active: false });
    else if (/Active account: true/.test(line) && accounts.length > 0) accounts.at(-1)!.active = true;
  }
  return accounts.sort((a, b) => Number(b.active) - Number(a.active)).map((account) => account.name);
};

const accounts = async (pack: Pack): Promise<Finding[]> => {
  const machine = readJson<{ rules?: IdentityRule[] }>(path.join(configDir(), "identity.json"))?.rules ?? [];
  const rules = [...(pack.config.identity ?? []), ...machine];
  const places = [
    { id: `pack ${pack.id}`, path: pack.root },
    ...pack.repos.filter((repo) => repo.exists && pack.mode === "sidecar").map((repo) => ({ id: repo.id, path: repo.path })),
  ];
  const gh = await run("gh", ["auth", "status"]);
  const logins = parseGhAccounts(gh.out);
  const found = await Promise.all(
    places.map(async (place): Promise<Finding[]> => {
      const [email, name, remote] = await Promise.all([
        git(place.path, ["config", "user.email"]),
        git(place.path, ["config", "user.name"]),
        originOf(place.path),
      ]);
      if (!remote) return [{ level: "info", area: "account", text: `${place.id}: no remote` }];
      if (!email.ok) return [{ level: "fail", area: "account", text: `${place.id}: git has no user.email` }];
      const who = `${name.out} <${email.out}> for ${remote}`;
      const rule = rules.find((candidate) => globMatch(candidate.remote, remote));
      if (!rule) return [{ level: "info", area: "account", text: `${place.id}: ${who}, no rule to check it against` }];
      const wrong: Finding[] = [];
      if (rule.email && !globMatch(rule.email, email.out)) {
        wrong.push({ level: "fail", area: "account", text: `${place.id}: ${who}, but commits there use ${rule.email}` });
      }
      if (rule.gh && !logins.some((login) => globMatch(rule.gh!, login))) {
        wrong.push({ level: "warn", area: "account", text: `${place.id}: gh is not logged in as ${rule.gh}` });
      } else if (rule.gh && !globMatch(rule.gh, logins[0]!)) {
        wrong.push({ level: "info", area: "account", text: `${place.id}: needs gh account ${rule.gh}; ${logins[0]} is active` });
      }
      return wrong.length > 0 ? wrong : [{ level: "ok", area: "account", text: `${place.id}: ${who}` }];
    }),
  );
  return found.flat();
};

const HOME_PATH = /(?:file:\/\/)?\/(?:Users|home)\/(?!(?:me|you|user|username|name|example|runner)\b)[A-Za-z0-9][\w.-]*(?=[/\s"'`)\]]|$)/;
const LINK = /\[[^\]]*\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g;

const DEFAULT_SCAN = ["*.md", "*.json", "*.jsonc", "*.toml", "*.yml", "*.yaml", "*.example"];

/** Files that go to other people: what git tracks or would add, else everything in the folder. */
const sharedFiles = async (root: string): Promise<string[]> => {
  const listed = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (listed.ok) return [...new Set(listed.out.split("\0").filter(Boolean))];
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes("node_modules"))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
};

/** Markdown without fenced and inline code, line numbers kept. */
const prose = (text: string): string[] => {
  let fence = false;
  return text.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      return "";
    }
    return fence ? "" : line.replace(/`[^`]*`/g, "");
  });
};

export const scanFiles = async (pack: Pack): Promise<Finding[]> => {
  const { scan, forbidden = [] } = pack.config.doctor ?? {};
  // With `scan`, an in-repo pack answers for its whole repo.
  const root = scan && pack.mode === "in-repo" ? path.dirname(pack.root) : pack.root;
  const names = (await sharedFiles(root)).filter((name) => matchesAny(scan ?? DEFAULT_SCAN, name));
  const found: Finding[] = [];
  const add = (text: string): void => void found.push({ level: "fail", area: "files", text });
  for (const name of names) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1024 * 1024) continue;
    const text = readText(file) ?? "";
    if (text.includes("\0")) continue;
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      const home = HOME_PATH.exec(line);
      if (home) add(`${name}:${index + 1} has a path from one machine: ${home[0]}`);
      const word = forbidden.find((entry) => line.toLowerCase().includes(entry.toLowerCase()));
      if (word) add(`${name}:${index + 1} mentions ${word}`);
    });
    const byName = forbidden.find((entry) => name.toLowerCase().includes(entry.toLowerCase()));
    if (byName) add(`${name} is named after ${byName}`);
    if (!name.endsWith(".md")) continue;
    prose(text).forEach((line, index) => {
      for (const [, link] of line.matchAll(LINK)) {
        if (/^(?:[a-z][a-z0-9+.-]*:|#|\/|<|\{)/i.test(link!)) continue;
        let target = link!.replace(/[?#].*$/, "");
        try {
          target = decodeURIComponent(target);
        } catch {
          // Not an encoded path. Look for it as written.
        }
        if (!fs.existsSync(path.resolve(path.dirname(file), target))) add(`${name}:${index + 1} links to ${link}, which does not exist`);
      }
    });
  }
  return found.length > 0 ? found : [{ level: "ok", area: "files", text: `${plural(names.length, "shared file")}: no machine paths or dead links` }];
};

const REPO_FIELDS = new Set(["path", "remote", "mode", "stack", "subdir", "memory", "contracts", "rule_tags", "notes", "verify", "phase"]);

/** What the pack says that nothing will act on: a misspelt field, a missing file, a tag no repo has. */
const checkPack = (pack: Pack): Finding[] => {
  const found: Finding[] = [];
  const add = (level: "warn" | "fail", text: string): void => void found.push({ level, area: "pack", text });
  for (const repo of pack.repos) {
    for (const field of Object.keys(repo.config)) {
      if (!REPO_FIELDS.has(field)) add("warn", `${repo.id} has a field kk does not know: ${field}`);
    }
    for (const file of [...(repo.config.contracts ?? []), ...(repo.config.memory ? [repo.config.memory] : [])]) {
      if (!fs.existsSync(path.join(pack.root, file))) add("fail", `${repo.id} points at ${file}, which does not exist`);
    }
  }
  const known = ruleTags(pack, pack.repos.map((repo) => repo.id));
  for (const tag of readRules(pack, null).tags) {
    if (!known.has(tag) && tag !== "global") add("warn", `rules.md uses the tag ${tag}, which is no repo id or rule_tag, so those rules are never shown`);
  }
  return found;
};

const tools = async (pack: Pack, agentlog: boolean): Promise<Finding[]> => {
  const found: Finding[] = [];
  const { jira } = pack.config;
  if (jira?.site) {
    const twg = await run("twg", ["auth", "profile", "list"]);
    if (!twg.found) found.push({ level: "warn", area: "tools", text: `twg is not installed, so ${jira.site} tickets cannot be read` });
    else if (twg.out.includes(jira.site) && /status: "?valid/.test(twg.out)) found.push({ level: "ok", area: "tools", text: `twg is logged in to ${jira.site}` });
    else found.push({ level: "warn", area: "tools", text: `twg has no valid login for ${jira.site}` });
  }
  if (agentlog) {
    const health = await run("agentlog", ["health"]);
    if (!health.found) {
      found.push({
        level: "info",
        area: "tools",
        text: "agentlog is not installed. It indexes T3, Claude Code and Codex history for catch-up and retro. To set it up: brew install happytoolin/happytap/agentlog, then agentlog detect",
      });
    } else {
      found.push(
        health.ok
          ? { level: "ok", area: "tools", text: "agentlog is installed and answers" }
          : { level: "warn", area: "tools", text: "agentlog is installed but agentlog health failed; run agentlog doctor" },
      );
    }
  }
  return found;
};

export const diagnose = async (pack: Pack, options: { agentlog?: boolean } = {}): Promise<Finding[]> => {
  const missing = pack.repos.filter((repo) => !repo.exists);
  const state: Finding = !pack.registered
    ? { level: "warn", area: "pack", text: "not registered: kk register lets its repos find it and approves its commands" }
    : !pack.trusted
      ? { level: "warn", area: "pack", text: "its verify commands changed since kk register, or this is another clone" }
      : { level: "ok", area: "pack", text: `registered at ${tilde(pack.root)}` };
  return [
    state,
    ...checkPack(pack),
    ...missing.map((repo): Finding => ({ level: "warn", area: "pack", text: `${repo.id}: no git repo at ${tilde(repo.configuredPath)}` })),
    ...(await Promise.all([accounts(pack), scanFiles(pack), tools(pack, options.agentlog ?? false)])).flat(),
  ];
};

export const doctor = async (pack: Pack, options: { agentlog?: boolean } = {}): Promise<Result> => {
  const findings = await diagnose(pack, options);
  const fails = findings.filter((finding) => finding.level === "fail").length;
  const warns = findings.filter((finding) => finding.level === "warn").length;
  return {
    code: fails > 0 ? 1 : 0,
    text: [
      `pack ${pack.id} on ${os.hostname().split(".")[0]}`,
      ...findings.map((finding) => `${finding.level.padEnd(4)} ${finding.area.padEnd(7)} ${finding.text}`),
      `${plural(fails, "problem")}, ${plural(warns, "warning")}`,
    ].join("\n"),
    data: findings,
  };
};
