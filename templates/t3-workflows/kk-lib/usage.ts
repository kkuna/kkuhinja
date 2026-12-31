// Whether the subscriptions a run needs have anything left, from T3's own reading of them.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";

/** Below this, an agent would likely stop halfway. */
const LEAST_PERCENT = 3;

/** What the t3 command answers, null when it cannot be read. */
export const t3 = (args: readonly string[]): Promise<any> =>
  new Promise((resolve) => {
    // The server may not have t3 on its PATH.
    const PATH = [process.env.PATH, path.join(homedir(), ".local", "bin"), path.join(homedir(), ".t3", "bin")].filter(Boolean).join(path.delimiter);
    execFile("t3", args, { env: { ...process.env, PATH }, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (_error, stdout) => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    }).stdin?.end();
  });

/** What is used up, and why. What cannot be read is not held against anyone: the run would show it. */
export const usedUp = async (instances: readonly string[]): Promise<{ instance: string; why: string }[]> => {
  if (instances.length === 0) return [];
  const accounts: any[] = (await t3(["usage", "limits"]))?.accounts ?? [];
  return [...new Set(instances)].flatMap((instance) => {
    const empty = accounts
      .filter((account) => String(account.id).split(":").at(-1) === instance)
      .map((account) =>
        (account.limits?.windows ?? []).filter(
          // Other windows are about single models. One that has reset since was read too long ago to count.
          (window: any) => ["Session", "Weekly"].includes(window.label) && window.remainingPercent < LEAST_PERCENT && Date.parse(window.resetsAt) > Date.now(),
        ),
      );
    // With several accounts under one name, one that has something left will do.
    if (empty.length === 0 || empty.some((windows) => windows.length === 0)) return [];
    return [{ instance, why: empty[0].map((window: any) => `${instance} has ${window.remainingPercent}% of its ${String(window.label).toLowerCase()} limit left until ${window.resetsAt}`).join(", ") }];
  });
};
