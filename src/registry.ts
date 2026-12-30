import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { checkoutAt } from "./git.ts";
import type { Pack, PackMode, WorkspaceConfig } from "./types.ts";
import { configDir, isInside, readJson, realpath, Refusal, tilde, writeJson } from "./util.ts";

export interface RegistryEntry {
  root: string;
  mode: PackMode;
  /** The pack's own repository and where the pack sits in it, so its worktrees are recognised. */
  commonDir: string | null;
  prefix: string;
  /** Physical git common dir of every repo found when the pack was registered, by repo id. */
  repos: Record<string, string>;
  /** Digest of the commands the pack had when it was registered. `verify` runs no others. */
  commands: string;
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
  );
  return same ? { id: same[0], entry: same[1] } : null;
};

export const registerPack = async (pack: Pack): Promise<RegistryEntry> => {
  const registry = readRegistry();
  const taken = registry.packs[pack.id];
  if (taken && taken.root !== pack.root && readJson(path.join(taken.root, "workspace.json"))) {
    throw new Refusal(
      `a pack named ${pack.id} is already registered at ${tilde(taken.root)}`,
      `give this one another "id" in its workspace.json, or run kk unregister ${pack.id}`,
    );
  }
  for (const [id, entry] of Object.entries(registry.packs)) {
    if (entry.root === pack.root && id !== pack.id) delete registry.packs[id];
  }
  const checkout = await checkoutAt(pack.root);
  const entry: RegistryEntry = {
    root: pack.root,
    mode: pack.mode,
    commonDir: checkout?.commonDir ?? null,
    prefix: checkout ? path.relative(checkout.toplevel, pack.root) : "",
    repos: Object.fromEntries(
      pack.repos.flatMap((repo) => (repo.commonDir ? [[repo.id, repo.commonDir]] : [])),
    ),
    commands: pack.commands,
    registeredAt: new Date().toISOString(),
  };
  registry.packs[pack.id] = entry;
  writeJson(registryFile(), registry);
  return entry;
};

export const unregisterPack = (id: string): void => {
  const registry = readRegistry();
  if (!registry.packs[id]) {
    throw new Refusal(`no pack named ${id} is registered`, "kk list shows the registered packs");
  }
  delete registry.packs[id];
  writeJson(registryFile(), registry);
};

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
    return pick(
      entries.filter(([, entry]) => Object.values(entry.repos).includes(checkout.commonDir)),
      "is in",
    );
  }
  // The home folder contains everything, which says nothing about what is being worked on.
  if (isInside(realpath(os.homedir()), dir)) return null;
  return pick(
    entries.filter(([, entry]) => isInside(entry.root, dir)),
    "contains",
  );
};
