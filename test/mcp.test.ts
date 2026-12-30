import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { before, test } from "node:test";
import { register } from "../src/init-setup.ts";
import { makeRepo, sandbox, write } from "./helpers.ts";

const box = sandbox();
const api = path.join(box, "api");
before(async () => {
  makeRepo(api, { "a.py": "" });
  write(path.join(box, "pack"), {
    "rules.md": "## BLOCK\n\n- **[global] B-01 Rule:** hold.\n",
    "workspace.json": { id: "shop", repos: { api: { path: "../api", verify: { test: "echo noise; exit 4" } } } },
  });
  await register(path.join(box, "pack"));
});

/** Sends raw lines, closes stdin, and returns every line of stdout as JSON. */
const talk = (lines: (object | string)[]): Promise<any[]> =>
  new Promise((resolve, reject) => {
    const server = spawn(path.join(import.meta.dirname, "../bin/kk"), ["mcp"], { cwd: box, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    server.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    server.on("close", (code) => {
      try {
        assert.equal(code, 0);
        resolve(out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
      } catch (error) {
        reject(error);
      }
    });
    server.stdin.end(lines.map((line) => `${typeof line === "string" ? line : JSON.stringify({ jsonrpc: "2.0", ...line })}\n`).join(""));
  });
const call = (id: number, name: string, args: object = {}) => ({ id, method: "tools/call", params: { name, arguments: { cwd: api, ...args } } });

test("the handshake echoes a known version and offers its own for an unknown one", async () => {
  const [known, unknown, tools] = await talk([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    { id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } },
    { method: "notifications/initialized" },
    { id: 3, method: "tools/list" },
  ]).then((all) => all.sort((a, b) => a.id - b.id));
  assert.equal(known.result.protocolVersion, "2025-03-26");
  assert.equal(unknown.result.protocolVersion, "2025-11-25");
  assert.deepEqual(tools.result.tools.map((tool: any) => tool.name), ["kk_preflight", "kk_recall", "kk_decide", "kk_verify"]);
});

test("tools answer in text only, and calls still running when stdin closes finish", async () => {
  const all = await talk([
    call(1, "kk_preflight"),
    call(2, "kk_decide", { title: "Use cents", body: "Floats drift.", cite: "api:a.py" }),
    call(3, "kk_verify"),
  ]);
  const by = (id: number) => all.find((message) => message.id === id).result;
  assert.match(by(1).content[0].text, /B-01 Rule/);
  assert.match(by(2).content[0].text, /recorded #1 Use cents$/);
  assert.match(by(3).content[0].text, /FAIL test: exit 4/);
  assert.equal(by(3).isError, false, "a failed check is an answer");
  for (const id of [1, 2, 3]) assert.deepEqual(Object.keys(by(id)).sort(), ["content", "isError"]);
  const [recalled] = await talk([call(1, "kk_recall", { query: "cents" })]);
  assert.match(recalled.result.content[0].text, /Use cents/);
});

test("bad input gets an error and the server carries on", async () => {
  const all = await talk([
    "{nope",
    { id: 1, method: "no/such" },
    { id: 2, method: "tools/call", params: { name: "toString" } },
    call(3, "kk_recall", { query: "x", wat: 1 }),
    call(4, "kk_preflight", { cwd: "/" }),
    call(7, "kk_verify", { target: ["api"] }),
    call(8, "kk_decide", { title: "no body" }),
    call(9, "kk_decide", { title: "t", body: "b", cite: [1] }),
    { id: 10, method: "tools/call", params: { name: "kk_verify", arguments: ["api"] } },
    { id: 5, result: {} },
    { id: 6, method: "ping" },
  ]);
  const code = (id: number | null) => all.find((message) => message.id === id)?.error?.code;
  assert.deepEqual([code(null), code(1), code(2), code(10)], [-32700, -32601, -32602, -32602]);
  assert.match(all.find((message) => message.id === 3).result.content[0].text, /takes no wat/);
  assert.match(all.find((message) => message.id === 4).result.content[0].text, /^refused: no pack covers/);
  assert.deepEqual(all.find((message) => message.id === 6).result, {});
  const said = (id: number) => all.find((message) => message.id === id).result.content[0].text;
  assert.match(said(7), /target must be a string/);
  assert.match(said(8), /needs body/);
  assert.match(said(9), /cite is not a list of strings/);
  assert.equal(all.length, 10);
});
