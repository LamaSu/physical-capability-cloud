/**
 * Offers that were stored before the outbound guard judged their source address: a sweep marks
 * one whose address the guard's rule refuses as unverified with the reason instead of cancelling
 * it, and every view of the offer shows that reason. An exact repeat of a stored offer gets the
 * stored offer before its address is judged. No event carries what a source answered.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import {
  _resetJobOffersStoreForTests, initJobOffersStore, type JobOffer, type SqliteDatabaseLike,
} from "../services/job-offers-store.js";
import { _setOutboundDepsForTests, type OutboundTransportResponse } from "../services/outbound-url-guard.js";

/** A resolver answer for a public host name; the stand-in transport never dials it. */
const STAND_IN_PUBLIC_ADDRESS = "93.184.216.34";
const POSTED_AT = "2026-06-19T00:00:00.000Z";
let mockNowMs = Date.parse(POSTED_AT);
const now = () => new Date(mockNowMs);
let app: FastifyInstance;
let written: Map<string, Record<string, unknown>>;
let sourceAnswer: OutboundTransportResponse;

function stored(id: string, sourceVerifyUrl: string, idempotencyKey: string | null = null): JobOffer {
  return {
    id, capabilityType: "TEST_capability", requirements: {}, requirementsValidated: false,
    serviceAreaGeofence: null, pricing: { amount: 1, currency: "USDC", model: "fixed" },
    deadlineIso: null, assuranceTier: null, evidenceRequirements: null, sourceVerifyUrl,
    requireHeartbeat: false, posterDid: null, posterKernelId: null, idempotencyKey,
    status: "open", postedAt: POSTED_AT, validUntil: "2026-06-19T02:00:00.000Z",
    claimedByKernelId: null, claimedAt: null, claimSignature: null,
    verified: true, lastVerifyAt: POSTED_AT, lastHeartbeatAt: null,
    deliveredAt: null, cancelledAt: null, expiredAt: null,
  } as JobOffer;
}

/** A database holding offers as an earlier store wrote them; it records what the store writes back. */
function STAND_IN_SQLITE(offers: JobOffer[]): SqliteDatabaseLike {
  return {
    prepare(sql: string) {
      return {
        all: () => (sql.startsWith("SELECT id, data FROM job_offers")
          ? offers.map((o) => ({ id: o.id, data: JSON.stringify(o) }))
          : []),
        run: (...params: unknown[]) => {
          if (sql.includes("INSERT INTO job_offers")) {
            written.set(params[0] as string, JSON.parse(params[3] as string) as Record<string, unknown>);
          }
          return {};
        },
        get: () => undefined,
      };
    },
  };
}

beforeEach(async () => {
  mockNowMs = Date.parse(POSTED_AT);
  written = new Map();
  sourceAnswer = { status: 200, headers: {}, bytesRead: 2, truncated: false, body: Buffer.from("{}") };
  _setOutboundDepsForTests({
    resolve: async () => [{ address: STAND_IN_PUBLIC_ADDRESS, family: 4 }],
    transport: async () => sourceAnswer,
  });
  _resetJobOffersStoreForTests();
  initJobOffersStore({
    now,
    sqlite: STAND_IN_SQLITE([
      stored("TEST_offer_loopback", "https://127.0.0.1/order", "TEST_key_loopback"),
      stored("TEST_offer_redirect", "https://TEST_source.example/moved"),
      stored("TEST_offer_gone", "https://TEST_source.example/gone"),
    ]),
  });
  app = Fastify({ logger: false });
  await app.register(jobOffersRoutes);
  await app.ready();
});

afterEach(async () => {
  _setOutboundDepsForTests(null);
  await app.close();
  _resetJobOffersStoreForTests();
});

async function view(id: string) {
  return (await app.inject({ method: "GET", url: `/api/job-offers/${id}` })).json() as {
    offer: JobOffer; events: Array<Record<string, unknown>>;
  };
}

describe("offers stored before the address rule", () => {
  it("are marked unverified with the reason by the first sweep, and none is cancelled for the address rule", async () => {
    const { getJobOffersStore } = await import("../services/job-offers-store.js");
    const store = getJobOffersStore();
    mockNowMs += 2 * 60 * 1000;
    // The redirect source answers 302, the other sources answer 200.
    _setOutboundDepsForTests({
      resolve: async () => [{ address: STAND_IN_PUBLIC_ADDRESS, family: 4 }],
      transport: async (req) => req.url.pathname === "/moved"
        ? { status: 302, headers: { location: "https://TEST_elsewhere.example/" }, bytesRead: 0, truncated: false }
        : sourceAnswer,
    });
    expect(await store.sweep()).toEqual({ expired: 0, reverified: 1, autoCancelled: 0 });

    const loopback = await view("TEST_offer_loopback");
    expect(loopback.offer.status).toBe("open");
    expect(loopback.offer.verified).toBe(false);
    expect(loopback.offer.unverifiedReason).toEqual({
      reason: "source_url_not_allowed", rule: "blocked_address", since: new Date(mockNowMs).toISOString(),
    });
    expect(loopback.events).toEqual([expect.objectContaining({ event: "source_unverified", verifyReason: "source_url_not_allowed", rule: "blocked_address" })]);
    expect(written.get("TEST_offer_loopback")).toMatchObject({ status: "open", unverifiedReason: { rule: "blocked_address" } });

    const redirect = await view("TEST_offer_redirect");
    expect(redirect.offer.status).toBe("open");
    expect(redirect.offer.unverifiedReason).toMatchObject({ reason: "verify_request_failed", rule: "redirect_not_followed" });
    expect(JSON.stringify(redirect)).not.toContain("TEST_elsewhere");

    expect((await view("TEST_offer_gone")).offer).toMatchObject({ status: "open", verified: true, unverifiedReason: null });

    // A later sweep with the same reason writes no second event.
    mockNowMs += 6 * 60 * 1000;
    await store.sweep();
    expect((await view("TEST_offer_loopback")).events).toHaveLength(1);
  });

  it("are still cancelled when the source itself says no, and the event carries no status of the source", async () => {
    const { getJobOffersStore } = await import("../services/job-offers-store.js");
    sourceAnswer = { status: 404, headers: {}, bytesRead: 13, truncated: false, body: Buffer.from("TEST_not_here") };
    mockNowMs += 2 * 60 * 1000;
    const counts = await getJobOffersStore().sweep();
    expect(counts.autoCancelled).toBe(2);
    const gone = await view("TEST_offer_gone");
    expect(gone.offer.status).toBe("cancelled");
    expect(gone.events).toEqual([{
      at: new Date(mockNowMs).toISOString(), event: "cancelled",
      reason: "source_verify_failed_after_post", verifyReason: "http_non_2xx", by: null,
    }]);
    expect(JSON.stringify(gone)).not.toContain("404");
    expect(JSON.stringify(gone)).not.toContain("TEST_not_here");
    // The loopback offer is refused by the address rule and stays open.
    expect((await view("TEST_offer_loopback")).offer.status).toBe("open");
  });

  it("returns the stored offer for an exact repeat before its address is judged", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/job-offers",
      payload: {
        capabilityType: "TEST_capability", requirements: {}, pricing: { amount: 1, currency: "USDC", model: "fixed" },
        sourceVerifyUrl: "https://127.0.0.1/order", idempotencyKey: "TEST_key_loopback",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, id: "TEST_offer_loopback", note: "already posted" });
    // A new offer with that address is refused.
    const fresh = await app.inject({
      method: "POST", url: "/api/job-offers",
      payload: {
        capabilityType: "TEST_capability", requirements: {}, pricing: { amount: 1, currency: "USDC", model: "fixed" },
        sourceVerifyUrl: "https://127.0.0.1/order", idempotencyKey: "TEST_key_new",
      },
    });
    expect(fresh.statusCode).toBe(400);
    expect(fresh.json()).toEqual({ error: "source_verify_url_not_allowed", reason: "blocked_address" });
  });
});
