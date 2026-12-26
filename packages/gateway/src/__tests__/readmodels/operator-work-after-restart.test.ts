/**
 * A finished offer that an operator's machine claimed is still on that operator's work page after
 * a second start over the same database file, with its events; another operator doesn't see it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorWorkDTO } from "@pcc/spec";
import type { SqliteDatabaseLike } from "../../services/job-offers-store.js";

const OPERATOR_A = "0x1111111111111111111111111111111111111111";
const OPERATOR_B = "0x2222222222222222222222222222222222222222";
const OFFER = "TEST-restart-delivered";

describe("GET /api/operator/work after a second start over the same file", () => {
  let app: FastifyInstance;
  const dir = mkdtempSync(join(tmpdir(), "pcc-work-restart-"));

  beforeAll(async () => {
    process.env.PCC_DB_PATH = join(dir, "pcc.db");
    const db = await import("../../db.js");
    const offers = await import("../../services/job-offers-store.js");
    // First start: seed (A runs kernel-nyc), record one finished offer claimed by kernel-nyc.
    db.closeStore();
    db.initStore({ seed: true });
    let client = (db.getStore().db as unknown as { $client: SqliteDatabaseLike }).$client;
    const at = "2026-06-19T00:01:00.000Z";
    const offer = {
      id: OFFER, capabilityType: "fdm", requirements: { title: "TEST finished" }, requirementsValidated: false,
      serviceAreaGeofence: null, pricing: { amount: 10, currency: "USDC", model: "fixed" },
      deadlineIso: null, assuranceTier: null, evidenceRequirements: null, sourceVerifyUrl: null,
      requireHeartbeat: false, posterDid: null, posterKernelId: null, idempotencyKey: null,
      status: "delivered", postedAt: "2026-06-19T00:00:00.000Z", validUntil: "2099-06-19T02:00:00.000Z",
      claimedByKernelId: "kernel-nyc", claimedAt: at, claimSignature: null,
      verified: true, lastVerifyAt: null, lastHeartbeatAt: null,
      deliveredAt: "2026-06-19T00:05:00.000Z", cancelledAt: null, expiredAt: null,
    };
    client.prepare("INSERT INTO job_offers (id, capability_type, status, data, posted_at, valid_until) VALUES (?, ?, ?, ?, ?, ?)")
      .run(OFFER, "fdm", "delivered", JSON.stringify(offer), offer.postedAt, offer.validUntil);
    client.prepare("INSERT INTO job_offer_events (offer_id, at, data) VALUES (?, ?, ?)")
      .run(OFFER, at, JSON.stringify({ type: "claimed", offerId: OFFER, at }));
    client.prepare("INSERT INTO job_offer_events (offer_id, at, data) VALUES (?, ?, ?)")
      .run(OFFER, "2026-06-19T00:07:00.000Z", JSON.stringify({ type: "delivered", offerId: OFFER, at: "2026-06-19T00:07:00.000Z" }));
    db.closeStore();
    // Second start over the same file.
    db.initStore({ seed: false });
    client = (db.getStore().db as unknown as { $client: SqliteDatabaseLike }).$client;
    offers._resetJobOffersStoreForTests();
    const store = offers.initJobOffersStore({ sqlite: client });
    expect(store.size()).toBe(0); // a start loads only offers that can still take a step

    const { operatorWorkRoutes } = await import("../../routes/operator-work.js");
    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const principal = req.headers["x-test-principal"];
      if (typeof principal === "string") {
        (req as any).operatorId = principal;
        req.provenWallet = principal.toLowerCase();
        req.provenWalletCarrier = "key";
      }
    });
    await app.register(operatorWorkRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    (await import("../../db.js")).closeStore();
    (await import("../../services/job-offers-store.js"))._resetJobOffersStoreForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (principal: string) =>
    app.inject({ method: "GET", url: "/api/operator/work", headers: { "x-test-principal": principal } });

  it("shows the operator whose machine claimed it the finished offer, with its events", async () => {
    const response = await get(OPERATOR_A);
    expect(response.statusCode).toBe(200);
    const item = response.json<OperatorWorkDTO>().items.find((i) => i.refs.offerId === OFFER);
    expect(item).toBeDefined();
    expect(item).toMatchObject({ phase: "reported_done", sourceStatus: "delivered", kernelId: "kernel-nyc", mine: true });
    expect(item!.changedAt).toBe("2026-06-19T00:07:00.000Z"); // read from its last event
  });

  it("doesn't show it to another operator", async () => {
    const response = await get(OPERATOR_B);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(OFFER);
  });
});
