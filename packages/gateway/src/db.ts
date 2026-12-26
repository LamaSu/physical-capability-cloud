/**
 * Gateway database singleton.
 *
 * Initializes a SQLite-backed store from @pcc/store and exposes
 * repository instances for all route handlers. The DB file path
 * comes from the PCC_DB_PATH environment variable (defaults to
 * ./data/pcc.sqlite). Set PCC_DB_PATH=":memory:" for ephemeral use.
 *
 * DB path priority:
 *   1. DATABASE_URL env var (explicit override)
 *   2. RAILWAY_VOLUME_MOUNT_PATH + "/pcc.db" (persistent Railway volume)
 *   3. PCC_DB_PATH env var (legacy, default "./data/pcc.sqlite")
 *
 * Call `initStore()` once at startup; after that every route can
 * import `getRepos()` / `getStore()` synchronously.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createStore, removeExpiredCopies, type Store, type IRepositories } from "@pcc/store";
import { readBuildInfo } from "./build-info.js";
import { applyWildcardKeyMigrationFromEnv } from "./services/wildcard-key-migration.js";

let _store: Store | undefined;
let _dailyCopyCheck: ReturnType<typeof setInterval> | undefined;

/** Copies before an update older than 30 days go at each start (createStore) and once a day while the server runs. */
export const COPY_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Initializes the database, runs migrations, and optionally seeds.
 * Safe to call multiple times — subsequent calls are no-ops.
 */
export function initStore(options?: { seed?: boolean }): Store {
  if (_store) return _store;

  // Prefer explicit DATABASE_URL, then Railway volume mount, then local path
  const dbPath = process.env.DATABASE_URL
    ?? (process.env.RAILWAY_VOLUME_MOUNT_PATH
      ? `${process.env.RAILWAY_VOLUME_MOUNT_PATH}/pcc.db`
      : (process.env.PCC_DB_PATH ?? "./data/pcc.sqlite"));

  // Ensure the parent directory exists when using a file path (not :memory:)
  if (dbPath !== ":memory:") {
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
    } catch {
      // directory may already exist
    }
  }

  _store = createStore({
    dbPath,
    seed: options?.seed ?? true,
    // The commit recorded in the image; null (commitSource "unknown") makes no copy.
    version: { commit: readBuildInfo().commit },
  });
  if (dbPath !== ":memory:") {
    _dailyCopyCheck = setInterval(() => removeExpiredCopies(dbPath), COPY_CHECK_INTERVAL_MS);
    _dailyCopyCheck.unref();
  }
  try {
    applyWildcardKeyMigrationFromEnv(_store);
  } catch (error) {
    closeStore();
    throw error;
  }

  console.log(`[db] Store initialised (${dbPath === ":memory:" ? "in-memory" : dbPath})`);
  return _store;
}

/**
 * Returns the repository collection. Throws if initStore() hasn't been called.
 */
export function getRepos(): IRepositories {
  if (!_store) throw new Error("[db] Store not initialised — call initStore() first");
  return _store.repos as unknown as IRepositories;
}

/**
 * Returns the full Store (db + repos + close). Throws if not initialised.
 */
export function getStore(): Store {
  if (!_store) throw new Error("[db] Store not initialised — call initStore() first");
  return _store;
}

/**
 * Closes the underlying SQLite connection. Used in graceful shutdown.
 */
export function closeStore(): void {
  if (_dailyCopyCheck) clearInterval(_dailyCopyCheck);
  _dailyCopyCheck = undefined;
  if (_store) {
    _store.close();
    _store = undefined;
    console.log("[db] Store closed");
  }
}
