/**
 * The copy of a database file that a version makes beside it before it changes anything, and how long copies stay.
 */
import Database from "better-sqlite3";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../index.js";
import { COPY_ROOM_MARGIN_BYTES, copyBeforeUpdate, removeExpiredCopies } from "../copy-before-update.js";

const TEST_COMMIT_A = "a".repeat(40);
const TEST_COMMIT_B = "b".repeat(40);
const TEST_COMMIT_C = "c".repeat(40);
const DAY = 24 * 60 * 60 * 1000;

let work: string;
let dbPath: string;
let lines: string[];
const log = (line: string) => lines.push(line);

/** A file as an earlier version leaves it: its own table with rows, none of this version's tables. */
function earlierDatabase(path = dbPath, rows = 50): void {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE TEST_rows (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO TEST_rows (body) VALUES (?)");
  for (let i = 0; i < rows; i++) insert.run(`TEST_row_${i}`);
  db.close();
}

function tables(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
}

function rowCount(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare("SELECT count(*) AS n FROM TEST_rows").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

function start(commit: string | null, extra: Partial<Parameters<typeof copyBeforeUpdate>[1]> = {}) {
  const store = createStore({ dbPath, seed: false, version: { commit, log, ...extra } });
  store.close();
}

/** Runs copyBeforeUpdate alone on an open connection (no migration after it). */
function copyOnly(commit: string | null, extra: Partial<Parameters<typeof copyBeforeUpdate>[1]> = {}) {
  const db = new Database(dbPath);
  try {
    return copyBeforeUpdate(db, { commit, log, ...extra });
  } finally {
    db.close();
  }
}

const copyOf = (commit: string, path = dbPath) => `${path}.before-${commit.slice(0, 12)}`;
const age = (path: string, days: number) => {
  const t = new Date(Date.now() - days * DAY);
  utimesSync(path, t, t);
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "pcc-copy-before-update-"));
  dbPath = join(work, "TEST_store.sqlite");
  lines = [];
});
afterEach(() => {
  try {
    chmodSync(work, 0o700);
  } catch {
    // already removed
  }
  rmSync(work, { recursive: true, force: true });
});

describe("when a copy is made", () => {
  it("a version opening an earlier version's file keeps a whole copy, made before its first change", () => {
    earlierDatabase();
    start(TEST_COMMIT_A);
    const copy = copyOf(TEST_COMMIT_A);
    expect(existsSync(copy)).toBe(true);
    // Only what the earlier version had: no table of this version and no record of the opening.
    expect(tables(copy)).toEqual(["TEST_rows"]);
    expect(rowCount(copy)).toBe(50);
    expect(tables(dbPath)).toContain("store_upgrades");
    expect(tables(dbPath).length).toBeGreaterThan(10);
  });

  it("makes nothing for a database in memory", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE TEST_rows (id INTEGER PRIMARY KEY)");
    expect(copyBeforeUpdate(db, { commit: TEST_COMMIT_A, log })).toEqual({ made: false, reason: "memory" });
    db.close();
    expect(lines).toEqual([]);
  });

  it("makes nothing for a new installation, and its restart makes none either", () => {
    start(TEST_COMMIT_A);
    start(TEST_COMMIT_A);
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("makes nothing when the version's commit is unknown", () => {
    earlierDatabase();
    expect(copyOnly(null)).toEqual({ made: false, reason: "commit_unknown" });
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("the same version starting again leaves its copy untouched, also after the copy was deleted", () => {
    earlierDatabase();
    start(TEST_COMMIT_A);
    const copy = copyOf(TEST_COMMIT_A);
    const bytes = readFileSync(copy);
    const mtime = statSync(copy).mtimeMs;
    lines = [];
    const db = new Database(dbPath);
    db.prepare("INSERT INTO TEST_rows (body) VALUES ('TEST_after_update')").run();
    db.close();
    start(TEST_COMMIT_A);
    expect(readFileSync(copy).equals(bytes)).toBe(true);
    expect(statSync(copy).mtimeMs).toBe(mtime);
    expect(lines).toEqual([]);
    rmSync(copy);
    start(TEST_COMMIT_A);
    expect(existsSync(copy)).toBe(false);
  });

  it("a file put back from its copy, then written by the version before, gets a fresh copy when that version starts again", () => {
    earlierDatabase();
    start(TEST_COMMIT_A);
    const copy = copyOf(TEST_COMMIT_A);
    // Going back: the database with its -wal and -shm moves away, the copy takes its place and stays.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    writeFileSync(dbPath, readFileSync(copy));
    const earlier = new Database(dbPath);
    const insert = earlier.prepare("INSERT INTO TEST_rows (body) VALUES (?)");
    for (let i = 0; i < 40; i++) insert.run(`TEST_written_after_going_back_${i}`);
    earlier.close();
    lines = [];
    start(TEST_COMMIT_A);
    expect(rowCount(copy)).toBe(90);
    expect(tables(copy)).toEqual(["TEST_rows"]);
    expect(lines).toEqual([expect.stringContaining(`copy before the update: ${copy}`)]);
    expect(readdirSync(work).filter((n) => n.endsWith(".partial"))).toEqual([]);
  });

  it("a copy left by a start that stopped before recording its opening is made again over it", () => {
    earlierDatabase();
    writeFileSync(copyOf(TEST_COMMIT_A), "TEST_finished_copy");
    start(TEST_COMMIT_A);
    expect(rowCount(copyOf(TEST_COMMIT_A))).toBe(50);
  });

  it("refuses a malformed commit by name", () => {
    earlierDatabase();
    expect(() => copyOnly("TEST_not_a_commit")).toThrow(/store_copy_commit_malformed/);
  });
});

describe("how the copy is made", () => {
  it("holds what stands only in the write-ahead file", () => {
    earlierDatabase();
    const writer = new Database(dbPath);
    writer.pragma("wal_autocheckpoint = 0");
    const insert = writer.prepare("INSERT INTO TEST_rows (body) VALUES (?)");
    for (let i = 0; i < 25; i++) insert.run(`TEST_wal_${i}`);
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    const result = copyOnly(TEST_COMMIT_A);
    writer.close();
    expect(result.made).toBe(true);
    expect(rowCount(copyOf(TEST_COMMIT_A))).toBe(75);
  });

  it("the copy is readable by its owner only, also under a umask that lets others read new files", () => {
    earlierDatabase();
    const script = join(work, "TEST_start.mjs");
    const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");
    writeFileSync(script, [
      `import { createStore } from ${JSON.stringify(dist)};`,
      `createStore({ dbPath: process.argv[2], seed: false, version: { commit: ${JSON.stringify(TEST_COMMIT_A)}, log: () => {} } }).close();`,
    ].join("\n"));
    execFileSync("sh", ["-c", 'umask 022 && exec "$0" "$1" "$2"', process.execPath, script, dbPath], { timeout: 30_000 });
    expect(statSync(copyOf(TEST_COMMIT_A)).mode & 0o777).toBe(0o600);
  });

  it("an unfinished file of an interrupted start is removed and the copy made again", () => {
    earlierDatabase();
    const partial = `${copyOf(TEST_COMMIT_A)}.partial`;
    writeFileSync(partial, "TEST_half_written");
    start(TEST_COMMIT_A);
    expect(existsSync(partial)).toBe(false);
    expect(rowCount(copyOf(TEST_COMMIT_A))).toBe(50);
    expect(lines.some((l) => l.includes("unfinished copy"))).toBe(true);
  });

  it("a start killed while copying leaves at most an unfinished file; the next start finishes the copy", async () => {
    earlierDatabase(dbPath, 200_000);
    const script = join(work, "TEST_start.mjs");
    const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");
    writeFileSync(script, [
      `import { createStore } from ${JSON.stringify(dist)};`,
      `createStore({ dbPath: process.argv[2], seed: false, version: { commit: ${JSON.stringify(TEST_COMMIT_A)}, log: () => {} } }).close();`,
    ].join("\n"));
    const partial = `${copyOf(TEST_COMMIT_A)}.partial`;
    const child = spawn(process.execPath, [script, dbPath], { stdio: "ignore" });
    const deadline = Date.now() + 20_000;
    while (!existsSync(partial) && !existsSync(copyOf(TEST_COMMIT_A)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
    child.kill("SIGKILL");
    await new Promise((r) => child.on("exit", r));
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);
    const db = new Database(dbPath);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    db.close();
    start(TEST_COMMIT_A);
    expect(existsSync(partial)).toBe(false);
    expect(rowCount(copyOf(TEST_COMMIT_A))).toBe(200_000);
    expect(tables(copyOf(TEST_COMMIT_A))).toEqual(["TEST_rows"]);
  }, 60_000);

  it("a start that finds the write lock held gives up the copy and says why well before the hosting's 120 s", () => {
    earlierDatabase();
    const holder = new Database(dbPath);
    holder.exec("BEGIN IMMEDIATE");
    const t0 = Date.now();
    const releaseOnRefusal = (line: string) => {
      lines.push(line);
      if (holder.inTransaction) holder.exec("ROLLBACK");
    };
    try {
      expect(copyOnly(TEST_COMMIT_A, { log: releaseOnRefusal })).toEqual({ made: false, reason: "busy" });
    } finally {
      if (holder.inTransaction) holder.exec("ROLLBACK");
      holder.close();
    }
    expect(Date.now() - t0).toBeLessThan(60_000);
    expect(lines).toEqual([
      expect.stringMatching(/write lock could not be taken within .*\(SQLITE_BUSY: .*\)$/),
      expect.stringMatching(/the opening of this version is recorded; the update goes on$/),
    ]);
  }, 180_000);

  it("a lock released after the copy was given up: the opening is still recorded before the changes, and the next start of the version copies nothing", () => {
    earlierDatabase();
    const holder = new Database(dbPath);
    holder.exec("BEGIN IMMEDIATE");
    const releaseOnRefusal = (line: string) => {
      lines.push(line);
      if (holder.inTransaction) holder.exec("ROLLBACK");
    };
    try {
      start(TEST_COMMIT_A, { log: releaseOnRefusal });
    } finally {
      if (holder.inTransaction) holder.exec("ROLLBACK");
      holder.close();
    }
    expect(lines).toEqual([
      expect.stringMatching(/write lock could not be taken within .*\(SQLITE_BUSY: .*\)$/),
      expect.stringMatching(/the opening of this version is recorded; the update goes on$/),
    ]);
    expect(tables(dbPath).length).toBeGreaterThan(2); // the migrations ran
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);
    lines = [];
    start(TEST_COMMIT_A);
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
    expect(lines).toEqual([]);
  }, 180_000);

  it("a lock still held when the opening should be recorded stops the start by name, before any change, and says what to do", () => {
    earlierDatabase();
    const holder = new Database(dbPath);
    holder.exec("BEGIN IMMEDIATE");
    const t0 = Date.now();
    try {
      expect(() => start(TEST_COMMIT_A)).toThrow(/store_open_unrecorded: .*\(SQLITE_BUSY: .*\)\. If another program holds its write lock, stop that program; then start the server again\. The update has not begun\./);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(Date.now() - t0).toBeLessThan(60_000);
    expect(lines.join("\n")).not.toMatch(/the update goes on/);
    expect(tables(dbPath)).toEqual(["TEST_rows"]);
    lines = [];
    start(TEST_COMMIT_A);
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(true);
    expect(rowCount(copyOf(TEST_COMMIT_A))).toBe(50);
    expect(tables(copyOf(TEST_COMMIT_A))).toEqual(["TEST_rows"]);
  }, 180_000);

  it("starts at the same time harm neither the database nor the copy", async () => {
    earlierDatabase(dbPath, 200_000);
    createStore({ dbPath, seed: false }).close(); // as a version that hands in no commit leaves it: its tables, no store_upgrades
    const before = tables(dbPath);
    const script = join(work, "TEST_start.mjs");
    const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");
    writeFileSync(script, [
      `import { createStore } from ${JSON.stringify(dist)};`,
      `createStore({ dbPath: process.argv[2], seed: false, version: { commit: ${JSON.stringify(TEST_COMMIT_A)}, log: (l) => console.log(l) } }).close();`,
    ].join("\n"));
    const run = () => new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, [script, dbPath], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("exit", (code) => done({ code, out }));
    });
    const results = await Promise.all([run(), run(), run(), run()]);
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0]);
    expect(results.filter((r) => r.out.includes("copy before the update:")).length).toBe(1);
    const db = new Database(dbPath);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    db.close();
    expect(tables(copyOf(TEST_COMMIT_A))).toEqual(before); // every table committed before the starts, nothing they wrote
    expect(rowCount(copyOf(TEST_COMMIT_A))).toBe(200_000);
    expect(readdirSync(work).filter((n) => n.includes(".partial"))).toEqual([]);
  }, 60_000);
});

describe("room", () => {
  const need = () => 2 * (statSync(dbPath).size + (existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0)) + COPY_ROOM_MARGIN_BYTES;

  it("copies with twice the file and its write-ahead file plus 64 MiB free, not with a byte less; the start goes on", () => {
    earlierDatabase();
    const STAND_IN_tooLittle = () => need() - 1;
    start(TEST_COMMIT_A, { freeBytes: STAND_IN_tooLittle });
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/no copy before the update .* needs \d+ bytes free .* the update goes on/);
    expect(tables(dbPath)).toContain("store_upgrades");

    rmSync(dbPath);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    earlierDatabase();
    const STAND_IN_justEnough = () => need();
    expect(copyOnly(TEST_COMMIT_B, { freeBytes: STAND_IN_justEnough }).made).toBe(true);
  });

  it("a folder that can't be written gives no copy, nothing unfinished and one line why", () => {
    earlierDatabase();
    const db = new Database(dbPath); // keeps -wal and -shm present while the folder is closed, as a running start does
    db.pragma("journal_mode = WAL");
    chmodSync(work, 0o500);
    try {
      expect(copyBeforeUpdate(db, { commit: TEST_COMMIT_A, log })).toEqual({ made: false, reason: "failed" });
    } finally {
      chmodSync(work, 0o700);
      db.close();
    }
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/no copy before the update .*EACCES.* the update goes on/);
  });

  it("an error while copying removes the unfinished file, says why, and the start goes on", () => {
    earlierDatabase();
    const db = new Database(dbPath);
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.startsWith("VACUUM INTO")) throw new Error("TEST_disk_error");
      return prepare(sql);
    }) as typeof db.prepare);
    expect(copyBeforeUpdate(db, { commit: TEST_COMMIT_A, log })).toEqual({ made: false, reason: "failed" });
    db.close();
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/no copy before the update .*TEST_disk_error; the update goes on/)]);
  });
});

describe("how many copies, how long", () => {
  it("keeps the two newest; an older one goes when a new one is finished", () => {
    earlierDatabase();
    expect(copyOnly(TEST_COMMIT_A).made).toBe(true);
    age(copyOf(TEST_COMMIT_A), 3);
    expect(copyOnly(TEST_COMMIT_B).made).toBe(true);
    age(copyOf(TEST_COMMIT_B), 2);
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(true);
    lines = [];
    expect(copyOnly(TEST_COMMIT_C).made).toBe(true);
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);
    expect(existsSync(copyOf(TEST_COMMIT_B))).toBe(true);
    expect(existsSync(copyOf(TEST_COMMIT_C))).toBe(true);
    expect(lines.filter((l) => l.startsWith("[store] removed the copy before an update"))).toHaveLength(1);
  });

  it("none stays older than 30 days: at each start and at the daily check", () => {
    earlierDatabase();
    expect(copyOnly(TEST_COMMIT_A).made).toBe(true);
    age(copyOf(TEST_COMMIT_A), 31);
    copyOnly(TEST_COMMIT_A); // a restart: already opened, but the old copy goes
    expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);

    expect(copyOnly(TEST_COMMIT_B).made).toBe(true);
    age(copyOf(TEST_COMMIT_B), 29);
    expect(removeExpiredCopies(dbPath, { log })).toEqual([]);
    expect(removeExpiredCopies(dbPath, { log, now: () => Date.now() + 2 * DAY })).toEqual([copyOf(TEST_COMMIT_B)]);
  });

  it("deletes only files with exactly this name beside exactly this database: no lookalike, folder or link target", () => {
    earlierDatabase();
    const elsewhere = mkdtempSync(join(tmpdir(), "pcc-copy-target-"));
    const target = join(elsewhere, "TEST_target");
    writeFileSync(target, "TEST_keep");
    const h = "0123456789ab";
    const lookalikes = [
      `${dbPath}.before-${h}x`,
      `${dbPath}.before-${h.slice(0, 11)}`,
      `${dbPath}.before-${h.toUpperCase()}`,
      `${dbPath}.before-${h}.bak`,
      `${dbPath}x.before-${h}`,
      join(work, `other.sqlite.before-${h}`),
      join(work, `TEST_storeXsqlite.before-${h}`),
    ];
    for (const path of lookalikes) writeFileSync(path, "TEST_keep");
    const folder = `${dbPath}.before-ba9876543210`;
    mkdirSync(folder);
    writeFileSync(join(folder, "TEST_inside"), "TEST_keep");
    const link = `${dbPath}.before-fedcba987654`;
    symlinkSync(target, link);
    for (const path of [...lookalikes, folder, target]) age(path, 400);
    const expired = `${dbPath}.before-${h}`;
    writeFileSync(expired, "TEST_expired");
    age(expired, 400);
    try {
      expect(copyOnly(TEST_COMMIT_A).made).toBe(true);
      age(copyOf(TEST_COMMIT_A), 1);
      expect(copyOnly(TEST_COMMIT_B).made).toBe(true);
      expect(copyOnly(TEST_COMMIT_C).made).toBe(true);
      expect(removeExpiredCopies(dbPath, { log, keep: 0, now: () => Date.now() + 400 * DAY }).sort()).toEqual(
        [copyOf(TEST_COMMIT_B), copyOf(TEST_COMMIT_C)].sort(),
      );
      for (const path of lookalikes) expect(readFileSync(path, "utf8")).toBe("TEST_keep");
      expect(readFileSync(join(folder, "TEST_inside"), "utf8")).toBe("TEST_keep");
      expect(readFileSync(target, "utf8")).toBe("TEST_keep");
      expect(statSync(link).isFile()).toBe(true);
      expect(existsSync(expired)).toBe(false);
      expect(existsSync(copyOf(TEST_COMMIT_A))).toBe(false);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("what it says", () => {
  it("one line with name, size and time when a copy is made; nothing on an ordinary restart", () => {
    earlierDatabase();
    start(TEST_COMMIT_A);
    expect(lines).toEqual([
      expect.stringMatching(new RegExp(`^\\[store\\] copy before the update: ${copyOf(TEST_COMMIT_A).replace(/[.]/g, "\\.")} \\(\\d+ bytes, \\d+ ms\\)$`)),
    ]);
    lines = [];
    start(TEST_COMMIT_A);
    start(TEST_COMMIT_A);
    expect(lines).toEqual([]);
  });
});
