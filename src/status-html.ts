import * as path from "node:path";
import { checkAllParity, checkPins, type ParityStatus, type PinStatus } from "./contracts.ts";
import { diagnose, type Finding } from "./doctor.ts";
import { repoStatus, type RepoStatus } from "./git.ts";
import { activeLocks, describeLock, type Lock } from "./locks.ts";
import { recentDecisions, staleDecisions, type Decision } from "./memory.ts";
import { checkPollution, type Violation } from "./pollution.ts";
import { about } from "./receipt.ts";
import { recentReceipts, type Receipt } from "./receipts.ts";
import type { Pack, Result } from "./types.ts";
import { expandHome, plural, tilde, truncate, writeFileAtomic } from "./util.ts";

export interface Status {
  pack: string;
  mode: Pack["mode"];
  root: string;
  at: string;
  repos: { id: string; path: string; status: RepoStatus | null; receipt: Receipt | null }[];
  pins: PinStatus[];
  parity: ParityStatus[];
  pollution: Violation[];
  locks: Lock[];
  findings: Finding[];
  decisions: Decision[];
  /** Decisions citing a file that has changed since. */
  stale: Decision[];
}

export const gather = async (pack: Pack): Promise<Status> => {
  const [repos, pins, parity, pollution, findings] = await Promise.all([
    Promise.all(
      pack.repos.map(async (repo) => ({
        id: repo.id,
        path: repo.path,
        status: repo.exists ? await repoStatus(repo.path, repo.commonDir!, false) : null,
        receipt: recentReceipts(pack, repo.id)[0] ?? null,
      })),
    ),
    checkPins(pack),
    checkAllParity(pack),
    checkPollution(pack),
    diagnose(pack),
  ]);
  return {
    pack: pack.id,
    mode: pack.mode,
    root: pack.root,
    at: new Date().toISOString(),
    repos,
    pins,
    parity,
    pollution,
    locks: activeLocks(pack),
    findings,
    decisions: recentDecisions(pack, 8),
    stale: staleDecisions(pack),
  };
};

/** What someone should act on, worst first. */
const problems = (status: Status): { level: "fail" | "warn"; text: string }[] => [
  ...status.pollution.map((entry) => ({ level: "fail" as const, text: `Agent file in ${entry.repo}: ${entry.path} (${entry.reason})` })),
  ...status.parity
    .filter((copy) => copy.state === "different" || copy.state === "missing")
    .map((copy) => ({ level: "fail" as const, text: `${copy.copy} ${copy.detail}` })),
  ...status.findings.filter((finding) => finding.level === "fail").map((finding) => ({ level: "fail" as const, text: finding.text })),
  ...status.pins
    .filter((pin) => pin.state === "drifted" || pin.state === "missing")
    .map((pin) => ({ level: "warn" as const, text: `Contract ${pin.state}: ${pin.pin.repo}:${pin.pin.file} ${pin.detail}` })),
  ...status.stale.map((decision) => ({ level: "warn" as const, text: `Decision #${decision.id} cites a file that changed: ${decision.title}` })),
  ...status.findings.filter((finding) => finding.level === "warn").map((finding) => ({ level: "warn" as const, text: finding.text })),
];

/** About the last run only. Whether it holds for the files as they are now is for `kk receipt` to say. */
const lastRun = (repo: string, receipt: Receipt | null): string =>
  receipt ? `last verify ended ${receipt.state}, ${about(receipt)}; for the code as it is now: kk receipt ${repo}` : "never verified on this machine";

export const renderStatusText = (status: Status): string => {
  const width = Math.max(0, ...status.repos.map((repo) => repo.id.length));
  const found = problems(status);
  return [
    `pack ${status.pack} (${status.mode}) at ${tilde(status.root)}`,
    ...status.repos.map(({ id, status: repo, receipt }) => {
      const now = repo ? `${repo.branch}  -${repo.behind}/+${repo.ahead}  ${repo.dirty > 0 ? `${repo.dirty} uncommitted` : "clean"}` : "not on this machine";
      return `${id.padEnd(width)}  ${now}  ${lastRun(id, receipt)}`;
    }),
    `${plural(status.pins.length, "contract pin")}, ${plural(status.locks.length, "lock")}, ${plural(status.decisions.length, "recent decision")}`,
    ...status.locks.map((lock) => `lock ${describeLock(lock)}`),
    ...(found.length > 0 ? found.map((entry) => `${entry.level} ${entry.text}`) : ["nothing needs attention"]),
  ].join("\n");
};

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `
:root { color-scheme: light dark; --line: var(--border, light-dark(#ddd8cf, #3a3733)); --dim: var(--muted-foreground, light-dark(#6b655c, #a39c91));
  --bad: var(--destructive, light-dark(#b3261e, #f2857c)); --odd: var(--warning, light-dark(#8a5a00, #e6b450)); }
body { margin: 0; font: 14px/1.5 var(--font-sans, system-ui, sans-serif); color: var(--foreground, CanvasText); overflow-wrap: anywhere; }
header { display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: baseline; }
h1 { font-size: 18px; margin: 0; } h2 { font-size: 14px; margin: 28px 0 6px; } p { margin: 0; }
ul { list-style: none; margin: 0; padding: 0; } li { padding: 7px 0; border-top: 1px solid var(--line); }
.dim { color: var(--dim); } .fail { color: var(--bad); } .warn { color: var(--odd); }
.level { display: inline-block; min-width: 40px; font-weight: 600; }
.scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th { text-align: left; font-weight: 500; color: var(--dim); } th, td { padding: 6px 16px 6px 0; border-bottom: 1px solid var(--line); white-space: nowrap; }
.num { text-align: right; } code { font: 12.5px var(--font-mono, ui-monospace, monospace); }`;

export const renderStatusHtml = (status: Status): string => {
  const found = problems(status);
  const list = (items: string[], empty: string): string =>
    items.length > 0 ? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : `<p class="dim">${empty}</p>`;
  const rows = status.repos.map(({ id, status: repo, receipt }) => {
    const last = `<td>${escape(lastRun(id, receipt))}</td>`;
    return repo
      ? `<tr><td>${escape(id)}</td><td><code title="${escape(repo.branch)}">${escape(truncate(repo.branch, 36))}</code></td><td class="num${repo.behind > 0 ? " warn" : " dim"}">${repo.behind}</td><td class="num${repo.ahead > 0 ? "" : " dim"}">${repo.ahead}</td><td class="num${repo.dirty > 0 ? "" : " dim"}">${repo.dirty}</td>${last}</tr>`
      : `<tr><td>${escape(id)}</td><td colspan="4" class="warn">not on this machine</td>${last}</tr>`;
  });
  const settled = status.pins.filter((pin) => pin.state === "ok").length;
  const decisions = status.decisions.map((decision) => {
    const stale = decision.citations.filter((citation) => citation.state === "changed" || citation.state === "unavailable");
    const cites = decision.citations.map((citation) => `${citation.repo}:${citation.path}`).join(", ");
    return `<div>${escape(decision.title)}${stale.length > 0 ? ` <span class="warn">${stale.length} cited ${stale.length === 1 ? "file" : "files"} changed</span>` : ""}</div><div class="dim">${escape(truncate(decision.body, 220))}</div>${cites ? `<code class="dim">${escape(cites)}</code>` : ""}`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(status.pack)} status</title><style>${STYLE}</style></head><body>
<header><h1>${escape(status.pack)}</h1><span class="dim">${status.mode}, ${escape(tilde(status.root))}, ${escape(status.at.slice(0, 16).replace("T", " "))} UTC</span></header>
<h2>Needs attention</h2>
${list(found.map((entry) => `<span class="level ${entry.level}">${entry.level}</span> ${escape(entry.text)}`), "Nothing.")}
<h2>Repos</h2>
<div class="scroll"><table><thead><tr><th>Repo</th><th>Branch</th><th class="num">Behind</th><th class="num">Ahead</th><th class="num">Uncommitted</th><th>Last verify</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>
<h2>Contracts</h2>
<p${status.pins.length > 0 ? "" : ' class="dim"'}>${status.pins.length > 0 ? `${settled} of ${status.pins.length} pinned files match` : "No pinned files."}${status.parity.length > 0 ? `, ${status.parity.filter((copy) => copy.state === "ok").length} of ${status.parity.length} copies equal their source` : ""}</p>
<h2>Locks</h2>
${list(status.locks.map((lock) => escape(describeLock(lock))), "None.")}
<h2>Recent decisions</h2>
${list(decisions, "None recorded.")}
</body></html>
`;
};

export const statusCommand = async (pack: Pack, html?: string): Promise<Result> => {
  const status = await gather(pack);
  if (!html) return { code: 0, text: renderStatusText(status), data: status };

  const file = path.resolve(expandHome(html));
  writeFileAtomic(file, renderStatusHtml(status));
  return { code: 0, text: `wrote ${file}`, data: { file } };
};
