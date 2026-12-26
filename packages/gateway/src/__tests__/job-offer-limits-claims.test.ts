/**
 * Offers have size and number limits, an offer that names its machine is claimed only for that
 * machine by its operator, a claim under a free name ends when nothing follows, and a start of
 * the server reads only offers that can still take a step. Every route of /api/job-offers is
 * walked with a stranger's wallet and with nobody signed in.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { schema } from "@pcc/store";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { initStore, getStore } from "../db.js";
import {
  initJobOffersStore, getJobOffersStore, _resetJobOffersStoreForTests,
  FREE_CLAIM_LAPSE_MS, MAX_OPEN_OFFERS_PER_POSTER, MAX_REQUIREMENTS_BYTES, OFFER_BODY_LIMIT_BYTES,
  type SqliteDatabaseLike,
} from "../services/job-offers-store.js";
import { produceJobOffersForRequest } from "../services/job-offer-producer.js";
import { identityDigest } from "../services/job-offer-event-rules.js";
import type { CapabilityRequest } from "@pcc/spec";

const TEST_POSTER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const TEST_OPERATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // local chain 31337, account 2
const TEST_KERNEL = "TEST-kernel-bound";

let mockNowMs = Date.parse("2026-06-19T00:00:00.000Z");
const now = () => new Date(mockNowMs);

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  const r = req as unknown as Record<string, unknown>;
  r.provenWallet = wallet;
  r.provenWalletVia = "siwe-session";
  r.provenWalletCarrier = "bearer-session";
  r.userId = wallet;
}

let app: FastifyInstance;
let sqlite: SqliteDatabaseLike;

const as = (wallet: string) => ({ "x-test-wallet": wallet });
const STRANGERS: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", as(TEST_STRANGER)],
  ["nobody signed in", {}],
];

const offerBody = (extra: Record<string, unknown> = {}) => ({
  capabilityType: "TEST.cap",
  requirements: { note: "TEST" },
  pricing: { amount: 10, currency: "USD", model: "fixed" },
  ...extra,
});

async function post(headers: Record<string, string>, extra: Record<string, unknown> = {}) {
  return app.inject({ method: "POST", url: "/api/job-offers", headers, payload: offerBody(extra) });
}

async function posted(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await post(as(TEST_POSTER), extra);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

const claim = (id: string, headers: Record<string, string>, kernelId: string) =>
  app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers, payload: { kernelId } });

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: false });
  sqlite = (getStore().db as unknown as { $client: SqliteDatabaseLike }).$client;
  const at = new Date().toISOString();
  getStore().db.insert(schema.shopKernels).values({
    id: TEST_KERNEL, name: "TEST kernel", operatorAddress: TEST_OPERATOR, location: { lat: 0, lng: 0 },
    physicalAddress: "TEST", maxAssuranceTier: 1, publicKey: "TEST-key", reputation: 0, totalJobsCompleted: 0,
    status: "online", registeredAt: at, lastHeartbeat: at, version: "1.0.0",
  } as never).run();
  app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(jobOffersRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  _resetJobOffersStoreForTests();
});

beforeEach(() => {
  mockNowMs = Date.parse("2026-06-19T00:00:00.000Z");
  sqlite.prepare("DELETE FROM job_offers").run();
  sqlite.prepare("DELETE FROM job_offer_events").run();
  _resetJobOffersStoreForTests();
  initJobOffersStore({ sqlite, now });
});

describe("sizes and numbers have limits", () => {
  it("refuses a create, a change and an event body over the body limit", async () => {
    const id = await posted();
    const big = "x".repeat(OFFER_BODY_LIMIT_BYTES + 1);
    // Outside requirements, so only the body limit answers.
    expect((await post(as(TEST_POSTER), { evidenceRequirements: { big } })).statusCode).toBe(413);
    expect((await app.inject({ method: "PATCH", url: `/api/job-offers/${id}`, headers: as(TEST_POSTER), payload: { pricing: { amount: 1, currency: "USD", model: "fixed", unit: big } } })).statusCode).toBe(413);
    expect(getJobOffersStore().get(id)!.pricing.amount).toBe(10);
    expect((await app.inject({ method: "POST", url: `/api/job-offers/${id}/events`, headers: as(TEST_POSTER), payload: { event: "note", note: big } })).statusCode).toBe(413);
  });

  it("refuses a claim body over the body limit, and the offer stays open", async () => {
    const id = await posted();
    const res = await app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(TEST_STRANGER), payload: { kernelId: "TEST-free", contact: "x".repeat(OFFER_BODY_LIMIT_BYTES + 1) } });
    expect(res.statusCode).toBe(413);
    expect(getJobOffersStore().get(id)!.status).toBe("open");
  });

  it("finds a poster's key stored before keys were kept per poster, and only for that poster", async () => {
    const id = await posted();
    sqlite.prepare("UPDATE job_offers SET idempotency_key = ? WHERE id = ?").run("TEST-older-key", id);
    const row = sqlite.prepare("SELECT data FROM job_offers WHERE id = ?").get(id) as { data: string };
    sqlite.prepare("UPDATE job_offers SET data = ?, status = 'cancelled' WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.data), idempotencyKey: "TEST-older-key", status: "cancelled" }), id);
    _resetJobOffersStoreForTests();
    initJobOffersStore({ sqlite, now });
    const other = await post(as(TEST_STRANGER), { idempotencyKey: "TEST-older-key" });
    expect(other.statusCode).toBe(201);
    expect(other.json().id).not.toBe(id);
    const repeat = await post(as(TEST_POSTER), { idempotencyKey: "TEST-older-key" });
    expect(repeat.statusCode, repeat.body).toBe(200);
    expect(repeat.json().id).toBe(id);
  });

  it("refuses changes that would grow requirements past the limit, and keeps the row and events small", async () => {
    const id = await posted();
    const chunk = "y".repeat(4 * 1024);
    const codes: number[] = [];
    for (let i = 0; i < 50; i++) {
      const res = await app.inject({ method: "PATCH", url: `/api/job-offers/${id}`, headers: as(TEST_POSTER), payload: { requirements: { [`k${i}`]: chunk } } });
      codes.push(res.statusCode);
    }
    expect(codes.filter((c) => c === 200).length).toBeLessThan(5);
    expect(codes.filter((c) => c === 413).length).toBeGreaterThan(45);
    const row = sqlite.prepare("SELECT data FROM job_offers WHERE id = ?").get(id) as { data: string };
    expect(Buffer.byteLength(JSON.stringify(JSON.parse(row.data).requirements))).toBeLessThanOrEqual(MAX_REQUIREMENTS_BYTES);
    const events = sqlite.prepare("SELECT data FROM job_offer_events WHERE offer_id = ?").all(id) as Array<{ data: string }>;
    for (const e of events) expect(Buffer.byteLength(e.data)).toBeLessThan(2 * 4 * 1024);
  });

  it("records in a change event only the change: the named keys before and after", async () => {
    const id = await posted({ requirements: { keep: "TEST-keep", moved: "TEST-old" } });
    const res = await app.inject({ method: "PATCH", url: `/api/job-offers/${id}`, headers: as(TEST_POSTER), payload: { requirements: { moved: "TEST-new", added: 1 } } });
    expect(res.statusCode).toBe(200);
    const patched = getJobOffersStore().getEvents(id).find((e) => e.event === "patched")!;
    expect(patched.before).toStrictEqual({ requirements: { moved: "TEST-old", added: null } });
    expect(patched.after).toStrictEqual({ requirements: { moved: "TEST-new", added: 1 } });
  });

  it("refuses a poster's next offer once it holds the most open offers, and counts nobody else's", async () => {
    for (let i = 0; i < MAX_OPEN_OFFERS_PER_POSTER; i++) await posted();
    const over = await post(as(TEST_POSTER));
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ error: "open_offer_limit", limit: MAX_OPEN_OFFERS_PER_POSTER });
    expect(over.body).not.toContain(TEST_POSTER);
    expect((await post(as(TEST_STRANGER))).statusCode).toBe(201);
  });

  it("counts toward the limit the offers its poster holds claimed or in progress, not delivered ones", async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_OFFERS_PER_POSTER; i++) ids.push(await posted());
    expect((await claim(ids[0]!, as(TEST_STRANGER), "TEST-free-a")).statusCode).toBe(200);
    expect((await claim(ids[1]!, as(TEST_STRANGER), "TEST-free-b")).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/job-offers/${ids[1]}/events`, headers: as(TEST_STRANGER), payload: { event: "in_progress" } })).statusCode).toBe(200);
    expect((await post(as(TEST_POSTER))).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/job-offers/${ids[1]}/events`, headers: as(TEST_STRANGER), payload: { event: "delivered" } })).statusCode).toBe(200);
    expect((await post(as(TEST_POSTER))).statusCode).toBe(201);
  });

  it("does not count the server's own offers against the poster they record", async () => {
    const at = now().toISOString();
    const data = {
      id: "TEST-server-counted", capabilityType: "TEST.cap", requirements: {}, requirementsValidated: false,
      serviceAreaGeofence: null, pricing: { amount: 1, currency: "USD", model: "fixed" }, deadlineIso: null,
      assuranceTier: null, evidenceRequirements: null, sourceVerifyUrl: null, requireHeartbeat: false,
      posterDid: TEST_POSTER, posterKernelId: null, idempotencyKey: "bridge:req-TEST:node-2", status: "open",
      postedAt: at, validUntil: new Date(mockNowMs + 3_600_000).toISOString(), claimedByKernelId: null,
      claimedAt: null, claimSignature: null, verified: false, lastVerifyAt: null, lastHeartbeatAt: null,
      deliveredAt: null, cancelledAt: null, expiredAt: null, _posterDigest: identityDigest("wallet:" + TEST_POSTER),
    };
    sqlite.prepare("INSERT INTO job_offers (id, capability_type, status, data, posted_at, poster_did, valid_until, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(data.id, data.capabilityType, data.status, JSON.stringify(data), at, data.posterDid, data.validUntil, data.idempotencyKey);
    _resetJobOffersStoreForTests();
    initJobOffersStore({ sqlite, now });
    for (let i = 0; i < MAX_OPEN_OFFERS_PER_POSTER; i++) await posted();
    expect((await post(as(TEST_POSTER))).statusCode).toBe(409);
  });

  it("counts an offer stored without a poster digest for nobody, also not for a caller who proved nothing", async () => {
    const at = now().toISOString();
    for (let i = 0; i < MAX_OPEN_OFFERS_PER_POSTER; i++) {
      const data = {
        id: `TEST-old-${i}`, capabilityType: "TEST.cap", requirements: {}, requirementsValidated: false,
        serviceAreaGeofence: null, pricing: { amount: 1, currency: "USD", model: "fixed" }, deadlineIso: null,
        assuranceTier: null, evidenceRequirements: null, sourceVerifyUrl: null, requireHeartbeat: false,
        posterDid: null, posterKernelId: null, idempotencyKey: null, status: "open",
        postedAt: at, validUntil: new Date(mockNowMs + 3_600_000).toISOString(), claimedByKernelId: null,
        claimedAt: null, claimSignature: null, verified: false, lastVerifyAt: null, lastHeartbeatAt: null,
        deliveredAt: null, cancelledAt: null, expiredAt: null,
      };
      sqlite.prepare("INSERT INTO job_offers (id, capability_type, status, data, posted_at, poster_did, valid_until, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(data.id, data.capabilityType, data.status, JSON.stringify(data), at, data.posterDid, data.validUntil, data.idempotencyKey);
    }
    _resetJobOffersStoreForTests();
    initJobOffersStore({ sqlite, now });
    const unproven = await getJobOffersStore().create(
      { capabilityType: "TEST.cap", requirements: {}, pricing: { amount: 1, currency: "USD", model: "fixed" }, posterDid: null },
      null,
    );
    expect(unproven.ok, JSON.stringify(unproven)).toBe(true);
    expect((await post(as(TEST_POSTER))).statusCode).toBe(201);
  });

  it("refuses a pricing amount that is no finite number", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/job-offers", headers: { ...as(TEST_POSTER), "content-type": "application/json" },
      payload: '{"capabilityType":"TEST.cap","requirements":{},"pricing":{"amount":1e400,"currency":"USD","model":"fixed"}}',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_pricing");
  });

  it("loads at a start only offers that can still take a step, and reads a finished one when named", async () => {
    const open = await posted();
    const cancelled = await posted({ idempotencyKey: "TEST-key-finished" });
    expect((await app.inject({ method: "DELETE", url: `/api/job-offers/${cancelled}`, headers: as(TEST_POSTER) })).statusCode).toBe(200);
    const held = await posted();
    const delivered = await posted();
    expect((await claim(held, as(TEST_STRANGER), "TEST-free-held")).statusCode).toBe(200);
    expect((await claim(delivered, as(TEST_STRANGER), "TEST-free-done")).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/job-offers/${delivered}/events`, headers: as(TEST_STRANGER), payload: { event: "delivered" } })).statusCode).toBe(200);
    _resetJobOffersStoreForTests();
    const restarted = initJobOffersStore({ sqlite, now });
    expect(restarted.size()).toBe(2);
    expect(restarted.listOpen({ capabilityType: "TEST.cap" }).map((o) => o.id)).toEqual([open]);
    expect((await app.inject({ method: "GET", url: `/api/job-offers/${delivered}` })).json().offer.status).toBe("delivered");
    expect(restarted.get(held)!.status).toBe("claimed");
    const read = await app.inject({ method: "GET", url: `/api/job-offers/${cancelled}` });
    expect(read.statusCode).toBe(200);
    expect(read.json().offer.status).toBe("cancelled");
    const repeat = await post(as(TEST_POSTER), { idempotencyKey: "TEST-key-finished" });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().id).toBe(cancelled);
  });
});

describe("an offer that names its machine", () => {
  const boundOffer = () => posted({ requirements: { matchedKernelId: TEST_KERNEL } });

  for (const [who, headers] of STRANGERS) {
    it(`is not claimed by ${who}, under its kernel or any other name, and stays open`, async () => {
      const id = await boundOffer();
      for (const kernelId of [TEST_KERNEL, "TEST-other-kernel", "TEST-unregistered"]) {
        const res = await claim(id, headers, kernelId);
        expect([401, 403], `${kernelId}: ${res.body}`).toContain(res.statusCode);
        expect(res.body).not.toContain(TEST_OPERATOR);
      }
      expect(getJobOffersStore().get(id)!.status).toBe("open");
    });
  }

  it("is not claimed by its operator under another id, and is claimed under its own", async () => {
    const id = await boundOffer();
    const other = await claim(id, as(TEST_OPERATOR), "TEST-unregistered");
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toBe("offer_bound_to_kernel");
    expect(getJobOffersStore().get(id)!.status).toBe("open");
    const own = await claim(id, as(TEST_OPERATOR), TEST_KERNEL);
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().offer.claimedByKernelId).toBe(TEST_KERNEL);
  });

  it("is refused by the store itself without the route's proof", async () => {
    const id = await boundOffer();
    const res = await getJobOffersStore().claim(id, { kernelId: TEST_KERNEL }, { identity: "wallet:" + TEST_STRANGER, wallet: TEST_STRANGER });
    expect(res).toEqual({ ok: false, reason: "kernel_not_named" });
    expect(getJobOffersStore().get(id)!.status).toBe("open");
  });

  it("produced for a request is claimed only for its matched kernel", async () => {
    const request = {
      id: "req-TEST-bound", title: "TEST", description: "TEST", budget: 10, currency: "USD",
      deadline: new Date(mockNowMs + 86_400_000).toISOString(), urgency: "standard", status: "published",
      capabilityDag: [{
        id: "node-1", requestId: "req-TEST-bound", name: "TEST", description: "TEST", capabilityType: "TEST.cap",
        category: "fabrication", dependencies: [], parallel: false, materials: [], estimatedCost: 10, estimatedHours: 1,
        status: "pending", evidenceRequirements: [], matchStatus: "matched", matchedCapabilityId: "cap-TEST", matchedKernelId: TEST_KERNEL,
      }],
      totalEstimatedCost: 10, totalEstimatedHours: 1, createdAt: now().toISOString(), updatedAt: now().toISOString(),
    } as unknown as CapabilityRequest;
    const produced = await produceJobOffersForRequest(request);
    const offerId = produced.created[0]!.offerId;
    expect((await claim(offerId, as(TEST_STRANGER), "TEST-unregistered")).statusCode).toBe(403);
    expect((await claim(offerId, as(TEST_STRANGER), TEST_KERNEL)).statusCode).toBe(403);
    expect(getJobOffersStore().get(offerId)!.status).toBe("open");
  });
});

describe("an offer that names no machine", () => {
  it("is not claimed under a registered kernel by a stranger", async () => {
    const id = await posted();
    const res = await claim(id, as(TEST_STRANGER), TEST_KERNEL);
    expect(res.statusCode).toBe(403);
    expect(getJobOffersStore().get(id)!.status).toBe("open");
  });

  it("is claimed under a free name, and opens again when nothing follows within the stated time", async () => {
    const id = await posted({ validUntil: new Date(mockNowMs + 10 * FREE_CLAIM_LAPSE_MS).toISOString() });
    expect((await claim(id, as(TEST_STRANGER), "TEST-free-name")).statusCode).toBe(200);
    mockNowMs += FREE_CLAIM_LAPSE_MS - 1000;
    expect((await claim(id, as(TEST_POSTER), "TEST-second")).statusCode).toBe(409);
    mockNowMs += 2000;
    const view = await app.inject({ method: "GET", url: `/api/job-offers/${id}` });
    expect(view.json().offer.status).toBe("open");
    const feed = await app.inject({ method: "GET", url: "/api/job-offers/open?capabilityType=TEST.cap" });
    expect(feed.json().offers.map((o: { id: string }) => o.id)).toContain(id);
    const second = await claim(id, as(TEST_POSTER), "TEST-second");
    expect(second.statusCode, second.body).toBe(200);
    expect(getJobOffersStore().getEvents(id).some((e) => e.event === "open" && e.reason === "claim_lapsed")).toBe(true);
    // The first claimer holds no role any more.
    const late = await app.inject({ method: "POST", url: `/api/job-offers/${id}/events`, headers: as(TEST_STRANGER), payload: { event: "delivered" } });
    expect(late.statusCode).toBe(403);
  });

  it("keeps a free-name claim while its claimer takes steps within the stated time, and the sweep reopens it after the last one", async () => {
    const kept = await posted({ validUntil: new Date(mockNowMs + 10 * FREE_CLAIM_LAPSE_MS).toISOString() });
    const lapsing = await posted({ validUntil: new Date(mockNowMs + 10 * FREE_CLAIM_LAPSE_MS).toISOString() });
    expect((await claim(kept, as(TEST_STRANGER), "TEST-free-a")).statusCode).toBe(200);
    expect((await claim(lapsing, as(TEST_STRANGER), "TEST-free-b")).statusCode).toBe(200);
    mockNowMs += FREE_CLAIM_LAPSE_MS / 2;
    expect((await app.inject({ method: "POST", url: `/api/job-offers/${kept}/events`, headers: as(TEST_STRANGER), payload: { event: "progress_update", note: "TEST" } })).statusCode).toBe(200);
    mockNowMs += FREE_CLAIM_LAPSE_MS / 2 + 1000;
    await getJobOffersStore().sweep();
    expect(getJobOffersStore().get(kept)!.status).toBe("claimed");
    expect(getJobOffersStore().get(lapsing)!.status).toBe("open");
    mockNowMs += FREE_CLAIM_LAPSE_MS / 2;
    await getJobOffersStore().sweep();
    expect(getJobOffersStore().get(kept)!.status).toBe("open");
  });

  it("claimed under the operator's own registered kernel does not lapse", async () => {
    const id = await posted({ validUntil: new Date(mockNowMs + 10 * FREE_CLAIM_LAPSE_MS).toISOString() });
    expect((await claim(id, as(TEST_OPERATOR), TEST_KERNEL)).statusCode).toBe(200);
    mockNowMs += FREE_CLAIM_LAPSE_MS + 1000;
    await getJobOffersStore().sweep();
    expect(getJobOffersStore().get(id)!.status).toBe("claimed");
  });
});

describe("a key chosen for repeating a call", () => {
  it("returns the server's own offer to the server's repeat, also when that offer records a poster", async () => {
    const at = now().toISOString();
    const data = {
      id: "TEST-server-offer", capabilityType: "TEST.cap", requirements: {}, requirementsValidated: false,
      serviceAreaGeofence: null, pricing: { amount: 1, currency: "USD", model: "fixed" }, deadlineIso: null,
      assuranceTier: null, evidenceRequirements: null, sourceVerifyUrl: null, requireHeartbeat: false,
      posterDid: TEST_POSTER, posterKernelId: null, idempotencyKey: "bridge:req-TEST:node-1", status: "open",
      postedAt: at, validUntil: new Date(mockNowMs + 3_600_000).toISOString(), claimedByKernelId: null,
      claimedAt: null, claimSignature: null, verified: false, lastVerifyAt: null, lastHeartbeatAt: null,
      deliveredAt: null, cancelledAt: null, expiredAt: null, _posterDigest: "a".repeat(64),
    };
    sqlite.prepare("INSERT INTO job_offers (id, capability_type, status, data, posted_at, poster_did, valid_until, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(data.id, data.capabilityType, data.status, JSON.stringify(data), at, data.posterDid, data.validUntil, data.idempotencyKey);
    _resetJobOffersStoreForTests();
    initJobOffersStore({ sqlite, now });
    const repeat = await getJobOffersStore().create({ capabilityType: "TEST.cap", requirements: {}, pricing: { amount: 1, currency: "USD", model: "fixed" }, idempotencyKey: "bridge:req-TEST:node-1" });
    expect(repeat).toMatchObject({ ok: true, created: false, offer: { id: "TEST-server-offer" } });
  });

  it("is stored under its poster, so the same key of two posters never meets", async () => {
    const a = await posted({ idempotencyKey: "TEST-shared" });
    const b = await post(as(TEST_STRANGER), { idempotencyKey: "TEST-shared" });
    expect(b.statusCode).toBe(201);
    expect(b.json().id).not.toBe(a);
    const columns = sqlite.prepare("SELECT idempotency_key FROM job_offers").all() as Array<{ idempotency_key: string }>;
    expect(new Set(columns.map((c) => c.idempotency_key)).size).toBe(2);
  });
});

describe("every route with a stranger's wallet and with nobody signed in", () => {
  for (const [who, headers] of STRANGERS) {
    it(`gives ${who} no poster or claimer power and no private field`, async () => {
      const id = await posted({ requirements: { note: "TEST" }, idempotencyKey: "TEST-private-key" });
      const reads = [
        await app.inject({ method: "GET", url: "/api/job-offers/healthz", headers }),
        await app.inject({ method: "GET", url: "/api/job-offers/open?capabilityType=TEST.cap", headers }),
        await app.inject({ method: "GET", url: `/api/job-offers/${id}`, headers }),
      ];
      for (const r of reads) {
        expect(r.statusCode).toBe(200);
        expect(r.body).not.toContain(TEST_POSTER);
        expect(r.body).not.toContain("TEST-private-key");
      }
      const writes = [
        await app.inject({ method: "PATCH", url: `/api/job-offers/${id}`, headers, payload: { pricing: { amount: 1, currency: "USD", model: "fixed" } } }),
        await app.inject({ method: "DELETE", url: `/api/job-offers/${id}`, headers }),
        await app.inject({ method: "POST", url: `/api/job-offers/${id}/heartbeat`, headers }),
        await app.inject({ method: "POST", url: `/api/job-offers/${id}/events`, headers, payload: { event: "cancelled" } }),
      ];
      for (const w of writes) expect([401, 403], w.body).toContain(w.statusCode);
      expect(getJobOffersStore().get(id)!.status).toBe("open");
      expect(getJobOffersStore().get(id)!.pricing.amount).toBe(10);
      const missing = await app.inject({ method: "GET", url: "/api/job-offers/TEST-missing", headers });
      expect(missing.statusCode).toBe(404);
    });
  }
});
