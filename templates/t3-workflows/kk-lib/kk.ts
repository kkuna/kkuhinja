// Runs kk as its own process, so a long check never holds up the T3 server.
import { execFile } from "node:child_process";
import * as path from "node:path";

// Filled in by `kk install-workflows`: the server may not have either on its PATH.
const NODE = "{{node}}";
const KK = "{{kk}}";

/** kk's JSON. Exit code 1 is an answer (a check failed); 2 is a refusal, which fails the step. */
const run = (cwd: string, args: readonly string[]): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: `${path.dirname(NODE)}${path.delimiter}${process.env.PATH ?? ""}` };
    execFile(
      NODE,
      ["--disable-warning=ExperimentalWarning", KK, ...args, "--json"],
      { cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: 2 * 60 * 60 * 1000 },
      (error, stdout, stderr) => {
        try {
          if (error && error.code !== 1) throw new Error(stderr.trim() || error.message);
          resolve(JSON.parse(stdout));
        } catch (cause) {
          reject(new Error(`kk ${args[0]}: ${stderr.trim() || (cause as Error).message}`));
        }
      },
    ).stdin?.end();
  });

export const kk = <A>(cwd: string, args: readonly string[], pick: (data: any) => A) =>
  Effect.tryPromise({
    try: async () => pick(await run(cwd, args)),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const packArgs = (pack: string | undefined): string[] => (pack ? ["--pack", pack] : []);
