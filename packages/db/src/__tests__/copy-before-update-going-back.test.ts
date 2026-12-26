/**
 * Going back to the copy before an update, with the steps of docs/DEPLOY.md ("Going back to the copy before an
 * update") on real files: a database the previous version made and seeded, opened and changed by this version, then
 * put back. Every row is there again and the previous version opens it.
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStore } from "../index.js";
import {
  PREVIOUS_VERSION_REF,
  makePreviousVersionDatabase,
  previousVersionAvailable,
  removePreviousVersion,
} from "./helpers/previous-version.js";

const available = previousVersionAvailable();
const TEST_COMMIT = "d".repeat(40);

/** Row count and a digest of every row's content, by table. */
function counts(path: string): Record<string, { rows: number; sha256: string }> {
  const db = new Database(path, { readonly: true });
  try {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    return Object.fromEntries(names.map((name) => {
      const rows = (db.prepare(`SELECT * FROM "${name}"`).raw().all() as unknown[][])
        .map((row) => JSON.stringify(row.map((v) => (Buffer.isBuffer(v) ? v.toString("hex") : v))))
        .sort();
      const digest = createHash("sha256").update(rows.join("\n")).digest("hex");
      return [name, { rows: rows.length, sha256: digest }];
    }));
  } finally {
    db.close();
  }
}

function integrity(path: string): unknown {
  const db = new Database(path, { readonly: true });
  try {
    return db.pragma("integrity_check", { simple: true });
  } finally {
    db.close();
  }
}

describe.skipIf(!available)(`going back to the copy before an update of a database made by ${PREVIOUS_VERSION_REF || "PCC_PREVIOUS_VERSION_REF"} (skipped without that setting or where git history lacks the ref)`, () => {
  let work: string;
  const extracted: string[] = [];

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "pcc-going-back-"));
  });
  afterAll(() => {
    for (const dir of extracted) removePreviousVersion(dir);
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("all rows are there again after the steps, and the previous version opens the file", () => {
    const dbPath = join(work, "pcc.db");
    extracted.push(makePreviousVersionDatabase(dbPath));
    const before = counts(dbPath);
    expect(Object.keys(before).length).toBeGreaterThan(10);

    // This version opens it, updates it, and something is written afterwards.
    const store = createStore({ dbPath, seed: false, version: { commit: TEST_COMMIT, log: () => {} } });
    store.db.$client.exec("CREATE TABLE IF NOT EXISTS TEST_written_after (id INTEGER PRIMARY KEY)");
    store.db.$client.prepare("INSERT INTO TEST_written_after DEFAULT VALUES").run();
    store.close();
    expect(counts(dbPath)).not.toEqual(before);
    const copy = `${dbPath}.before-${TEST_COMMIT.slice(0, 12)}`;
    expect(existsSync(copy)).toBe(true);

    // The steps: move away the database with its -wal and -shm, put the copy in place.
    const moved = join(work, "moved-away");
    mkdirSync(moved);
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(`${dbPath}${suffix}`)) renameSync(`${dbPath}${suffix}`, join(moved, `pcc.db${suffix}`));
    }
    copyFileSync(copy, dbPath);

    expect(integrity(dbPath)).toBe("ok");
    expect(counts(dbPath)).toEqual(before);

    // Start the version before: it opens the file and finds every row.
    extracted.push(makePreviousVersionDatabase(dbPath));
    expect(integrity(dbPath)).toBe("ok");
    expect(counts(dbPath)).toEqual(before);
  }, 240_000);
});
