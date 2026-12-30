import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { decide, memoryFile, recall, recallDecisions, staleDecisions, terms, vote } from "../src/memory.ts";
import { loadPack } from "../src/pack.ts";
import type { Pack } from "../src/types.ts";
import { Refusal } from "../src/util.ts";
import { commit, makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
let n = 0;
let dir = "";
let pack: Pack;
beforeEach(async () => {
  dir = path.join(box, `case-${n++}`);
  makeRepo(path.join(dir, "api"), { "src/auth.py": "one\n", "src/pay.py": "one\n" });
  write(path.join(dir, "pack"), {
    "workspace.json": { id: `p${n}`, repos: { api: { path: "../api" }, gone: { path: "../gone" } } },
  });
  pack = await loadPack(path.join(dir, "pack"), dir);
});
const add = (title: string, body: string, cite: string[] = [], tags: string[] = []) =>
  decide(pack, { title, body, cite, tags });
const titles = (query: string, options = {}) =>
  recallDecisions(pack, query, options).items.map((item) => item.title);

test("reading never creates a database", () => {
  assert.equal(recall(pack, "anything at all").code, 0);
  assert.equal(fs.existsSync(memoryFile(pack.id)), false);
});

test("a citation is matching, then changed, then unavailable", async () => {
  await add("Webhook signature covers raw bytes", "Parsing first breaks the HMAC.", ["api:src/auth.py"]);
  const state = () => recallDecisions(pack, "webhook signature").items[0]!.citations[0]!.state;
  assert.equal(state(), "matching");
  assert.equal(staleDecisions(pack).length, 0);
  write(path.join(dir, "api"), { "src/auth.py": "two\n" });
  assert.equal(state(), "changed");
  assert.match(recall(pack, "webhook signature").text, /CHECK BEFORE TRUSTING/);
  fs.rmSync(path.join(dir, "api/src/auth.py"));
  assert.equal(state(), "unavailable");
  assert.equal(staleDecisions(pack).length, 1);
});

test("a note about another branch says so, and confirming accepts the file as it is", async () => {
  const api = path.join(dir, "api");
  sh(api, "checkout", "-q", "-b", "feature");
  write(api, { "src/auth.py": "feature\n" });
  await add("Webhook signature covers raw bytes", "x", ["api:src/auth.py"]);
  commit(api, "feature");
  sh(api, "checkout", "-q", "main");
  const state = () => recallDecisions(pack, "webhook signature").items[0]!.citations[0]!.state;
  assert.equal(state(), "elsewhere");
  assert.equal(staleDecisions(pack).length, 0);
  assert.doesNotMatch(recall(pack, "webhook signature").text, /CHECK BEFORE/);

  sh(api, "checkout", "-q", "feature");
  write(api, { "src/auth.py": "moved on\n" });
  commit(api, "later");
  assert.equal(state(), "changed", "this branch had that version and left it behind");
  await vote(pack, "1", "confirm");
  assert.equal(state(), "matching");
});

test("a version that is only in a stash is not on another branch", async () => {
  const api = path.join(dir, "api");
  write(api, { "src/auth.py": "stashed\n" });
  sh(api, "add", "-A");
  await add("Webhook signature covers raw bytes", "x", ["api:src/auth.py"]);
  sh(api, "stash", "push", "-q");
  assert.match(recall(pack, "webhook signature").text, /CHECK BEFORE TRUSTING/);
});

test("unrelated and barely related queries recall nothing", async () => {
  await add("Webhook signature covers raw bytes", "Parsing first breaks the HMAC.");
  await add("Refund totals use integer cents", "Floats drifted by a cent on partial refunds.");
  assert.deepEqual(titles("sidebar colour contrast in dark mode"), []);
  assert.deepEqual(titles("the and with from code file"), []);
  assert.deepEqual(
    titles("signature animation timing easing curves transitions hover sidebar"),
    [],
    "one shared word of many is not enough",
  );
});

test("rare words outrank common ones", async () => {
  for (let i = 0; i < 8; i++) await add(`Payment provider ${i} notes`, "Payment provider quirks.");
  await add("Idempotency for payment capture", "Capture retries need an idempotency key.");
  assert.equal(titles("payment capture idempotency")[0], "Idempotency for payment capture");
});

test("results stay within four items and three kilobytes", async () => {
  for (let i = 0; i < 9; i++) await add(`Ledger rounding rule ${i}`, `ledger rounding ${"é".repeat(900)}`);
  const found = recall(pack, "ledger rounding");
  const { items } = found.data as { items: unknown[] };
  assert.ok(items.length >= 1 && items.length <= 4);
  assert.ok(Buffer.byteLength(found.text) <= 3 * 1024 + 100, `${Buffer.byteLength(found.text)} bytes`);
});

test("votes suppress, and a tombstone removes", async () => {
  await add("Ledger rounding", "Round half to even.");
  await vote(pack, "1", "down");
  assert.deepEqual(titles("ledger rounding"), []);
  await vote(pack, "#1", "up");
  assert.deepEqual(titles("ledger rounding"), ["Ledger rounding"]);
  await vote(pack, "1", "tombstone");
  assert.deepEqual(titles("ledger rounding"), []);
  await assert.rejects(vote(pack, "1", "up"), Refusal);
  await assert.rejects(vote(pack, "1", "sideways"), Refusal);
});

test("a decision about a file being edited comes back without any shared word", async () => {
  await add("Webhook signature covers raw bytes", "Parsing first breaks it.", ["api:src/auth.py"]);
  assert.deepEqual(titles("zzz", { paths: ["api:src/auth.py"] }), ["Webhook signature covers raw bytes"]);
  assert.deepEqual(titles("zzz", { paths: ["api:src"] }), ["Webhook signature covers raw bytes"]);
  assert.deepEqual(titles("zzz", { paths: ["api:src/au"] }), []);
});

test("the repo filter keeps decisions that cite no repo", async () => {
  await add("Ledger rounding in api", "x", ["api:src/pay.py"]);
  await add("Ledger rounding in general", "x");
  assert.deepEqual(titles("ledger rounding", { repo: "gone" }), ["Ledger rounding in general"]);
});

test("bad input is refused and leaves nothing behind", async () => {
  await assert.rejects(add("", "body"), Refusal);
  await assert.rejects(add("title", "x", ["api:src/none.py"]), /not a readable file/);
  await assert.rejects(add("token", `use ghp_${"a1B2".repeat(9)}`), /credential/);
  assert.equal(fs.existsSync(memoryFile(pack.id)), false);
});

test("words are split from identifiers and lightly stemmed", () => {
  assert.deepEqual([...terms("fetchHTTPRetries for user_locks")], ["fetch", "http", "retry", "user", "lock"]);
});

test("the database is private to the user", async () => {
  await add("a title", "a body");
  assert.equal(fs.statSync(memoryFile(pack.id)).mode & 0o077, 0);
});
