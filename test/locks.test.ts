import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";
import { register } from "../src/init-setup.ts";
import { acquire, activeLocks, collectLocks, pathsOverlap, release } from "../src/locks.ts";
import { loadPack } from "../src/pack.ts";
import type { Pack } from "../src/types.ts";
import { kk, makeRepo, sandbox, sh, write } from "./helpers.ts";

const box = sandbox();
let n = 0;
let dir = "";
let pack: Pack;
beforeEach(async () => {
  dir = path.join(box, `case-${n++}`);
  process.env.KK_DATA_DIR = path.join(dir, "data");
  makeRepo(path.join(dir, "api"));
  write(path.join(dir, "pack"), {
    "workspace.json": { id: `p${n}`, repos: { api: { path: "../api" } } },
  });
  pack = await loadPack(path.join(dir, "pack"), dir);
});
const claim = (owner: string, paths: string[] = []) => acquire(pack, { repo: "api", owner, paths });

test("overlap is by path segment", () => {
  assert.ok(pathsOverlap([], ["a"]));
  assert.ok(pathsOverlap(["src"], ["src/a.ts"]));
  assert.ok(!pathsOverlap(["src/a"], ["src/ab"]));
});

test("a conflicting claim is refused at once, a disjoint one is not", () => {
  claim("ann", ["src/a"]);
  claim("bob", ["src/b"]);
  assert.throws(() => claim("bob", ["src/a/file.ts"]), /locked: .*held by ann/);
  assert.throws(() => claim("bob"), /locked/);
  assert.throws(() => claim("bob", ["."]), /locked/, "the root is the whole checkout");
  claim("ann", ["src/a/file.ts"]);
});

test("claiming again renews instead of adding", () => {
  claim("ann", ["b", "a"]);
  claim("ann", ["a", "b"]);
  assert.equal(activeLocks(pack).length, 1);
});

test("another worktree of the repo is another place", async () => {
  claim("ann");
  const tree = path.join(dir, "tree");
  sh(path.join(dir, "api"), "worktree", "add", "-q", "-b", "x", tree);
  const there = await loadPack(path.join(dir, "pack"), tree);
  acquire(there, { owner: "bob" });
  assert.throws(() => acquire(there, { owner: "cid" }), /locked/, "two owners in one worktree still collide");
});

test("only the owner releases, unless one claim is forced by id", () => {
  claim("ann");
  assert.throws(() => release(pack, { owner: "bob" }), /not yours/);
  assert.throws(() => release(pack, { owner: "bob", force: true }), /not yours/);
  release(pack, { owner: "bob", force: true, id: activeLocks(pack)[0]!.id });
  assert.equal(activeLocks(pack).length, 0);
});

test("a root among other paths claims everything", () => {
  claim("ann", [".", "src"]);
  assert.throws(() => claim("bob", ["README.md"]), /locked/);
});

test("two packs on one checkout see each other's claims", async () => {
  write(path.join(dir, "ops"), { "workspace.json": { id: `ops${n}`, repos: { service: { path: "../api" } } } });
  const ops = await loadPack(path.join(dir, "ops"), dir);
  claim("ann", ["src"]);
  assert.throws(() => acquire(ops, { repo: "service", owner: "bob", paths: ["src/a"] }), /held by ann/);
  assert.equal(activeLocks(ops).length, 1);
});

test("releasing a path in one worktree leaves the same path claimed in another", async () => {
  claim("ann", ["src"]);
  const tree = path.join(dir, "tree");
  sh(path.join(dir, "api"), "worktree", "add", "-q", "-b", "x", tree);
  const there = await loadPack(path.join(dir, "pack"), tree);
  acquire(there, { owner: "ann", paths: ["src"] });
  release(there, { owner: "ann", paths: ["src"] });
  assert.deepEqual(activeLocks(pack).map((lock) => lock.checkout), [path.join(dir, "api")]);
});

test("a pack may be called locks", async () => {
  write(path.join(dir, "pack"), { "workspace.json": { id: "locks", repos: { api: { path: "../api" } } } });
  await register(path.join(dir, "pack"));
  acquire(await loadPack(path.join(dir, "pack"), dir), { repo: "api", owner: "ann" });
  write(path.join(dir, "pack"), { "workspace.json": { id: "other", repos: { api: { path: "../api" } } } });
  await register(path.join(dir, "pack"));
  const renamed = await loadPack(path.join(dir, "pack"), dir);
  assert.throws(() => acquire(renamed, { repo: "api", owner: "bob" }), /held by ann/);
});

test("on a file system that folds case, so do claims", (t) => {
  if (!fs.existsSync(path.join(dir, "API"))) return t.skip("this one does not");
  claim("cid", ["Docs"]);
  assert.equal((release(pack, { owner: "cid", repo: "api", paths: ["docs"] }).data as { released: unknown[] }).released.length, 1);
  claim("ann", ["Temp/File.ts"]);
  assert.throws(() => claim("bob", ["temp/file.ts"]), /locked/);
});

test("a claim does not depend on the time zone it is looked at from", () => {
  kk(dir, ["register", path.join(dir, "pack")]);
  assert.equal(kk(path.join(dir, "api"), ["lock", "acquire", "--paths", "docs"], { TZ: "UTC" }).code, 0);
  assert.match(kk(path.join(dir, "api"), ["lock", "status"], { TZ: "America/Los_Angeles" }).out, /docs/);
});

test("lock list shows what lock status shows, and changes no claim", () => {
  const cwd = path.join(dir, "api");
  kk(dir, ["register", path.join(dir, "pack")]);
  const same = (...flags: string[]) => {
    const list = kk(cwd, ["lock", "list", ...flags]);
    assert.deepEqual(list, kk(cwd, ["lock", "status", ...flags]));
    assert.equal(list.code, 0);
    return list.out;
  };
  same();
  same("--json");
  // The minutes left are rounded, so on a fresh claim they stay the same for half a minute.
  claim("ann", ["docs"]);
  const held = activeLocks(pack);
  assert.match(same(), /docs.*held by ann/);
  assert.match(JSON.stringify(JSON.parse(same("--json"))), /"owner":"ann"/);
  assert.deepEqual(activeLocks(pack), held);
});

test("a lock action that does not exist is refused, and the refusal and usage name list", () => {
  const cwd = path.join(dir, "api");
  kk(dir, ["register", path.join(dir, "pack")]);
  for (const action of [["lists"], []]) {
    const refused = kk(cwd, ["lock", ...action]);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /next: .*\blist\b/);
  }
  assert.match(kk(cwd, ["lock", "--help"]).out, /\| list \|/);
});

test("release by path gives back only what those paths hold", () => {
  claim("ann", ["src"]);
  claim("ann", ["tests/a.py"]);
  const held = () => activeLocks(pack).map((lock) => lock.paths.join());
  assert.throws(() => release(pack, { owner: "ann", repo: "api", paths: ["src/a.py"] }), /no claim is held on just those/);
  release(pack, { owner: "ann", repo: "api", paths: ["tests"] });
  assert.deepEqual(held(), ["src"]);
  release(pack, { owner: "ann" });
  assert.deepEqual(held(), []);
});

test("claims end with their time or their process", async () => {
  claim("ann", ["a"]);
  claim("bob", ["b"]);
  claim("cid", ["c"]);
  const dead = spawnSync("true").pid!;
  const live = spawn("sleep", ["30"]);
  const db = new DatabaseSync(path.join(process.env.KK_DATA_DIR!, "locks.sqlite"));
  db.prepare("UPDATE locks SET expires_at = 1 WHERE owner = 'ann'").run();
  db.prepare("UPDATE locks SET pid = ? WHERE owner = 'bob'").run(dead);
  // The number is in use, by a process that started at another time.
  db.prepare("UPDATE locks SET pid = ?, pid_started = 'long ago' WHERE owner = 'cid'").run(live.pid!);
  db.close();
  try {
    assert.match(collectLocks().text, /cleared 3/);
  } finally {
    live.kill();
  }
});

test("many processes racing for one path: exactly one wins", async () => {
  const cwd = path.join(dir, "pack");
  const bin = path.join(import.meta.dirname, "../bin/kk");
  const codes = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      new Promise<number | null>((resolve) => {
        spawn(bin, ["lock", "acquire", "--repo", "api", "--paths", "src", "--owner", `racer-${i}`], { cwd, stdio: "ignore" }).on("exit", resolve);
      }),
    ),
  );
  assert.deepEqual(codes.toSorted(), [0, ...Array<number>(11).fill(2)]);
});

test("a claim survives the command that made it, and a T3 thread owns its claims", () => {
  const cwd = path.join(dir, "api");
  const one = { T3CODE_THREAD_ID: "one" };
  kk(dir, ["register", path.join(dir, "pack")]);
  // Through a shell that exits at once, as agents run their commands.
  const bin = path.join(import.meta.dirname, "../bin/kk");
  assert.equal(spawnSync("sh", ["-c", `"${bin}" lock acquire --paths src; true`], { cwd }).status, 0);
  assert.match(kk(cwd, ["lock", "status"]).out, /held by pid:/);
  const refused = kk(cwd, ["lock", "acquire", "--paths", "src/a", "src/b"], one);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /next: do not wait for it.*t3_worktree_handoff/);
  assert.equal(kk(cwd, ["lock", "acquire", "--paths", "docs"], one).code, 0);
  assert.equal(kk(cwd, ["lock", "acquire", "--paths", "docs/x"], { T3CODE_THREAD_ID: "two" }).code, 2);
  assert.match(kk(cwd, ["lock", "release"], one).out, /released 1 lock/);
});

test("claims made by a v1 pack's own script count", () => {
  write(path.join(dir, "pack"), {
    "locks/a.lock.json": { repo: "api", ticket: "AB-1", holder: "teammate", paths: ["./src/"], created_epoch: Date.now() / 1000, ttl_seconds: 600 },
    "locks/old.lock.json": { repo: "api", ticket: "AB-2", holder: "past", paths: [], created_epoch: 1000, ttl_seconds: 600 },
    "locks/broken.lock.json": "{",
  });
  assert.throws(() => claim("ann", ["src/a"]), /held by teammate for AB-1/);
  claim("ann", ["docs"]);
});
