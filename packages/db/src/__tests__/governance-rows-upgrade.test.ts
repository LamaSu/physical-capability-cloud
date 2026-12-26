/**
 * A database the previous public version made and seeded, opened by this version: the read rows of
 * the earlier seed (narrow scopes, ":name" patterns that never matched before) get the current
 * seed's content once; a row changed by hand stays and is logged.
 */
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createStore } from "../index.js";
import { GOVERNANCE_ROWS_UPGRADE, upgradeSeededGovernanceRows } from "../seed/governance.js";
import {
  PREVIOUS_VERSION_REF,
  makePreviousVersionDatabase,
  previousVersionAvailable,
  removePreviousVersion,
} from "./helpers/previous-version.js";

const available = previousVersionAvailable();
const READ_ROWS = [
  "scope:contributors:list-by-address",
  "scope:contributors:list-by-role",
  "scope:schedules:get",
  "scope:schedules:evaluate",
  "scope:training-manifests:get",
];
const WRITE_ROWS: Record<string, string[]> = {
  "scope:contributors:register": ["contributor:write"],
  "scope:schedules:publish": ["schedule:publish"],
  "scope:training-manifests:set": ["training-manifest:write"],
};

function rows(path: string): Map<string, { method: string; route_pattern: string; required_scopes: string; description: string }> {
  const sqlite = new Database(path, { readonly: true });
  try {
    const all = sqlite.prepare("SELECT * FROM endpoint_scopes").all() as Array<{ id: string; method: string; route_pattern: string; required_scopes: string; description: string }>;
    return new Map(all.map((r) => [r.id, r]));
  } finally {
    sqlite.close();
  }
}

/** The rows a fresh database of this version is seeded with. */
function currentSeedRows(): Map<string, string[]> {
  const store = createStore({ dbPath: ":memory:", seed: true });
  try {
    return new Map(store.repos.governance.findAllEndpointScopes().map((r) => [r.id, r.requiredScopes as string[]]));
  } finally {
    store.close();
  }
}

describe.skipIf(!available)(`governance rows of a database seeded by ${PREVIOUS_VERSION_REF || "PCC_PREVIOUS_VERSION_REF"} (skipped without that setting or where git history lacks the ref)`, () => {
  let work: string;
  let previous: string;
  let dbPath: string;

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "pcc-governance-upgrade-"));
    dbPath = join(work, "TEST_previous.sqlite");
    previous = makePreviousVersionDatabase(dbPath);
  }, 120_000);

  afterAll(() => {
    if (previous) removePreviousVersion(previous);
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("the previous version wrote narrow read rows and has machines, so seedAll is skipped", () => {
    const before = rows(dbPath);
    expect(JSON.parse(before.get("scope:contributors:list-by-address")!.required_scopes)).toEqual(["contributor:read"]);
    const sqlite = new Database(dbPath, { readonly: true });
    const kernels = (sqlite.prepare("SELECT COUNT(*) AS n FROM shop_kernels").get() as { n: number }).n;
    sqlite.close();
    expect(kernels).toBeGreaterThan(0);
  });

  it("opening it with this version gives every earlier-seed row the current seed's content, once; a hand-changed row stays and is logged", () => {
    // Two read rows (one in its scopes, one in its description alone) and one write row changed by hand before the upgrade.
    const sqlite = new Database(dbPath);
    sqlite.prepare("UPDATE endpoint_scopes SET required_scopes = ? WHERE id = ?").run(JSON.stringify(["TEST_hand_scope"]), "scope:schedules:get");
    sqlite.prepare("UPDATE endpoint_scopes SET description = ? WHERE id = ?").run("TEST_hand_description", "scope:contributors:register");
    sqlite.prepare("UPDATE endpoint_scopes SET description = ? WHERE id = ?").run("TEST_hand_read_description", "scope:contributors:list-by-role");
    sqlite.close();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      createStore({ dbPath, seed: true }).close();
      const warned = warn.mock.calls.map((c) => String(c[0]));
      expect(warned.filter((m) => m.includes("scope:schedules:get"))).toHaveLength(1);
      expect(warned.filter((m) => m.includes("scope:contributors:register"))).toHaveLength(1);
      expect(warned.filter((m) => m.includes("scope:contributors:list-by-role"))).toHaveLength(1);
      expect(warned.some((m) => m.includes("scope:contributors:list-by-address"))).toBe(false);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }

    const after = rows(dbPath);
    const seeded = currentSeedRows();
    for (const id of READ_ROWS.filter((r) => r !== "scope:schedules:get" && r !== "scope:contributors:list-by-role")) {
      expect(JSON.parse(after.get(id)!.required_scopes), id).toEqual(seeded.get(id));
    }
    expect(JSON.parse(after.get("scope:schedules:get")!.required_scopes)).toEqual(["TEST_hand_scope"]);
    expect(after.get("scope:contributors:register")!.description).toBe("TEST_hand_description");
    expect(JSON.parse(after.get("scope:contributors:list-by-role")!.required_scopes)).toEqual(["contributor:read"]);
    expect(after.get("scope:contributors:list-by-role")!.description).toBe("TEST_hand_read_description");
    for (const [id, scopes] of Object.entries(WRITE_ROWS)) {
      expect(JSON.parse(after.get(id)!.required_scopes), id).toEqual(scopes);
      expect(seeded.get(id), id).toEqual(scopes);
    }

    // Once: setting a row back to the earlier content by hand afterwards is not undone on the next start.
    const again = new Database(dbPath);
    again.prepare("UPDATE endpoint_scopes SET required_scopes = ? WHERE id = ?").run(JSON.stringify(["contributor:read"]), "scope:contributors:list-by-role");
    expect(again.prepare("SELECT id FROM store_upgrades").all()).toEqual([{ id: GOVERNANCE_ROWS_UPGRADE }]);
    expect(upgradeSeededGovernanceRows(again)).toEqual({ ran: false, updated: [], keptChanged: [] });
    again.close();
    createStore({ dbPath, seed: true }).close();
    expect(JSON.parse(rows(dbPath).get("scope:contributors:list-by-role")!.required_scopes)).toEqual(["contributor:read"]);
  });
});

describe("governance rows upgrade on a fresh database", () => {
  it("has nothing to compare and the seed writes the current rows", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE endpoint_scopes (id TEXT PRIMARY KEY, method TEXT NOT NULL, route_pattern TEXT NOT NULL, required_scopes TEXT NOT NULL, description TEXT)");
    expect(upgradeSeededGovernanceRows(sqlite)).toEqual({ ran: true, updated: [], keptChanged: [] });
    sqlite.close();
  });
});
