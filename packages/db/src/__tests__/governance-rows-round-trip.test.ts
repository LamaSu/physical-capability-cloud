/**
 * Rights rows there and back: a row the owner set stays as they set it through a start of the previous version
 * and a start of this one again, and the upgrade's marker stands once. On a new database, what a row the owner
 * changes before the first machine exists meets at the next starts.
 */
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createStore } from "../index.js";
import { GOVERNANCE_ROWS_UPGRADE } from "../seed/governance.js";
import {
  PREVIOUS_VERSION_REF,
  makePreviousVersionDatabase,
  previousVersionAvailable,
  removePreviousVersion,
} from "./helpers/previous-version.js";

const ROW = "scope:schedules:get";
const OWNER_SCOPES = ["TEST_owner_scope"];

function scopesOf(path: string, id = ROW): string[] | undefined {
  const sqlite = new Database(path, { readonly: true });
  try {
    const row = sqlite.prepare("SELECT required_scopes FROM endpoint_scopes WHERE id = ?").get(id) as { required_scopes: string } | undefined;
    return row ? JSON.parse(row.required_scopes) : undefined;
  } finally {
    sqlite.close();
  }
}

function count(path: string, query: string, ...args: unknown[]): number {
  const sqlite = new Database(path, { readonly: true });
  try {
    return (sqlite.prepare(query).get(...args) as { n: number }).n;
  } finally {
    sqlite.close();
  }
}

function ownerSets(path: string, scopes: string[]) {
  const sqlite = new Database(path);
  try {
    sqlite.prepare("UPDATE endpoint_scopes SET required_scopes = ? WHERE id = ?").run(JSON.stringify(scopes), ROW);
  } finally {
    sqlite.close();
  }
}

function start(dbPath: string, seed: boolean) {
  createStore({ dbPath, seed }).close();
}

const quiet = () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
};
afterEach(() => vi.restoreAllMocks());

describe.skipIf(!previousVersionAvailable())(`rights rows through a start of ${PREVIOUS_VERSION_REF || "PCC_PREVIOUS_VERSION_REF"} and back (skipped without that setting or where git history lacks the ref)`, () => {
  let work: string;
  const extracted: string[] = [];

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "pcc-governance-round-trip-"));
  });

  afterAll(() => {
    for (const dir of extracted) removePreviousVersion(dir);
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("the owner's row stands as they set it, and the marker stands once", () => {
    const dbPath = join(work, "TEST_round_trip.sqlite");
    extracted.push(makePreviousVersionDatabase(dbPath));
    quiet();
    start(dbPath, true); // this version: the upgrade runs once
    ownerSets(dbPath, OWNER_SCOPES);
    extracted.push(makePreviousVersionDatabase(dbPath)); // the previous version starts over the same file
    expect(scopesOf(dbPath)).toEqual(OWNER_SCOPES);
    start(dbPath, true); // this version again
    expect(scopesOf(dbPath)).toEqual(OWNER_SCOPES);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM store_upgrades WHERE id = ?", GOVERNANCE_ROWS_UPGRADE)).toBe(1);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM store_upgrades")).toBe(1);
  }, 300_000);
});

describe("rights rows on a new, empty database", () => {
  let work: string;
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "pcc-governance-new-"));
  });
  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("without the seed: no rights row is written, the marker is set at the first start, and a row the owner adds stays", () => {
    const dbPath = join(work, "TEST_new_unseeded.sqlite");
    quiet();
    start(dbPath, false);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM endpoint_scopes")).toBe(0);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM shop_kernels")).toBe(0);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM store_upgrades WHERE id = ?", GOVERNANCE_ROWS_UPGRADE)).toBe(1);
    const sqlite = new Database(dbPath);
    sqlite.prepare("INSERT INTO endpoint_scopes (id, method, route_pattern, required_scopes, description) VALUES (?, ?, ?, ?, ?)")
      .run(ROW, "GET", "/api/contributors/schedules/:scheduleHash", JSON.stringify(OWNER_SCOPES), "TEST_owner_row");
    sqlite.close();
    start(dbPath, false);
    expect(scopesOf(dbPath)).toEqual(OWNER_SCOPES);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM store_upgrades")).toBe(1);
  });

  it("with the seed: a row the owner changes while no machine exists is written over by the next seeded start", () => {
    const dbPath = join(work, "TEST_new_seeded_late.sqlite");
    quiet();
    start(dbPath, false);
    const sqlite = new Database(dbPath);
    sqlite.prepare("INSERT INTO endpoint_scopes (id, method, route_pattern, required_scopes, description) VALUES (?, ?, ?, ?, ?)")
      .run(ROW, "GET", "/api/contributors/schedules/:scheduleHash", JSON.stringify(OWNER_SCOPES), "TEST_owner_row");
    sqlite.close();
    start(dbPath, true); // no machine yet, so the seed runs, and its rights rows replace the owner's
    expect(scopesOf(dbPath)).not.toEqual(OWNER_SCOPES);
    expect(scopesOf(dbPath)).toContain("schedule:read");
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM shop_kernels")).toBeGreaterThan(0);
  });

  it("with the seed: once the first start has seeded (and so made machines), a row the owner changes stays", () => {
    const dbPath = join(work, "TEST_new_seeded.sqlite");
    quiet();
    start(dbPath, true);
    ownerSets(dbPath, OWNER_SCOPES);
    start(dbPath, true);
    expect(scopesOf(dbPath)).toEqual(OWNER_SCOPES);
    expect(count(dbPath, "SELECT COUNT(*) AS n FROM store_upgrades")).toBe(1);
  });
});
