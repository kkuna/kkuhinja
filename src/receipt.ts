import { checkAllParity } from "./contracts.ts";
import { git } from "./git.ts";
import { checkPollution } from "./pollution.ts";
import { baseOf, contentsOf, receiptsFor, recentReceipts, type Receipt } from "./receipts.ts";
import type { Pack, Repo, Result } from "./types.ts";
import { Refusal, tilde } from "./util.ts";
import { asksAtAll, checksDigest, reposToCheck } from "./verify.ts";

export interface ReceiptOptions {
  target?: string | undefined;
  repos?: string[] | undefined;
  /** Look at this commit instead of the files on disk. */
  commit?: string | undefined;
  /** Accept a run that left out builds and full suites. */
  fast?: boolean | undefined;
  history?: boolean | undefined;
}

interface Answer {
  repo: string;
  path: string;
  /** Whether the contents differ from where the work left the default branch. */
  changed: boolean;
  verified: boolean;
  reason: string;
  tree: string;
  receipt: Receipt | null;
}

export const about = (receipt: Receipt): string =>
  `receipt ${receipt.id} of ${receipt.createdAt.slice(0, 16).replace("T", " ")} UTC${receipt.fast ? ", --fast" : ""}`;

const look = async (pack: Pack, repo: Repo, options: ReceiptOptions): Promise<Answer> => {
  let commit: string | undefined;
  if (options.commit !== undefined) {
    const found = await git(repo.path, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${options.commit}^{commit}`]);
    if (!found.ok) throw new Refusal(`${repo.id} has no commit ${options.commit}`, "fetch it, or leave out --commit to look at the files on disk");
    commit = found.out;
  }
  const [tree, left] = await Promise.all([contentsOf(pack, repo, commit), baseOf(repo.path, commit)]);
  const base = asksAtAll(repo) ? left : null;
  // Without a default branch the last commit is all there is to compare with; without any, all is new.
  const changed = tree !== (await contentsOf(pack, repo, left ?? "HEAD").catch(() => null));
  const answer = (verified: boolean, reason: string, receipt: Receipt | null): Answer => ({ repo: repo.id, path: repo.path, changed, verified, reason, tree, receipt });

  const same = receiptsFor(pack, repo.id, tree);
  if (same.length === 0) {
    const last = recentReceipts(pack, repo.id)[0];
    if (!last) return answer(false, "never verified on this machine", null);
    const moved = last.checks.find((check) => check.name === "tree unchanged");
    return answer(false, `its files are not the ones of ${about(last)}${moved ? `: ${moved.detail}` : ""}`, last);
  }
  const commands = checksDigest(repo);
  const asked = same.filter((receipt) => receipt.commands === commands);
  if (asked.length === 0) return answer(false, `its checks were configured differently at ${about(same[0]!)}`, same[0]!);
  const exact = asked.filter((receipt) => receipt.base === base);
  if (exact.length === 0) return answer(false, `it was compared with another base at ${about(asked[0]!)}, so other files counted as changed`, asked[0]!);
  // The newest run decides. A quick one says nothing about the full suite, unless it failed.
  const newest = exact.find((receipt) => options.fast || !receipt.fast || receipt.state === "fail");
  if (!newest) return answer(false, `only checked with --fast, ${about(exact[0]!)}`, exact[0]!);
  if (newest.state === "pass") return answer(true, about(newest), newest);
  const failed = newest.checks.filter((check) => check.state === "fail").map((check) => check.name);
  if (newest.state === "moved") return answer(false, `its files changed while the checks ran, ${about(newest)}`, newest);
  return answer(false, newest.state === "nothing" ? `no check passed, ${about(newest)}` : `it failed${failed.length > 0 ? ` ${failed.join(", ")}` : ""}, ${about(newest)}`, newest);
};

/** Whether the code as it is now is what `verify` passed. Runs no checks. */
export const receipt = async (pack: Pack, options: ReceiptOptions = {}): Promise<Result> => {
  const { repos } = await reposToCheck(pack, options.target, options.repos);
  if (options.commit !== undefined && repos.length !== 1) throw new Refusal("a commit belongs to one repo", "name that repo, without --repo for others");
  if (options.history) {
    const rows = repos.flatMap((repo) => recentReceipts(pack, repo.id).slice(0, 20));
    const line = (r: Receipt): string => `${r.state.toUpperCase().padEnd(7)} ${r.repo} @ ${r.head.slice(0, 12)}${r.task ? ` for ${r.task}` : ""}, ${about(r)}, ${r.seconds}s in ${tilde(r.path)}`;
    return { code: 0, text: rows.map(line).join("\n") || "no receipts yet", data: rows };
  }
  const answers = await Promise.all(
    repos.map((repo): Promise<Answer> | Answer => (repo.exists ? look(pack, repo, options) : { repo: repo.id, path: repo.path, changed: false, verified: false, reason: "the repo is not on this machine", tree: "", receipt: null })),
  );
  // These depend on other repos too, so the receipt cannot vouch for them now.
  const [parity, pollution] = options.commit === undefined ? await Promise.all([checkAllParity(pack), checkPollution(pack)]) : [[], []];
  const now = [
    ...parity.filter((copy) => copy.state === "different" || copy.state === "missing").map((copy) => `${copy.name}: ${copy.copy} ${copy.detail}`),
    ...pollution.map((entry) => `agent file in ${entry.repo}: ${entry.path} (${entry.reason})`),
  ];
  const verified = now.length === 0 && answers.every((answer) => answer.verified);
  const lines = [
    ...answers.flatMap((answer) => [
      `${answer.verified ? "VERIFIED" : "NOT VERIFIED"} ${answer.repo}: ${answer.reason}`,
      ...(answer.verified ? answer.receipt!.checks.filter((check) => check.state === "warn").map((check) => `  WARN ${check.name}: ${check.detail}`) : []),
    ]),
    ...now.map((problem) => `FAIL ${problem}`),
    ...(verified ? [] : [options.commit === undefined ? "Run kk verify on the code as it is now" : "Run kk verify in a checkout of that commit"]),
  ];
  return { code: verified ? 0 : 1, text: lines.join("\n"), data: { verified, repos: answers, problems: now } };
};
