import * as fs from "node:fs";
import * as path from "node:path";
import { checkoutAt, git, originOf } from "./git.ts";
import { commandsDigest, entryFor, packRootFor, readRegistry, remoteOf } from "./registry.ts";
import type { Pack, Repo, RepoConfig, WorkspaceConfig } from "./types.ts";
import {
  configDir,
  deepMerge,
  expandHome,
  isInside,
  isRecord,
  physical,
  readJson,
  realpath,
  Refusal,
  slug,
  tilde,
} from "./util.ts";

export const IN_REPO_DIR = ".kkuhinja";

const isPackDir = (dir: string): boolean => {
  const file = path.join(dir, "workspace.json");
  if (!fs.existsSync(file)) return false;
  try {
    // Other tools use this file name too (Nx, for one); a pack always lists repos.
    return isRecord((JSON.parse(fs.readFileSync(file, "utf8")) as WorkspaceConfig).repos);
  } catch {
    // Unreadable next to a rules.md is a broken pack, which loading it will explain.
    return fs.existsSync(path.join(dir, "rules.md"));
  }
};

/** The pack at `dir` itself: the folder, or its `.kkuhinja` folder. */
export const packAt = (dir: string): string | null => {
  const inRepo = path.join(dir, IN_REPO_DIR);
  if (isPackDir(inRepo)) return inRepo;
  return isPackDir(dir) ? dir : null;
};

const walkUp = (start: string): string | null => {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const found = packAt(dir);
    if (found) return found;
    if (path.dirname(dir) === dir) return null;
  }
};

const packId = (config: WorkspaceConfig, root: string, mode: Pack["mode"]): string =>
  slug(
    config.id ??
      config.factory_name ??
      config.name ??
      path.basename(mode === "in-repo" ? path.dirname(root) : root),
  );

export const loadPack = async (rootInput: string, cwd = process.cwd()): Promise<Pack> => {
  const root = realpath(rootInput);
  const base = readJson<WorkspaceConfig>(path.join(root, "workspace.json"));
  if (!base) {
    throw new Refusal(`no workspace.json in ${tilde(root)}`, "create a pack there with kk init");
  }
  if (!isRecord(base.repos)) {
    throw new Refusal(`${tilde(root)}/workspace.json has no "repos"`, "list the pack's repos there");
  }
  const registered = await entryFor(readRegistry(), root);
  // workspace.local.json is not in git, so a worktree of the pack borrows the original's.
  const home = registered && registered.entry.root !== root ? registered.entry.root : null;
  const local =
    readJson(path.join(root, "workspace.local.json")) ??
    (home ? readJson(path.join(home, "workspace.local.json")) : null);
  const mode = path.basename(root) === IN_REPO_DIR ? "in-repo" : "sidecar";
  const id = registered?.id ?? packId(base, root, mode);
  // Machine-local settings for a pack whose own files should stay as they are.
  const override = readJson(path.join(configDir(), "overrides", `${id}.json`));
  const config = deepMerge(deepMerge(base, local), override);

  // Of what would run, wherever it came from: nothing stops a pack from committing a local file.
  const commands = commandsDigest(config);

  const here = await checkoutAt(cwd);
  const taskFolder = process.env.T3CODE_WORKTREE_PATH
    ? realpath(process.env.T3CODE_WORKTREE_PATH)
    : null;

  const loadRepo = async ([repoId, repo]: [string, RepoConfig]): Promise<Repo> => {
    if (!isRecord(repo) || typeof repo.path !== "string") {
      throw new Refusal(`repo ${repoId} in ${tilde(root)}/workspace.json has no "path"`, "add one");
    }
    const target = expandHome(repo.path);
    const candidates = [root, ...(home ? [home] : [])].map((from) => path.resolve(from, target));
    const configuredPath = realpath(candidates.find((dir) => fs.existsSync(dir)) ?? candidates[0]!);
    const found = await checkoutAt(configuredPath);
    // A plain folder inside some other repository is not this repo's checkout.
    const checkout = found?.toplevel === configuredPath ? found : null;
    let current = configuredPath;
    if (checkout && here?.commonDir === checkout.commonDir) {
      current = here.toplevel;
    } else if (checkout && taskFolder && !isInside(configuredPath, taskFolder)) {
      const listed = await git(configuredPath, ["worktree", "list", "--porcelain"]);
      current =
        listed.out
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => realpath(line.slice("worktree ".length)))
          .find((dir) => isInside(dir, taskFolder) && fs.existsSync(dir)) ?? configuredPath;
    }
    return {
      id: repoId,
      path: current,
      configuredPath,
      exists: checkout !== null,
      commonDir: checkout?.commonDir ?? null,
      config: repo,
    };
  };

  const repos = await Promise.all(Object.entries(config.repos).map(loadRepo));
  // Standing in another clone of one of the repos: that clone is what the caller is working on.
  if (here && !repos.some((repo) => repo.commonDir === here.commonDir)) {
    const remote = await originOf(here.toplevel);
    const known = await Promise.all(
      repos.map(async (repo) => remoteOf({ config }, repo) ?? registered?.entry.remotes?.[repo.id] ?? (repo.exists ? await originOf(repo.path) : null)),
    );
    const clones = remote === null ? [] : repos.filter((_repo, index) => known[index] === remote);
    if (clones.length === 1) Object.assign(clones[0]!, { path: here.toplevel, commonDir: here.commonDir, exists: true });
  }
  return {
    id,
    root,
    mode,
    schemaVersion: config.schema_version ?? 1,
    clientClean: config.client_clean ?? (mode === "sidecar" || config.pollution_policy !== undefined),
    registered: registered !== null,
    commands,
    trusted: registered?.entry.commands === commands,
    approved: registered?.entry.listing ?? [],
    config,
    repos,
    currentRepo: repos.find((repo) => repo.commonDir && repo.commonDir === here?.commonDir)?.id ?? null,
  };
};

export interface Where {
  /** A registered id, or a folder holding a pack. */
  pack?: string | undefined;
  cwd?: string | undefined;
}

export const findPackRoot = async ({ pack, cwd = process.cwd() }: Where): Promise<string> => {
  const registry = readRegistry();
  if (pack) {
    const entry = registry.packs[pack];
    if (entry) return entry.root;
    const root = packAt(path.resolve(cwd, expandHome(pack)));
    if (root) return root;
    throw new Refusal(`no pack named or located at ${pack}`, "kk list shows the registered packs");
  }
  const start = realpath(cwd);
  const own = walkUp(start) ?? (await packRootFor(registry, start));
  if (own) return own;

  const projectRoot = process.env.T3CODE_PROJECT_ROOT;
  if (projectRoot && fs.existsSync(projectRoot)) {
    const project = realpath(projectRoot);
    const inTask =
      process.env.T3CODE_WORKTREE_PATH !== undefined &&
      isInside(start, realpath(process.env.T3CODE_WORKTREE_PATH));
    // Someone standing in an unrelated repository is not asking about the thread's project.
    if (isInside(start, project) || inTask || !(await checkoutAt(start))) {
      const found = packAt(project) ?? (await packRootFor(registry, project));
      if (found) return found;
    }
  }
  throw new Refusal(
    `no pack covers ${tilde(start)}`,
    "carry on without one, or create one with kk init, or point at one with --pack",
  );
};

export const openPack = async (where: Where = {}): Promise<Pack> =>
  loadPack(await findPackRoot(where), where.cwd);

export const repoOf = (pack: Pack, id: string): Repo => {
  const repo = pack.repos.find((candidate) => candidate.id === id);
  if (!repo) {
    throw new Refusal(
      `pack ${pack.id} has no repo ${id}`,
      `use one of: ${pack.repos.map((candidate) => candidate.id).join(", ")}`,
    );
  }
  return repo;
};

/** Splits `<repo>:<path>`, or takes the current repo for a bare path. */
export const parseFileRef = (pack: Pack, ref: string): { repo: Repo; file: string } => {
  const colon = ref.indexOf(":");
  const id = colon > 0 ? ref.slice(0, colon) : pack.currentRepo ?? (pack.repos.length === 1 ? pack.repos[0]!.id : null);
  if (!id) throw new Refusal(`${ref} does not say which repo it is in`, "write it as <repo>:<path>");
  const repo = repoOf(pack, id);
  const raw = colon > 0 ? ref.slice(colon + 1) : ref;
  const full = physical(path.resolve(repo.path, raw));
  if (!raw || !isInside(full, repo.path)) {
    throw new Refusal(`${ref} is outside the ${id} repo`, "give a path relative to the repo's root");
  }
  return { repo, file: path.relative(repo.path, full).split(path.sep).join("/") };
};
