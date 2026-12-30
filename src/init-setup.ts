import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkoutAt, git, originOf } from "./git.ts";
import { memoryFile } from "./memory.ts";
import { findPackRoot, IN_REPO_DIR, loadPack } from "./pack.ts";
import { packRootFor, readRegistry, registerPack, remoteOf, unregisterPack } from "./registry.ts";
import { checksOf, commandLines } from "./verify.ts";
import type { Pack, PackMode, RepoConfig, Result, WorkspaceConfig } from "./types.ts";
import {
  deepMerge,
  expandHome,
  isInside,
  plural,
  readJson,
  readText,
  realpath,
  Refusal,
  shellQuote,
  slug,
  tilde,
  writeFileAtomic,
  writeJson,
} from "./util.ts";

export const register = async (target: string, cwd = process.cwd()): Promise<Result> => {
  const root = await findPackRoot({ pack: target, cwd });
  const before = Object.entries(readRegistry().packs).find(([, entry]) => entry.root === root)?.[0];
  const pack = await loadPack(root, cwd, { ownId: true });
  const commands = commandLines(pack);
  const entry = await registerPack(pack, commands);
  const renamed = before !== undefined && before !== pack.id;
  if (renamed && fs.existsSync(memoryFile(before)) && !fs.existsSync(memoryFile(pack.id))) {
    fs.renameSync(memoryFile(before), memoryFile(pack.id));
  }
  const missing = pack.repos.filter((repo) => !repo.exists);
  const lines = [
    `registered ${pack.id} (${pack.mode}) at ${tilde(pack.root)}`,
    `${plural(Object.keys(entry.repos).length, "repo")} found: work in any of them, or a worktree of one, now finds this pack`,
    ...(commands.length > 0 ? ["approved for kk verify:", ...commands] : ["no verify commands yet"]),
    ...(renamed ? [`it was ${before} before; its decisions moved along, an override file named ${before}.json has to be renamed`] : []),
    ...missing.map((repo) => `missing ${repo.id}: no git repo at ${tilde(repo.configuredPath)}`),
  ];
  return {
    code: 0,
    text: lines.join("\n"),
    data: { id: pack.id, ...entry, missing: missing.map((repo) => repo.id) },
  };
};

export const unregister = (id: string): Result => {
  unregisterPack(id);
  return { code: 0, text: `unregistered ${id}; its files were not touched`, data: { id } };
};

export const list = async (): Promise<Result> => {
  const packs = await Promise.all(
    Object.entries(readRegistry().packs).map(async ([id, entry]) => {
      try {
        const pack = await loadPack(entry.root);
        const missing = pack.repos.filter((repo) => !repo.exists).map((repo) => repo.id);
        const health = missing.length === 0 ? "ok" : `missing ${missing.join(", ")}`;
        return { id, mode: pack.mode, root: entry.root, repos: pack.repos.length, health };
      } catch (error) {
        return { id, mode: entry.mode, root: entry.root, repos: 0, health: (error as Error).message };
      }
    }),
  );
  const width = Math.max(0, ...packs.map((pack) => pack.id.length));
  return {
    code: 0,
    text:
      packs
        .map(
          (pack) =>
            `${pack.id.padEnd(width)}  ${pack.mode.padEnd(7)}  ${plural(pack.repos, "repo")}  ${pack.health}  ${tilde(pack.root)}`,
        )
        .join("\n") || "no packs registered; kk init creates one, kk register adds an existing one",
    data: packs,
  };
};

const TEMPLATES = path.join(import.meta.dirname, "..", "templates");

/** Copies a template folder without replacing anything that is already there. */
const scaffold = (template: string, to: string, id: string): string[] => {
  const from = path.join(TEMPLATES, template);
  const written: string[] = [];
  for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const rel = path.relative(from, path.join(entry.parentPath, entry.name));
    // Kept without its dot in the templates, where it would take effect.
    const target = path.join(to, rel === "gitignore" ? ".gitignore" : rel);
    if (fs.existsSync(target)) continue;
    const text = fs.readFileSync(path.join(from, rel), "utf8").replaceAll("{{id}}", id);
    writeFileAtomic(target, text);
    written.push(path.relative(to, target));
  }
  return written.sort();
};

/** The repo's own check commands, as far as its manifest names them. */
const guessVerify = (repo: string): { stack?: string; verify?: Record<string, unknown> } => {
  const has = (file: string): boolean => fs.existsSync(path.join(repo, file));
  if (has("package.json")) {
    const scripts = readJson<{ scripts?: Record<string, string> }>(path.join(repo, "package.json"))?.scripts ?? {};
    const runner = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") || has("bun.lockb") ? "bun" : "npm";
    const verify: Record<string, unknown> = {};
    for (const name of ["lint", "typecheck", "test", "build"]) {
      if (scripts[name] && !/no test specified/.test(scripts[name])) verify[name] = `${runner} run ${name}`;
    }
    return { stack: "node", ...(Object.keys(verify).length > 0 ? { verify } : {}) };
  }
  const python = readText(path.join(repo, "pyproject.toml"));
  if (python !== null) {
    const uv = has("uv.lock") ? "uv run " : "";
    const verify = {
      ...(/\bruff\b/.test(python) ? { lint: `${uv}ruff check {files}` } : {}),
      ...(/\bpytest\b/.test(python) ? { test: `${uv}pytest` } : {}),
    };
    return { stack: "python", ...(Object.keys(verify).length > 0 ? { verify } : {}) };
  }
  return {};
};

export interface InitOptions {
  mode?: PackMode | undefined;
  name?: string | undefined;
  /** Repos a sidecar pack starts with. */
  repos?: string[] | undefined;
  cwd?: string | undefined;
}

export const init = async (options: InitOptions = {}): Promise<Result> => {
  const cwd = realpath(options.cwd ?? process.cwd());
  const here = await checkoutAt(cwd);
  const mode = options.mode ?? (here ? "in-repo" : "sidecar");
  if (mode === "in-repo" && !here) {
    throw new Refusal(`${tilde(cwd)} is not in a git repo`, "run it in the repo, or make a sidecar with --sidecar");
  }
  const top = mode === "in-repo" ? here!.toplevel : cwd;
  const root = mode === "in-repo" ? path.join(top, IN_REPO_DIR) : top;
  if (fs.existsSync(path.join(root, "workspace.json"))) {
    throw new Refusal(`${tilde(root)} already has a workspace.json`, `kk register ${tilde(root)}`);
  }
  if (fs.existsSync(path.join(root, "workspace.local.json"))) {
    throw new Refusal(`${tilde(root)} has a workspace.local.json but no pack`, "remove it first: it would add to what the new pack runs");
  }
  if (!options.mode) {
    const covering = await packRootFor(readRegistry(), top);
    if (covering) {
      throw new Refusal(
        `${tilde(top)} is already covered by the pack at ${tilde(covering)}`,
        "use that one; --in-repo makes a second pack here, which would hide it",
      );
    }
  }
  const id = slug(options.name ?? path.basename(top));
  const taken = readRegistry().packs[id];
  if (taken) throw new Refusal(`a pack named ${id} is already registered at ${tilde(taken.root)}`, "choose another with --name");

  const repos: Record<string, RepoConfig> = {};
  const targets = mode === "in-repo" ? [top] : (options.repos ?? []).map((repo) => path.resolve(cwd, expandHome(repo)));
  for (const target of targets) {
    const checkout = await checkoutAt(target);
    if (!checkout) throw new Refusal(`${tilde(target)} is not a git repo`, "give the folder of a clone");
    if (mode === "sidecar" && checkout.toplevel === here?.toplevel) {
      throw new Refusal(`${tilde(target)} contains the pack itself`, "put a sidecar pack outside the repos it covers");
    }
    const remote = await originOf(checkout.toplevel);
    const repoId = slug(path.basename(checkout.toplevel));
    if (repos[repoId]) {
      throw new Refusal(`two of the repos are called ${repoId}`, "start with one of them, then add the other in workspace.json under an id of its own");
    }
    repos[repoId] = {
      path: path.relative(root, checkout.toplevel) || ".",
      ...(remote ? { remote } : {}),
      ...guessVerify(checkout.toplevel),
    } as RepoConfig;
  }
  const written = scaffold(mode === "in-repo" ? "pack-in-repo" : "pack-sidecar", root, id);
  const file = path.join(root, "workspace.json");
  writeJson(file, { ...readJson<WorkspaceConfig>(file), repos });
  const pack = await loadPack(root, cwd);
  const commands = commandLines(pack);
  await registerPack(pack, commands);
  const bare = pack.repos.filter((repo) => checksOf(repo).length === 0).map((repo) => repo.id);
  return {
    code: 0,
    text: [
      `created ${mode} pack ${id} at ${tilde(root)}: ${written.join(", ")}`,
      ...(commands.length > 0 ? ["kk verify will run:", ...commands] : []),
      ...(bare.length > 0 ? [`no checks found for ${bare.join(", ")}: add them under repos.<id>.verify in workspace.json, then kk register`] : []),
      ...(mode === "sidecar" && pack.repos.length === 0 ? ['no repos yet: add them under "repos" in workspace.json, then kk register'] : []),
    ].join("\n"),
    data: { id, mode, root, written, repos: Object.keys(repos) },
  };
};

const SKIP = new Set(["node_modules", "venv", "__pycache__", "dist", "build", "target", "Library", "Applications", "Movies", "Music", "Pictures"]);

/** Git repos under `roots`, a few levels down, without looking inside any. */
const findClones = (roots: string[], maxDepth = 4): string[] => {
  const found = new Set<string>();
  const visit = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // A worktree has a `.git` file; the clone itself has the folder.
    const own = entries.find((entry) => entry.name === ".git");
    if (own) {
      if (own.isDirectory()) found.add(realpath(dir));
      return;
    }
    if (depth === maxDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIP.has(entry.name)) visit(path.join(dir, entry.name), depth + 1);
    }
  };
  for (const root of roots) visit(root, 0);
  return [...found];
};

export interface SetupOptions {
  searchDirs?: string[] | undefined;
  dryRun?: boolean | undefined;
  wireT3?: boolean | undefined;
  /** Run the T3 command instead of printing it. */
  apply?: boolean | undefined;
}

export const setup = async (pack: Pack, options: SetupOptions = {}): Promise<Result> => {
  const lines: string[] = [];
  const wanted = pack.repos
    .filter((repo) => !repo.exists)
    .map((repo) => ({ repo, remote: remoteOf(pack, repo) }));
  const overrides: Record<string, { path: string }> = {};
  if (wanted.length > 0) {
    const extra = (options.searchDirs ?? []).map((dir) => path.resolve(expandHome(dir)));
    const absent = extra.find((dir) => !fs.existsSync(dir));
    if (absent) throw new Refusal(`${tilde(absent)} does not exist`, "pass a folder that holds your clones");
    const roots = [
      ...extra,
      path.dirname(pack.mode === "in-repo" ? path.dirname(pack.root) : pack.root),
    ];
    const clones = await Promise.all(findClones(roots).map(async (dir) => ({ dir, remote: await originOf(dir) })));
    for (const { repo, remote } of wanted) {
      const matches = clones.filter((clone) => remote !== null && clone.remote === remote);
      if (matches.length === 1) {
        const { dir } = matches[0]!;
        overrides[repo.id] = { path: path.relative(pack.root, dir) };
        lines.push(`found ${repo.id} at ${tilde(dir)}`);
      } else if (matches.length > 1) {
        lines.push(`${repo.id} has ${matches.length} clones: ${matches.map(({ dir }) => tilde(dir)).join(", ")}. Put the right one in workspace.local.json`);
      } else {
        lines.push(`missing ${repo.id}${remote ? ` (${remote})` : ', which has no "remote" to look for'}`);
      }
    }
  } else {
    lines.push(`${plural(pack.repos.length, "repo")}, none missing`);
  }

  let current = pack;
  if (Object.keys(overrides).length > 0) {
    const file = path.join(pack.root, "workspace.local.json");
    if (options.dryRun) {
      lines.push(`would write ${Object.keys(overrides).length} path(s) to ${tilde(file)}`);
    } else {
      writeJson(file, deepMerge(readJson(file) ?? {}, { repos: overrides }));
      lines.push(`wrote ${tilde(file)}`);
      const ignored = await git(pack.root, ["check-ignore", "-q", "workspace.local.json"]);
      if (!ignored.ok && (await checkoutAt(pack.root))) lines.push("warning: git does not ignore workspace.local.json there");
      current = await loadPack(pack.root);
    }
  }
  if (!current.trusted) lines.push(`its verify commands are not approved for these folders yet: kk register ${tilde(pack.root)} lists and approves them`);

  let command: string[] | null = null;
  if (options.wireT3) {
    const root = pack.mode === "in-repo" ? path.dirname(pack.root) : pack.root;
    const outside = current.repos.filter((repo) => repo.exists && !isInside(repo.configuredPath, root));
    command = ["t3", "project", "add", root, "--title", pack.id, ...outside.flatMap((repo) => ["--track", repo.configuredPath])];
    if (options.apply && !options.dryRun) {
      const ran = spawnSync(command[0]!, command.slice(1), { encoding: "utf8", timeout: 30_000 });
      if (ran.status !== 0) throw new Error(`t3 project add failed: ${(ran.stderr || ran.stdout || String(ran.error ?? "")).trim()}`);
      lines.push("added to T3 Code");
    } else {
      lines.push("to add it to T3 Code:", `  ${command.map(shellQuote).join(" ")}`, "or run this again with --apply");
    }
    lines.push("to check threads as they settle, add a project script in T3 Code's settings that runs: kk verify --fast");
  }
  return { code: 0, text: lines.join("\n"), data: { overrides, t3Command: command } };
};
