import type Database from "better-sqlite3";
import type { StoreDB } from "../connection.js";
import { endpointScopes } from "../schema/index.js";

/**
 * Scopes of a broad role (the gateway's self-service operator scope included), and "wallet-session",
 * which the gateway's scope checker matches for a signed-in wallet without a key (a key never holds
 * it). The read rows below accept them as well as their own narrow scope: these rows use ":name"
 * segments, which the scope checker matched as literal text until it learned route syntax, so every
 * key and every wallet session has always read these routes. Writes keep their narrow scopes only.
 */
const BROAD_READ_SCOPES = ["operator", "operator:basic", "requestor", "agent", "admin", "wallet-session"] as const;

const CONTRIBUTOR_ECONOMICS_SCOPES = [
  {
    id: "scope:contributors:register",
    method: "POST",
    routePattern: "/api/contributors",
    requiredScopes: ["contributor:write"],
    description: "Register a contributor profile (DB persistence; on-chain mint is separate).",
  },
  {
    id: "scope:contributors:list-by-address",
    method: "GET",
    routePattern: "/api/contributors/:address",
    requiredScopes: ["contributor:read", ...BROAD_READ_SCOPES],
    description: "List all profiles for a wallet address.",
  },
  {
    id: "scope:contributors:list-by-role",
    method: "GET",
    routePattern: "/api/contributors/by-role/:role",
    requiredScopes: ["contributor:read", ...BROAD_READ_SCOPES],
    description: "List all addresses holding a specific ContributorRole.",
  },
  {
    id: "scope:schedules:publish",
    method: "POST",
    routePattern: "/api/contributors/schedules",
    requiredScopes: ["schedule:publish"],
    description: "Publish a sealed RateSchedule (sha256-content-addressed, idempotent).",
  },
  {
    id: "scope:schedules:get",
    method: "GET",
    routePattern: "/api/contributors/schedules/:scheduleHash",
    requiredScopes: ["schedule:read", ...BROAD_READ_SCOPES],
    description: "Fetch a published RateSchedule by its content hash.",
  },
  {
    id: "scope:schedules:evaluate",
    method: "POST",
    routePattern: "/api/contributors/schedules/:scheduleHash/evaluate",
    requiredScopes: ["schedule:read", ...BROAD_READ_SCOPES],
    description:
      "Evaluate a RateSchedule at a given (now, jobValueCents?, jobsPerDay?, captureClass?) context.",
  },
  {
    id: "scope:training-manifests:set",
    method: "POST",
    routePattern: "/api/contributors/training-manifests",
    requiredScopes: ["training-manifest:write"],
    description:
      "Set/replace a Model IP's TrainingManifest (dataset weight map for recursive payout).",
  },
  {
    id: "scope:training-manifests:get",
    method: "GET",
    routePattern: "/api/contributors/training-manifests/:modelIpId",
    // contributor:read too: the contributor keys the quickstart issues read manifests through the published tools.
    requiredScopes: ["training-manifest:read", "contributor:read", ...BROAD_READ_SCOPES],
    description: "Fetch a Model IP's TrainingManifest.",
  },
] as const;

export function seedGovernance(db: StoreDB): void {
  for (const row of CONTRIBUTOR_ECONOMICS_SCOPES) {
    const values = {
      id: row.id,
      method: row.method,
      routePattern: row.routePattern,
      requiredScopes: [...row.requiredScopes] as string[],
      description: row.description,
    };
    // A row seeded before keeps its id; seeding again writes the corrected pattern and scopes.
    db.insert(endpointScopes)
      .values(values)
      .onConflictDoUpdate({
        target: endpointScopes.id,
        set: { method: values.method, routePattern: values.routePattern, requiredScopes: values.requiredScopes },
      })
      .run();
  }
}

/**
 * The read rows as the seed wrote them while ":name" segments were matched as literal text, so they
 * never applied. The write rows were written then as they are now; they stand here too, so every
 * row the earlier seed wrote is compared.
 */
const EARLIER_SEED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  "scope:contributors:register": ["contributor:write"],
  "scope:contributors:list-by-address": ["contributor:read"],
  "scope:contributors:list-by-role": ["contributor:read"],
  "scope:schedules:publish": ["schedule:publish"],
  "scope:schedules:get": ["schedule:read"],
  "scope:schedules:evaluate": ["schedule:read"],
  "scope:training-manifests:set": ["training-manifest:write"],
  "scope:training-manifests:get": ["training-manifest:read"],
};

/** The name under which the upgrade below is recorded as done in store_upgrades. */
export const GOVERNANCE_ROWS_UPGRADE = "endpoint-scopes-route-syntax-reads";

export interface GovernanceRowsUpgrade {
  /** False when store_upgrades already recorded it: nothing was read or written. */
  ran: boolean;
  /** Rows that still held what the earlier seed wrote and now hold the current seed's content. */
  updated: string[];
  /** Rows the earlier seed wrote whose content differs from it now (changed by hand); kept as they are. */
  keptChanged: string[];
}

/**
 * Once per database: a row of the earlier seed whose method, pattern, scopes and description are
 * still exactly what that seed wrote gets the current seed's content. A database that already has a
 * machine never runs the seed again (seedAll), so without this its old read rows would stay and,
 * now that route syntax matches, refuse the keys and wallet sessions that have always read those
 * routes. A row whose content differs was changed by hand: it stays, and its id is logged. A row
 * that is missing stays missing. On an empty table there is nothing to compare; the seed writes the
 * current rows.
 */
export function upgradeSeededGovernanceRows(sqlite: Database.Database): GovernanceRowsUpgrade {
  sqlite.exec("CREATE TABLE IF NOT EXISTS store_upgrades (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  return sqlite.transaction((): GovernanceRowsUpgrade => {
    if (sqlite.prepare("SELECT 1 FROM store_upgrades WHERE id = ?").get(GOVERNANCE_ROWS_UPGRADE)) {
      return { ran: false, updated: [], keptChanged: [] };
    }
    const read = sqlite.prepare(
      "SELECT method, route_pattern AS routePattern, required_scopes AS requiredScopes, description FROM endpoint_scopes WHERE id = ?",
    );
    const write = sqlite.prepare(
      "UPDATE endpoint_scopes SET method = ?, route_pattern = ?, required_scopes = ?, description = ? WHERE id = ?",
    );
    const updated: string[] = [];
    const keptChanged: string[] = [];
    for (const row of CONTRIBUTOR_ECONOMICS_SCOPES) {
      const earlierScopes = EARLIER_SEED_SCOPES[row.id];
      const stored = read.get(row.id) as
        | { method: string; routePattern: string; requiredScopes: string; description: string | null }
        | undefined;
      if (!earlierScopes || !stored) continue;
      const asSeeded =
        stored.method === row.method &&
        stored.routePattern === row.routePattern &&
        stored.requiredScopes === JSON.stringify(earlierScopes) &&
        stored.description === row.description;
      if (!asSeeded) {
        keptChanged.push(row.id);
        continue;
      }
      const current = JSON.stringify([...row.requiredScopes]);
      if (current === stored.requiredScopes) continue;
      write.run(row.method, row.routePattern, current, row.description, row.id);
      updated.push(row.id);
    }
    sqlite.prepare("INSERT INTO store_upgrades (id, applied_at) VALUES (?, ?)").run(GOVERNANCE_ROWS_UPGRADE, new Date().toISOString());
    if (updated.length > 0) console.log(`[store] endpoint_scopes rows upgraded to the current seed: ${updated.join(", ")}`);
    for (const id of keptChanged) {
      console.warn(`[store] endpoint_scopes row ${id} differs from what the earlier seed wrote; it was changed by hand and is kept as it is`);
    }
    return { ran: true, updated, keptChanged };
  }).immediate();
}
