import * as path from "node:path";
import { findPackRoot, loadPack } from "./pack.ts";
import { readRegistry, registerPack, unregisterPack } from "./registry.ts";
import type { Result } from "./types.ts";
import { plural, tilde } from "./util.ts";

export const register = async (target: string, cwd = process.cwd()): Promise<Result> => {
  const pack = await loadPack(await findPackRoot({ pack: path.resolve(cwd, target), cwd }), cwd);
  const entry = await registerPack(pack);
  const missing = pack.repos.filter((repo) => !repo.exists);
  const lines = [
    `registered ${pack.id} (${pack.mode}) at ${tilde(pack.root)}`,
    `${plural(Object.keys(entry.repos).length, "repo")} found: work in any of them, or a worktree of one, now finds this pack`,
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
