/**
 * After a start, the offers an operator's machines finished are read from their rows the first
 * time a machine is asked for, so the work page still lists them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initStore, closeStore, getStore } from "../db.js";
import { JobOffersStore, type JobOffer, type SqliteDatabaseLike } from "../services/job-offers-store.js";

type Db = SqliteDatabaseLike;
let client: Db;
beforeAll(() => {
  process.env.PCC_DB_PATH = ":memory:";
  closeStore();
  initStore({ seed: false });
  client = (getStore().db as unknown as { $client: Db }).$client;
});
afterAll(() => closeStore());

function offer(id: string, status: string, kernel: string, claimedAt: string): JobOffer {
  return {
    id, capabilityType: "TEST_capability", requirements: {}, requirementsValidated: false,
    serviceAreaGeofence: null, pricing: { amount: 1, currency: "USDC", model: "fixed" },
    deadlineIso: null, assuranceTier: null, evidenceRequirements: null, sourceVerifyUrl: null,
    requireHeartbeat: false, posterDid: null, posterKernelId: null, idempotencyKey: null,
    status, postedAt: "2026-06-19T00:00:00.000Z", validUntil: "2099-06-19T02:00:00.000Z",
    claimedByKernelId: kernel, claimedAt, claimSignature: null,
    verified: true, lastVerifyAt: null, lastHeartbeatAt: null,
    deliveredAt: null, cancelledAt: null, expiredAt: null,
  } as unknown as JobOffer;
}

async function dbFile(): Promise<Db> {
  client.prepare("DELETE FROM job_offers").run();
  client.prepare("DELETE FROM job_offer_events").run();
  return client;
}

function insert(db: Db, o: JobOffer, data = JSON.stringify(o)): void {
  db.prepare("INSERT INTO job_offers (id, capability_type, status, data, posted_at, valid_until) VALUES (?, ?, ?, ?, ?, ?)")
    .run(o.id, o.capabilityType, o.status, data, o.postedAt, o.validUntil);
  db.prepare("INSERT INTO job_offer_events (offer_id, at, data) VALUES (?, ?, ?)")
    .run(o.id, o.claimedAt ?? o.postedAt, JSON.stringify({ type: "claimed", offerId: o.id, at: o.claimedAt }));
}

/** Counts the queries that read claimed rows; can be told to fail them. */
function STAND_IN_COUNTING(db: Db, state: { reads: number; fail: boolean }): SqliteDatabaseLike {
  return {
    prepare(sql: string) {
      if (sql.includes("json_extract(data, '$.claimedByKernelId')")) {
        state.reads++;
        if (state.fail) throw new Error("TEST_read_failed");
      }
      return db.prepare(sql);
    },
  } as SqliteDatabaseLike;
}

describe("finished offers an operator's machines claimed, after a start", () => {
  it("lists the machine's finished offers with their events, newest claim first, nothing of another machine, one query", async () => {
    const db = await dbFile();
    insert(db, offer("TEST-a-delivered", "delivered", "TEST-kernel-a", "2026-06-19T00:01:00.000Z"));
    insert(db, offer("TEST-a-expired", "expired", "TEST-kernel-a", "2026-06-19T00:02:00.000Z"));
    insert(db, offer("TEST-a-cancelled", "cancelled", "TEST-kernel-a", "2026-06-19T00:03:00.000Z"));
    insert(db, offer("TEST-a-running", "in_progress", "TEST-kernel-a", "2026-06-19T00:04:00.000Z"));
    insert(db, offer("TEST-b-delivered", "delivered", "TEST-kernel-b", "2026-06-19T00:05:00.000Z"));
    const broken = offer("TEST-a-broken", "delivered", "TEST-kernel-a", "2026-06-19T00:06:00.000Z");
    insert(db, broken, "{not json");
    const state = { reads: 0, fail: false };
    const store = new JobOffersStore({ sqlite: STAND_IN_COUNTING(db, state) });
    const listed = store.listClaimedBy(new Set(["TEST-kernel-a"]));
    expect(listed.map((o) => o.id)).toEqual(["TEST-a-running", "TEST-a-cancelled", "TEST-a-expired", "TEST-a-delivered"]);
    for (const o of listed) expect(store.getEvents(o.id).length).toBeGreaterThan(0);
    expect(store.countByStatus("delivered")).toBe(1);
    expect(state.reads).toBe(1);
    store.listClaimedBy(new Set(["TEST-kernel-a"]));
    expect(state.reads).toBe(1);
  });

  it("never replaces an offer in memory with its row", async () => {
    const db = await dbFile();
    insert(db, offer("TEST-a-delivered", "delivered", "TEST-kernel-a", "2026-06-19T00:01:00.000Z"));
    const store = new JobOffersStore({ sqlite: db });
    expect(store.get("TEST-a-delivered")?.status).toBe("delivered");
    db.prepare("UPDATE job_offers SET data = ? WHERE id = ?")
      .run(JSON.stringify(offer("TEST-a-delivered", "cancelled", "TEST-kernel-a", "2026-06-19T00:01:00.000Z")), "TEST-a-delivered");
    expect(store.listClaimedBy(new Set(["TEST-kernel-a"]))[0].status).toBe("delivered");
  });

  it("a failing read throws, is not remembered, and the next call reads again", async () => {
    const db = await dbFile();
    insert(db, offer("TEST-a-delivered", "delivered", "TEST-kernel-a", "2026-06-19T00:01:00.000Z"));
    const state = { reads: 0, fail: true };
    const store = new JobOffersStore({ sqlite: STAND_IN_COUNTING(db, state) });
    expect(() => store.listClaimedBy(new Set(["TEST-kernel-a"]))).toThrow("TEST_read_failed");
    state.fail = false;
    expect(store.listClaimedBy(new Set(["TEST-kernel-a"])).map((o) => o.id)).toEqual(["TEST-a-delivered"]);
    expect(state.reads).toBe(2);
  });
});
