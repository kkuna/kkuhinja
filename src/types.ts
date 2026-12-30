// Pack file shapes. Everything a v1 pack (schema_version 1, string-only verify commands) writes is
// still valid here; the newer fields are all optional.

export type PackMode = "sidecar" | "in-repo";

/** One verification command. A plain string is the short form, see `normalizeCheck`. */
export interface CheckConfig {
  run: string;
  /** Changed files matching one of these globs are what `{files}` expands to. */
  files?: string[];
  /** Run only when a changed file matches one of these globs. */
  when?: string[];
  /** Run only with `--fast`, or only without it. Both when absent. */
  mode?: "fast" | "full";
  /** Report a failure without failing the verification. */
  warn_only?: boolean;
  /** `changed-files`: a failure counts only when the output names a changed file. */
  fail_on?: "any" | "changed-files";
  /** The command's stdout must equal this file. */
  expect_stdout_file?: string;
  timeout_s?: number;
}

export interface IdentityRule {
  /** Glob over `host/org/repo`, lower case. */
  remote: string;
  /** Glob the effective git `user.email` must match. */
  email?: string;
  /** Glob an account logged in to `gh` must match. */
  gh?: string;
}

export interface RepoConfig {
  path: string;
  /** `host/org/repo`, any git URL, or `org/repo` on GitHub. Lets `kk setup` find clones. */
  remote?: string;
  mode?: string;
  stack?: string;
  /** Folder inside the repo that commands run in. */
  subdir?: string;
  memory?: string;
  contracts?: string[];
  rule_tags?: string[];
  notes?: string;
  verify?: { env?: Record<string, string> } & Record<string, unknown>;
}

export interface PollutionPolicy {
  forbidden_untracked_or_new_names?: string[];
  forbidden_untracked_globs?: string[];
  /** `repo:glob` entries that are accepted. */
  allow?: string[];
}

export interface FileRef {
  repo: string;
  file: string;
}

export interface ParityRule {
  name: string;
  source: FileRef;
  /** `file` may be a glob. A glob or an `optional` copy that matches nothing passes. */
  copies: (FileRef & { optional?: boolean })[];
}

export interface WorkspaceConfig {
  schema_version?: number;
  id?: string;
  name?: string;
  factory_name?: string;
  client_clean?: boolean;
  pollution_policy?: PollutionPolicy;
  repos: Record<string, RepoConfig>;
  parity?: ParityRule[];
  identity?: IdentityRule[];
  github?: { client_org?: string };
  jira?: { site?: string; project_key?: string };
  doctor?: { scan?: string[]; forbidden?: string[] };
}

export interface WatchedFile extends FileRef {
  /** A git ref, `default` (the remote's default branch) or `WORKTREE` (the file on disk). */
  ref: string;
  group?: string;
  contract_doc?: string;
  pinned_commit?: string;
  pinned_blob: string;
}

export interface ContractManifest {
  watched_files: WatchedFile[];
  parity?: ParityRule[];
}

export interface Repo {
  id: string;
  /** The checkout to work in: the caller's own worktree when it is one of this repo's. */
  path: string;
  /** What the pack says, before worktree resolution. */
  configuredPath: string;
  exists: boolean;
  commonDir: string | null;
  /** Known by its remote alone: the caller's own clone, not the one the pack points at. */
  otherClone: boolean;
  /** `kk register` has seen this very clone. */
  approved: boolean;
  config: RepoConfig;
}

export interface Pack {
  id: string;
  root: string;
  mode: PackMode;
  schemaVersion: number;
  clientClean: boolean;
  registered: boolean;
  /** Digest of the commands `verify` would run. */
  commands: string;
  /** Registered, and its commands are still the ones that were there at the time. */
  trusted: boolean;
  /** The commands as listed when they were approved. */
  approved: string[];
  config: WorkspaceConfig;
  repos: Repo[];
  /** The repo the caller is standing in, if it is one of the pack's. */
  currentRepo: string | null;
}

/** What every command returns: the CLI and the MCP server only decide how to print it. */
export interface Result {
  code: 0 | 1 | 2;
  text: string;
  data: unknown;
}
