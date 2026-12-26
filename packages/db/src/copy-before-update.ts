/**
 * A whole copy of the database file, kept beside it, made by a version that opens the file for the first time and
 * before that version changes anything: `<file>.before-<first 12 characters of the version's commit>`.
 *
 * - Which versions opened the file is recorded in `store_upgrades` (id `opened-by-version:<commit>`), so the same
 *   version starting again never copies the state it changed itself, also after its copy was deleted.
 * - A second connection holds the write lock while the copy is made and the record written: a second start on the
 *   same file waits for it, then finds the record and copies nothing.
 * - `VACUUM INTO` writes a file created for it alone (exclusive, mode 0600), which goes to disk and only then gets
 *   its final name. It reads through the connection, so what stands only in the write-ahead file is in the copy.
 * - Too little room, a folder that can't be written or an error while copying gives no copy and one line that says
 *   why; the start goes on.
 * - The two newest copies stay; none stays older than 30 days. Only regular files with exactly this name beside
 *   exactly this database are ever deleted.
 */
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, statfsSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Copies that stay after a new one is finished. */
export const COPIES_KEPT = 2;
/** No copy stays longer than this. */
export const COPY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Free room needed besides twice the size of the file with its write-ahead file. */
export const COPY_ROOM_MARGIN_BYTES = 64 * 1024 * 1024;
/** How long a start waits for another start that holds the file's write lock. */
const LOCK_WAIT_MS = 30_000;
const FULL_SHA = /^[0-9a-f]{40}$/;

export interface CopyBeforeUpdateOptions {
  /** The running version's full commit (40 lowercase hex), or null when it is unknown: then no copy is made. */
  commit: string | null;
  log?: (line: string) => void;
  /** Free bytes for the caller on the disk that holds `dir`. */
  freeBytes?: (dir: string) => number;
  now?: () => number;
}

export type CopyBeforeUpdateResult =
  | { made: true; path: string; bytes: number; ms: number }
  | { made: false; reason: "memory" | "commit_unknown" | "already_opened" | "new_installation" | "busy" | "no_room" | "failed" };

const defaultFreeBytes = (dir: string): number => {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function sizeOrZero(path: string): number {
  try {
    return lstatSync(path).size;
  } catch {
    return 0;
  }
}

function fsyncPath(path: string, flags: string): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Regular files beside `dbPath` whose name is exactly `<name>.before-<12 hex>`, newest first. */
function listCopies(dbPath: string): { path: string; mtimeMs: number }[] {
  const dir = dirname(dbPath);
  const exact = new RegExp(`^${escapeRegExp(basename(dbPath))}\\.before-[0-9a-f]{12}$`);
  const copies: { path: string; mtimeMs: number }[] = [];
  for (const name of readdirSync(dir)) {
    if (!exact.test(name)) continue;
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isFile()) copies.push({ path, mtimeMs: stat.mtimeMs });
  }
  return copies.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? 1 : -1));
}

/**
 * Deletes the copies older than 30 days and, with `keep`, every copy past the `keep` newest. Checked at each start
 * and once a day while the server runs.
 */
export function removeExpiredCopies(dbPath: string, options: { keep?: number; log?: (line: string) => void; now?: () => number } = {}): string[] {
  const log = options.log ?? ((line: string) => console.log(line));
  const now = (options.now ?? Date.now)();
  const removed: string[] = [];
  let copies: { path: string; mtimeMs: number }[];
  try {
    copies = listCopies(dbPath);
  } catch {
    return removed;
  }
  copies.forEach((copy, index) => {
    const expired = now - copy.mtimeMs > COPY_MAX_AGE_MS;
    const surplus = options.keep !== undefined && index >= options.keep;
    if (!expired && !surplus) return;
    try {
      unlinkSync(copy.path);
      removed.push(copy.path);
      log(`[store] removed the copy before an update ${copy.path} (${expired ? "older than 30 days" : `only the ${options.keep} newest stay`})`);
    } catch (error) {
      log(`[store] could not remove the copy before an update ${copy.path}: ${(error as Error).message}`);
    }
  });
  return removed;
}

/** Removes `<name>.before-<12 hex>.partial` files that a start killed while copying left behind. Call with the write lock held. */
function removeLeftovers(dbPath: string, log: (line: string) => void): void {
  const dir = dirname(dbPath);
  const exact = new RegExp(`^${escapeRegExp(basename(dbPath))}\\.before-[0-9a-f]{12}\\.partial$`);
  for (const name of readdirSync(dir)) {
    if (!exact.test(name)) continue;
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) continue;
    unlinkSync(path);
    log(`[store] removed the unfinished copy ${path} that an interrupted start left behind`);
  }
}

/**
 * Run on the open connection before the first change of a table. Never throws for a copy that can't be made; it throws
 * for a malformed commit, which no caller should hand in, and when the opening of this version can't be recorded
 * (store_open_unrecorded), so that the changes don't begin.
 */
export function copyBeforeUpdate(sqlite: BetterSqlite3.Database, options: CopyBeforeUpdateOptions): CopyBeforeUpdateResult {
  const log = options.log ?? ((line: string) => console.log(line));
  if (sqlite.memory) return { made: false, reason: "memory" };
  const dbPath = sqlite.name;
  removeExpiredCopies(dbPath, { log, now: options.now });
  if (options.commit === null) return { made: false, reason: "commit_unknown" };
  if (!FULL_SHA.test(options.commit)) {
    throw new TypeError("store_copy_commit_malformed: the version's commit must be 40 lowercase hex characters or null");
  }
  const opened = `opened-by-version:${options.commit}`;
  const finalPath = `${dbPath}.before-${options.commit.slice(0, 12)}`;
  const partialPath = `${finalPath}.partial`;

  let lock: BetterSqlite3.Database | undefined;
  try {
    lock = new Database(dbPath, { timeout: LOCK_WAIT_MS });
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock?.close();
    const cause = (failure: unknown): string => `${String((failure as { code?: unknown }).code ?? "no code")}: ${(failure as Error).message}`;
    log(`[store] no copy before the update of ${dbPath}: its write lock could not be taken within ${LOCK_WAIT_MS / 1000} s (${cause(error)})`);
    // The opening is recorded before any change all the same, so that a later start of this version never keeps the
    // state it changed as the copy "before" it. Without the record the changes don't begin.
    try {
      sqlite.exec("CREATE TABLE IF NOT EXISTS store_upgrades (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
      sqlite.prepare("INSERT OR IGNORE INTO store_upgrades (id, applied_at) VALUES (?, ?)").run(opened, new Date((options.now ?? Date.now)()).toISOString());
    } catch (markError) {
      throw new Error(`store_open_unrecorded: ${dbPath} could not record that this version opened it (${cause(markError)}). ` +
        "If another program holds its write lock, stop that program; then start the server again. The update has not begun.");
    }
    log(`[store] ${dbPath}: the opening of this version is recorded; the update goes on`);
    return { made: false, reason: (error as { code?: unknown }).code === "SQLITE_BUSY" ? "busy" : "failed" };
  }
  try {
    lock.exec("CREATE TABLE IF NOT EXISTS store_upgrades (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const record = (): void => {
      lock.prepare("INSERT INTO store_upgrades (id, applied_at) VALUES (?, ?)").run(opened, new Date((options.now ?? Date.now)()).toISOString());
      lock.exec("COMMIT");
    };
    if (lock.prepare("SELECT 1 FROM store_upgrades WHERE id = ?").get(opened)) {
      lock.exec("ROLLBACK");
      return { made: false, reason: "already_opened" };
    }
    const tables = sqlite.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() as { n: number };
    if (tables.n === 0) {
      record();
      return { made: false, reason: "new_installation" };
    }
    const size = sizeOrZero(dbPath) + sizeOrZero(`${dbPath}-wal`);
    const need = 2 * size + COPY_ROOM_MARGIN_BYTES;
    let free: number;
    try {
      free = (options.freeBytes ?? defaultFreeBytes)(dirname(dbPath));
    } catch (error) {
      log(`[store] no copy before the update of ${dbPath}: the free room of its disk can't be read (${(error as Error).message}); the update goes on`);
      record();
      return { made: false, reason: "failed" };
    }
    if (free < need) {
      log(`[store] no copy before the update of ${dbPath}: it needs ${need} bytes free (twice the file with its write-ahead file, plus 64 MiB), the disk has ${free}; the update goes on`);
      record();
      return { made: false, reason: "no_room" };
    }

    let created = false;
    const started = performance.now();
    try {
      removeLeftovers(dbPath, log);
      closeSync(openSync(partialPath, "wx", 0o600));
      created = true;
      sqlite.prepare("VACUUM INTO ?").run(partialPath);
      fsyncPath(partialPath, "r+");
      // Replaces a copy with this name: without the record it holds a state this version never changed, e.g. a file put back from it.
      renameSync(partialPath, finalPath);
      created = false;
      fsyncPath(dirname(dbPath), "r");
    } catch (error) {
      if (created) {
        try {
          unlinkSync(partialPath);
        } catch {
          // already gone
        }
      }
      log(`[store] no copy before the update of ${dbPath}: ${(error as Error).message}; the update goes on`);
      record();
      return { made: false, reason: "failed" };
    }
    const ms = Math.round(performance.now() - started);
    const bytes = sizeOrZero(finalPath);
    log(`[store] copy before the update: ${finalPath} (${bytes} bytes, ${ms} ms)`);
    record();
    removeExpiredCopies(dbPath, { keep: COPIES_KEPT, log, now: options.now });
    return { made: true, path: finalPath, bytes, ms };
  } finally {
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.close();
  }
}
