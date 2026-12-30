import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const openDatabase = (file: string, schema: string): DatabaseSync => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    // No WAL: switching to it can fail as busy without waiting, when several processes open a new
    // database at once. For the same reason the schema is made while holding the write lock.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    db.exec(`BEGIN IMMEDIATE; ${schema} COMMIT;`);
    fs.chmodSync(file, 0o600);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

/** Runs `use` in one transaction. `BEGIN IMMEDIATE` makes other writers wait their few milliseconds. */
export const transaction = <A>(db: DatabaseSync, kind: "read" | "write", use: () => A): A => {
  db.exec(kind === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = use();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
};
