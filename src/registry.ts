import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { openDatabase, transaction } from "./db.ts";
import { checkoutAt, normalizeRemote, originOf } from "./git.ts";
import type { Pack, PackMode, Repo, WorkspaceConfig } from "./types.ts";
import { configDir, isInside, readJson, realpath, Refusal, tilde, writeJson } from "./util.ts";

export interface RegistryEntry {
  root: string;
  mode: PackMode;
  /** The pack's own repository and where the pack sits in it, so its worktrees are recognised. */
  commonDir: string | null;
  prefix: string;
  /** Physical git common dir of every repo found when the pack was registered, by repo id. */
  repos: Record<string, string>;
  /** Their remotes, by repo id, and the pack's own: another clone is the same repo. */
  remotes?: Record<string, string>;
  packRemote?: string | null;
  /** Common dir of every clone the commands were approved for. A remote is only a claim. */
  clones?: string[];
  /** Digest of the commands the pack had when it was registered. `verify` runs no others. */
  commands: string;
  /** Those commands as they were listed, to point out what changed later. */
  listing?: string[];
  registeredAt: string;
}

export interface Registry {
  version: 1;
  packs: Record<string, RegistryEntry>;
}

export const registryFile = (): string => path.join(configDir(), "registry.json");

export const readRegistry = (): Registry =>
  readJson<Registry>(registryFile()) ?? { version: 1, packs: {} };

/** Digest of what a pack, with its local files merged in, would have `verify` run. */
export const commandsDigest = (config: WorkspaceConfig): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(config.repos)
          .map(([id, repo]) => [id, repo.path, repo.subdir ?? "", repo.verify ?? {}])
          .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
      ),
    )
    .digest("hex");

/** The pack whose own repository `dir` is another clone of. */
const clonedFrom = async (
  entries: [string, RegistryEntry][],
  dir: string,
  prefix: string,
): Promise<[string, RegistryEntry] | undefined> => {
  const remote = await originOf(dir);
  return remote === null ? undefined : entries.find(([, entry]) => entry.packRemote === remote && entry.prefix === prefix);
};

export const entryFor = async (
  registry: Registry,
  root: string,
): Promise<{ id: string; entry: RegistryEntry } | null> => {
  const entries = Object.entries(registry.packs);
  const exact = entries.find(([, entry]) => entry.root === root);
  if (exact) return { id: exact[0], entry: exact[1] };
  const checkout = await checkoutAt(root);
  if (!checkout) return null;
  const prefix = path.relative(checkout.toplevel, root);
  const same = entries.find(
    ([, entry]) => entry.commonDir === checkout.commonDir && entry.prefix === prefix,
  ) ?? (await clonedFrom(entries, checkout.toplevel, prefix));
  return same ? { id: same[0], entry: same[1] } : null;
};

/** The remote a pack names for a repo, if it does. */
export const remoteOf = (pack: Pick<Pack, "config">, repo: Pick<Repo, "id" | "config">): string | null => {
  const org = pack.config.github?.client_org;
  return normalizeRemote(repo.config.remote ?? (org ? `${org}/${repo.id}` : ""));
};

/** Changes the registry while holding its write lock: two agents may register at the same moment. */
const updateRegistry = (change: (registry: Registry) => void): void => {
  const db = openDatabase(path.join(configDir(), "registry.lock"), "");
  try {
    transaction(db, "write", () => {
      const registry = readRegistry();
      change(registry);
      writeJson(registryFile(), registry);
    });
  } finally {
    db.close();
  }
};

export const registerPack = async (pack: Pack, listing: string[]): Promise<RegistryEntry> => {
  const checkout = await checkoutAt(pack.root);
  const prefix = checkout ? path.relative(checkout.toplevel, pack.root) : "";
  const packRemote = checkout ? await originOf(checkout.toplevel) : null;
  const remotes = await Promise.all(
    pack.repos.map(async (repo) => [repo.id, remoteOf(pack, repo) ?? (repo.exists ? await originOf(repo.path) : null)] as const),
  );
  const entry: RegistryEntry = {
    root: pack.root,
    mode: pack.mode,
    commonDir: checkout?.commonDir ?? null,
    prefix,
    repos: Object.fromEntries(
      pack.repos.flatMap((repo) => (repo.commonDir ? [[repo.id, repo.commonDir]] : [])),
    ),
    remotes: Object.fromEntries(remotes.flatMap(([id, remote]) => (remote ? [[id, remote]] : []))),
    packRemote,
    clones: [],
    commands: pack.commands,
    listing,
    registeredAt: new Date().toISOString(),
  };
  updateRegistry((registry) => {
    const taken = registry.packs[pack.id];
    const sameRepo =
      taken !== undefined &&
      taken.prefix === prefix &&
      ((packRemote !== null && taken.packRemote === packRemote) || (checkout !== null && taken.commonDir === checkout.commonDir));
    if (taken && !sameRepo && taken.root !== pack.root && readJson(path.join(taken.root, "workspace.json"))) {
      throw new Refusal(
        `a pack named ${pack.id} is already registered at ${tilde(taken.root)}`,
        `give this one another "id" in its workspace.json, or run kk unregister ${pack.id}`,
      );
    }
    const own = [entry.commonDir, ...pack.repos.map((repo) => repo.commonDir)].filter((dir) => dir !== null);
    // An approval was of the commands as they were. Once those change, every clone needs a new one.
    const before = Object.values(registry.packs).find((other) => other === taken || other.root === pack.root);
    entry.clones = [...new Set([...(before?.commands === entry.commands ? (before.clones ?? []) : []), ...own])];
    for (const repo of pack.repos) {
      // The clone the pack points at stays the one it is found by.
      const known = taken?.repos[repo.id];
      if (repo.otherClone && known) entry.repos[repo.id] = known;
    }
    for (const [id, other] of Object.entries(registry.packs)) {
      if (other.root === pack.root && id !== pack.id) delete registry.packs[id];
    }
    registry.packs[pack.id] = entry;
  });
  return entry;
};

export const unregisterPack = (id: string): void =>
  updateRegistry((registry) => {
    if (!registry.packs[id]) {
      throw new Refusal(`no pack named ${id} is registered`, "kk list shows the registered packs");
    }
    delete registry.packs[id];
  });

/** The one registered pack that `dir` belongs to: by repository, or as the folder around the pack. */
export const packRootFor = async (registry: Registry, dir: string): Promise<string | null> => {
  const entries = Object.entries(registry.packs);
  const pick = (found: typeof entries, why: string): string | null => {
    if (found.length > 1) {
      throw new Refusal(
        `${tilde(dir)} ${why} ${found.length} packs: ${found.map(([id]) => id).join(", ")}`,
        "name one with --pack <id>",
      );
    }
    return found[0]?.[1].root ?? null;
  };
  const checkout = await checkoutAt(dir);
  if (checkout) {
    const byFolder = entries.filter(([, entry]) => Object.values(entry.repos).includes(checkout.commonDir));
    if (byFolder.length > 0) return pick(byFolder, "is in");
    // A clone that was moved, or a second one.
    const remote = await originOf(checkout.toplevel);
    return remote === null ? null : pick(entries.filter(([, entry]) => Object.values(entry.remotes ?? {}).includes(remote)), "is a clone from");
  }
  // The home folder contains everything, which says nothing about what is being worked on.
  if (isInside(realpath(os.homedir()), dir)) return null;
  return pick(
    entries.filter(([, entry]) => isInside(entry.root, dir)),
    "contains",
  );
};
