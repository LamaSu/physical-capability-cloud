/**
 * The courier shim's bodies have the offer body limit, an offer that names its machine can't be
 * claimed through the shim, a free-name courier claim ends when nothing follows, and the demand
 * list has its limits. Every courier route and the demand route are walked with a stranger's
 * wallet and with nobody signed in.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { schema } from "@pcc/store";
import { initStore, getStore } from "../db.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import { bountyRoutes, _bountyServiceForTests, DEMAND_BODY_LIMIT_BYTES, DEMAND_TEXT_MAX, MAX_DEMAND_SIGNALS } from "../routes/bounty.js";
import { initCourierJobsStore, _resetCourierJobsStoreForTests } from "../services/courier-jobs-store.js";
import { getJobOffersStore, FREE_CLAIM_LAPSE_MS, OFFER_BODY_LIMIT_BYTES } from "../services/job-offers-store.js";

const TEST_POSTER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1

let mockNowMs = Date.parse("2026-06-19T00:00:00.000Z");
const now = () => new Date(mockNowMs);

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  const r = req as unknown as Record<string, unknown>;
  r.provenWallet = wallet;
  r.provenWalletVia = "siwe-session";
  r.userId = wallet;
}

const as = (wallet: string) => ({ "x-test-wallet": wallet });
const STRANGERS: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", as(TEST_STRANGER)],
  ["nobody signed in", {}],
];

let app: FastifyInstance;

const TEST_OPERATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // local chain 31337, account 2
const TEST_KERNEL = "TEST-kernel-registered";

beforeAll(async () => {
  // A claim reads the kernel registry to tell a registered kernel from a free name.
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: false });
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
  await app.register(courierJobsRoutes);
  await app.register(bountyRoutes);
  await app.ready();
});

afterAll(async () => { await app.close(); });

beforeEach(() => {
  mockNowMs = Date.parse("2026-06-19T00:00:00.000Z");
  _resetCourierJobsStoreForTests();
  initCourierJobsStore({ verify: async () => ({ ok: true }), now });
});

afterEach(() => { _resetCourierJobsStoreForTests(); });

const job = (deliveryId: string, extra: Record<string, unknown> = {}) => ({
  deliveryId,
  pickup: { name: "TEST shop", lat: 37.77, lng: -122.42 },
  dropoff: { name: "TEST door", lat: 37.78, lng: -122.4 },
  pickupReadyAt: new Date(mockNowMs + 4 * FREE_CLAIM_LAPSE_MS).toISOString(),
  feeUSD: 7,
  ...extra,
});

async function posted(deliveryId: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/courier-jobs", headers: as(TEST_POSTER), payload: job(deliveryId) });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

describe("courier jobs", () => {
  it("refuse a create, a change and an event over the body limit", async () => {
    const id = await posted("TEST-d-1");
    const big = "x".repeat(OFFER_BODY_LIMIT_BYTES + 1);
    expect((await app.inject({ method: "POST", url: "/api/courier-jobs", headers: as(TEST_POSTER), payload: job("TEST-d-2", { description: big }) })).statusCode).toBe(413);
    expect((await app.inject({ method: "POST", url: "/api/courier-jobs/jobs", headers: as(TEST_POSTER), payload: job("TEST-d-3", { description: big }) })).statusCode).toBe(413);
    expect((await app.inject({ method: "PATCH", url: `/api/courier-jobs/${id}`, headers: as(TEST_POSTER), payload: { description: big } })).statusCode).toBe(413);
    expect((await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/events`, headers: as(TEST_POSTER), payload: { event: "note", note: big } })).statusCode).toBe(413);
  });

  it("refuse claiming through the shim an offer that names its machine, which stays open", async () => {
    const created = await getJobOffersStore().create(
      { capabilityType: "courier.dispatch", requirements: { ...job("TEST-d-bound"), matchedKernelId: "TEST-kernel" }, pricing: { amount: 1, currency: "USD", model: "fixed" } },
      { identity: "wallet:" + TEST_POSTER, wallet: TEST_POSTER },
    );
    expect(created.ok).toBe(true);
    const id = (created as { offer: { id: string } }).offer.id;
    const res = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_STRANGER), payload: { driverAgent: "TEST-kernel" } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("offer_bound_to_kernel");
    expect(getJobOffersStore().get(id)!.status).toBe("open");
  });

  it("refuse a claim body over the body limit", async () => {
    const id = await posted("TEST-d-claim-big");
    const res = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_STRANGER), payload: { driverAgent: "TEST-driver", contact: "x".repeat(OFFER_BODY_LIMIT_BYTES + 1) } });
    expect(res.statusCode).toBe(413);
    expect(getJobOffersStore().get(id)!.status).toBe("open");
  });

  it("are not claimed under a registered kernel by a stranger, nor under an over-long name, and stay open", async () => {
    const id = await posted("TEST-d-kernel");
    const res = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_STRANGER), payload: { driverAgent: TEST_KERNEL } });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain(TEST_OPERATOR);
    const long = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_STRANGER), payload: { driverAgent: "x".repeat(257) } });
    expect(long.statusCode).toBe(400);
    expect(getJobOffersStore().get(id)!.status).toBe("open");
    const own = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_OPERATOR), payload: { driverAgent: TEST_KERNEL } });
    expect(own.statusCode, own.body).toBe(200);
  });

  it("claim through the shim only courier jobs; another offer answers as one that does not exist", async () => {
    const created = await getJobOffersStore().create(
      { capabilityType: "TEST.cap", requirements: {}, pricing: { amount: 1, currency: "USD", model: "fixed" } },
      { identity: "wallet:" + TEST_POSTER, wallet: TEST_POSTER },
    );
    const id = (created as { offer: { id: string } }).offer.id;
    const res = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_STRANGER), payload: { driverAgent: "TEST-driver" } });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("not_found");
    expect(getJobOffersStore().get(id)!.status).toBe("open");
  });

  it("open again when a driver's claim sees no step within the stated time after the parcel is ready", async () => {
    const id = await posted("TEST-d-lapse");
    // A job's default life ends half a stated time after the parcel is ready; this one lives longer, so it opens again.
    const longer = await app.inject({ method: "PATCH", url: `/api/courier-jobs/${id}`, headers: as(TEST_POSTER), payload: { validUntil: new Date(mockNowMs + 10 * FREE_CLAIM_LAPSE_MS).toISOString() } });
    expect(longer.statusCode, longer.body).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(TEST_STRANGER), payload: { driverAgent: "TEST-driver" } })).statusCode).toBe(200);
    // The parcel is ready four stated times after the claim: the claim holds until one stated time after that.
    mockNowMs += 5 * FREE_CLAIM_LAPSE_MS - 1000;
    const held = await app.inject({ method: "GET", url: "/api/courier-jobs/open" });
    expect(held.json().jobs.map((j: { id: string }) => j.id)).not.toContain(id);
    mockNowMs += 2000;
    const open = await app.inject({ method: "GET", url: "/api/courier-jobs/open" });
    expect(open.json().jobs.map((j: { id: string }) => j.id)).toContain(id);
  });

  for (const [who, headers] of STRANGERS) {
    it(`give ${who} no poster or driver power on any route`, async () => {
      const id = await posted(`TEST-d-walk-${who.length}`);
      for (const url of ["/api/courier-jobs/healthz", "/api/courier-jobs/open", `/api/courier-jobs/${id}`, "/api/courier-jobs/jobs/open", `/api/courier-jobs/jobs/${id}`]) {
        const r = await app.inject({ method: "GET", url, headers });
        expect(r.statusCode, url).toBe(200);
        expect(r.body, url).not.toContain(TEST_POSTER);
      }
      const writes = [
        await app.inject({ method: "PATCH", url: `/api/courier-jobs/${id}`, headers, payload: { feeUSD: 1 } }),
        await app.inject({ method: "DELETE", url: `/api/courier-jobs/${id}`, headers }),
        await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/heartbeat`, headers }),
        await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/events`, headers, payload: { event: "cancelled" } }),
      ];
      for (const w of writes) expect([401, 403], w.body).toContain(w.statusCode);
      expect(getJobOffersStore().get(id)!.status).toBe("open");
      expect(getJobOffersStore().get(id)!.pricing.amount).toBe(7);
      expect((await app.inject({ method: "GET", url: "/api/courier-jobs/TEST-missing", headers })).statusCode).toBe(404);
    });
  }
});

describe("the demand list", () => {
  const demand = (extra: Record<string, unknown> = {}) => ({ requesterId: "TEST-requester", capabilityType: "TEST.cap", description: "TEST need", ...extra });

  it("keeps the newest signals once full and goes on taking new ones from everybody", async () => {
    const service = _bountyServiceForTests();
    const first = service.submitDemand({ requesterId: "TEST-first", capabilityType: "TEST.first", description: "TEST", estimatedJobValue: 1, estimatedFrequency: "once", assuranceTier: 1 } as never);
    for (let i = service.getDemandSignals().length; i < MAX_DEMAND_SIGNALS; i++) {
      service.submitDemand({ requesterId: "TEST-fill", capabilityType: "TEST.fill", description: "TEST", estimatedJobValue: 1, estimatedFrequency: "once", assuranceTier: 1 } as never);
    }
    for (const [, headers] of STRANGERS) {
      expect((await app.inject({ method: "POST", url: "/api/bounty/demand", headers, payload: demand() })).statusCode).toBe(201);
    }
    const kept = service.getDemandSignals();
    expect(kept.length).toBe(MAX_DEMAND_SIGNALS);
    expect(kept.some((s) => s.id === first.id)).toBe(false);
  });

  for (const [who, headers] of STRANGERS) {
    it(`refuses ${who} a body, a text or a value over its limits`, async () => {
      expect((await app.inject({ method: "POST", url: "/api/bounty/demand", headers, payload: demand({ location: "x".repeat(DEMAND_BODY_LIMIT_BYTES) }) })).statusCode).toBe(413);
      const long = await app.inject({ method: "POST", url: "/api/bounty/demand", headers, payload: demand({ description: "x".repeat(DEMAND_TEXT_MAX + 1) }) });
      expect(long.statusCode).toBe(400);
      const value = await app.inject({ method: "POST", url: "/api/bounty/demand", headers: { ...headers, "content-type": "application/json" }, payload: '{"requesterId":"TEST","capabilityType":"TEST.cap","description":"TEST","estimatedJobValue":1e400}' });
      expect(value.statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/bounty/demand", headers, payload: demand() })).statusCode).toBe(201);
    });
  }
});
