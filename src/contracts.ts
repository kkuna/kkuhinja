import * as fs from "node:fs";
import * as path from "node:path";
import { defaultRef, git } from "./git.ts";
import { parseFileRef } from "./pack.ts";
import type { ContractManifest, Pack, ParityRule, Repo, Result, WatchedFile } from "./types.ts";
import { globMatch, oneLine, plural, readJson, Refusal, truncate, writeJson } from "./util.ts";

export const manifestFile = (pack: Pack): string => path.join(pack.root, "contracts", "manifest.json");

export const readManifest = (pack: Pack): ContractManifest => {
  const manifest = readJson<ContractManifest>(manifestFile(pack));
  if (manifest && !Array.isArray(manifest.watched_files)) {
    throw new Refusal("contracts/manifest.json has no watched_files list", "add one, empty if need be");
  }
  return manifest ?? { watched_files: [] };
};

export type PinState = "ok" | "drifted" | "missing" | "unavailable";
export interface PinStatus {
  pin: WatchedFile;
  state: PinState;
  detail: string;
  blob: string | null;
  commit: string | null;
}

const refName = async (repo: Repo, ref: string): Promise<string> =>
  ref === "default" ? ((await defaultRef(repo.path)) ?? "HEAD") : ref;

/** The blob a pin's ref points at now, and the commit it was read from. */
const currentBlob = async (
  repo: Repo,
  ref: string,
  file: string,
): Promise<{ blob: string | null; commit: string | null }> => {
  const name = ref === "WORKTREE" ? "HEAD" : await refName(repo, ref);
  if (name.startsWith("-")) throw new Refusal(`${name} is not a git ref`, "use HEAD, default or a branch");
  const [blob, commit] = await Promise.all([
    ref === "WORKTREE"
      ? git(repo.path, ["hash-object", "--", file])
      : git(repo.path, ["rev-parse", "--verify", "--quiet", `${name}:${file}`]),
    git(repo.path, ["rev-parse", "--short=12", "--verify", "--quiet", `${name}^{commit}`]),
  ]);
  return { blob: blob.ok ? blob.out : null, commit: commit.ok ? commit.out : null };
};

const checkPin = async (pack: Pack, pin: WatchedFile): Promise<PinStatus> => {
  const repo = pack.repos.find((candidate) => candidate.id === pin.repo);
  if (!repo?.exists) {
    const detail = repo ? "repo is not on this machine" : "repo is not in the pack";
    return { pin, state: "unavailable", detail, blob: null, commit: null };
  }
  const { blob, commit } = await currentBlob(repo, pin.ref, pin.file);
  if (!commit && pin.ref !== "WORKTREE") return { pin, state: "missing", detail: `ref ${pin.ref} not found`, blob, commit };
  if (!blob) return { pin, state: "missing", detail: `gone from ${pin.ref}`, blob, commit };
  if (blob === pin.pinned_blob) return { pin, state: "ok", detail: "", blob, commit };
  const log = commit && /^[0-9a-f]{4,64}$/i.test(pin.pinned_commit ?? "")
    ? await git(repo.path, ["log", "--format=%h %s", "-3", "--end-of-options", `${pin.pinned_commit}..${commit}`, "--", pin.file])
    : null;
  const why = log?.ok && log.out ? log.out.split("\n").map((line) => truncate(oneLine(line), 90)).join("; ") : "";
  return { pin, state: "drifted", detail: `${pin.pinned_commit ?? "?"} -> ${pin.ref === "WORKTREE" ? "the file on disk" : commit}${why ? `: ${why}` : ""}`, blob, commit };
};

export const checkPins = (pack: Pack): Promise<PinStatus[]> =>
  Promise.all(readManifest(pack).watched_files.map((pin) => checkPin(pack, pin)));

export interface ParityStatus {
  name: string;
  copy: string;
  state: "ok" | "different" | "missing" | "unavailable";
  detail: string;
}

const checkParity = async (pack: Pack, rule: ParityRule): Promise<ParityStatus[]> => {
  const find = (id: string): Repo | undefined =>
    pack.repos.find((repo) => repo.id === id && repo.exists);
  const status = (copy: string, state: ParityStatus["state"], detail = ""): ParityStatus => ({ name: rule.name, copy, state, detail });
  const sourceName = `${rule.source.repo}:${rule.source.file}`;
  const home = find(rule.source.repo);
  if (!home) return [status(sourceName, "unavailable", "the source repo is not on this machine")];
  let source: Buffer;
  try {
    source = fs.readFileSync(path.join(home.path, rule.source.file));
  } catch {
    return [status(sourceName, "missing", "the source file is gone")];
  }
  const results = await Promise.all(
    rule.copies.map(async (copy): Promise<ParityStatus[]> => {
      const name = `${copy.repo}:${copy.file}`;
      const repo = find(copy.repo);
      if (!repo) return [status(name, "unavailable", "the repo is not on this machine")];
      const isGlob = /[*?]/.test(copy.file);
      let files = [copy.file];
      if (isGlob) {
        const listed = await git(repo.path, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
        files = listed.out
          .split("\0")
          .filter((file) => file && globMatch(copy.file, file) && !(repo.id === home.id && file === rule.source.file));
      }
      return files.flatMap((file) => {
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(path.join(repo.path, file));
        } catch {
          return copy.optional || isGlob ? [] : [status(`${repo.id}:${file}`, "missing", "the copy is gone")];
        }
        return [
          bytes.equals(source)
            ? status(`${repo.id}:${file}`, "ok")
            : status(`${repo.id}:${file}`, "different", `differs from ${sourceName}`),
        ];
      });
    }),
  );
  return results.flat();
};

export const checkAllParity = async (pack: Pack): Promise<ParityStatus[]> => {
  const rules = [...(readManifest(pack).parity ?? []), ...(pack.config.parity ?? [])];
  return (await Promise.all(rules.map((rule) => checkParity(pack, rule)))).flat();
};

export const describePin = ({ pin, state, detail }: PinStatus): string =>
  `${state.padEnd(11)} ${pin.group ? `[${pin.group}] ` : ""}${pin.repo}:${pin.file}${detail ? ` (${detail})` : ""}${state === "drifted" && pin.contract_doc ? ` see ${pin.contract_doc}` : ""}`;

export const contractStatus = async (pack: Pack): Promise<Result> => {
  const [pins, parity] = await Promise.all([checkPins(pack), checkAllParity(pack)]);
  const bad = pins.filter((pin) => pin.state === "drifted" || pin.state === "missing");
  const unequal = parity.filter((copy) => copy.state === "different" || copy.state === "missing");
  const lines = [
    ...pins.map(describePin),
    ...parity.map((copy) => `${copy.state.padEnd(11)} ${copy.name}: ${copy.copy}${copy.detail ? ` (${copy.detail})` : ""}`),
    `${plural(pins.length, "pin")}, ${bad.length} drifted; ${plural(parity.length, "copy").replace("copys", "copies")}, ${unequal.length} out of step`,
  ];
  return { code: bad.length + unequal.length > 0 ? 1 : 0, text: lines.join("\n"), data: { pins, parity } };
};

export const pinContract = async (
  pack: Pack,
  target: string,
  options: { ref?: string | undefined; group?: string | undefined; doc?: string | undefined } = {},
): Promise<Result> => {
  const { repo, file } = parseFileRef(pack, target);
  if (!repo.exists) throw new Refusal(`${repo.id} is not on this machine`, "clone it, then kk setup");
  const ref = options.ref ?? ((await defaultRef(repo.path)) ? "default" : "HEAD");
  const { blob, commit } = await currentBlob(repo, ref, file);
  if (!blob) {
    throw new Refusal(`${file} is not in ${ref} of ${repo.id}`, "pass --ref HEAD or --ref WORKTREE for a file not merged yet");
  }
  const manifest = readManifest(pack);
  const pin: WatchedFile = {
    repo: repo.id,
    ref,
    file,
    ...(options.group ? { group: options.group } : {}),
    ...(options.doc ? { contract_doc: options.doc } : {}),
    ...(commit ? { pinned_commit: commit } : {}),
    pinned_blob: blob,
  };
  const at = manifest.watched_files.findIndex((old) => old.repo === repo.id && old.file === file);
  if (at >= 0) manifest.watched_files[at] = { ...manifest.watched_files[at], ...pin };
  else manifest.watched_files.push(pin);
  writeJson(manifestFile(pack), manifest);
  return { code: 0, text: `pinned ${repo.id}:${file} at ${ref} ${commit ?? ""}`.trimEnd(), data: pin };
};

/** Moves pins to what their refs hold now. Named files only, unless `all`. */
export const syncContracts = async (pack: Pack, targets: string[], all: boolean): Promise<Result> => {
  if (targets.length === 0 && !all) {
    throw new Refusal(
      "sync accepts the current contents as the contract, so it needs to know which",
      "read the change first, then kk contract sync <repo>:<path>, or --all",
    );
  }
  const manifest = readManifest(pack);
  const wanted = targets.map((target) => {
    const { repo, file } = parseFileRef(pack, target);
    const pin = manifest.watched_files.find((old) => old.repo === repo.id && old.file === file);
    if (!pin) throw new Refusal(`${repo.id}:${file} is not pinned`, `kk contract pin ${repo.id}:${file}`);
    return pin;
  });
  const statuses = await Promise.all((all ? manifest.watched_files : wanted).map((pin) => checkPin(pack, pin)));
  const moved = statuses.filter((status) => status.state === "drifted");
  for (const { pin, blob, commit } of moved) {
    pin.pinned_blob = blob!;
    if (commit) pin.pinned_commit = commit;
  }
  const stuck = statuses.filter((status) => status.state === "missing" || status.state === "unavailable");
  if (moved.length > 0) {
    if ("last_synced" in manifest) manifest.last_synced = new Date().toISOString().slice(0, 10);
    writeJson(manifestFile(pack), manifest);
  }
  const lines = [
    ...moved.map(({ pin, detail }) => `synced ${pin.repo}:${pin.file} (${detail})`),
    ...stuck.map(describePin),
    `${plural(moved.length, "pin")} moved, ${statuses.length - moved.length - stuck.length} already current`,
  ];
  return { code: stuck.length > 0 ? 1 : 0, text: lines.join("\n"), data: { moved: moved.map((s) => s.pin), stuck } };
};
