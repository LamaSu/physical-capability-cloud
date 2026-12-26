/**
 * A new offer's id belongs to the one who posted it: a repeat by somebody else is refused. An
 * idempotency key is looked up only among its poster's own keys: somebody else using the same key
 * gets an offer of their own. The keys the server gives its own offers can't be chosen. Walked
 * with the poster, a stranger's wallet and nobody signed in.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { initJobOffersStore, getJobOffersStore, _resetJobOffersStoreForTests } from "../services/job-offers-store.js";
import { produceJobOffersForRequest } from "../services/job-offer-producer.js";
import type { CapabilityRequest } from "@pcc/spec";

const TEST_POSTER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1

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

beforeAll(async () => {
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
  _resetJobOffersStoreForTests();
  initJobOffersStore({});
});

const offer = (extra: Record<string, unknown>) => ({
  capabilityType: "TEST.cap",
  requirements: { note: "TEST" },
  pricing: { amount: 10, currency: "USD", model: "fixed" },
  ...extra,
});

const post = (headers: Record<string, string>, extra: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/job-offers", headers, payload: offer(extra) });

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

describe("a new offer's chosen id and key", () => {
  for (const [who, headers] of callers) {
    it(`refuses ${who} repeating the poster's id, and changes nothing`, async () => {
      const first = await post({ "x-test-wallet": TEST_POSTER }, { id: "TEST-offer-1", idempotencyKey: "TEST-key-1" });
      expect(first.statusCode).toBe(201);
      const before = structuredClone(getJobOffersStore().get("TEST-offer-1"));
      const repeat = await post(headers, { id: "TEST-offer-1" });
      expect(repeat.statusCode).toBe(409);
      expect(repeat.json().error).toBe("offer_key_taken");
      expect(repeat.body).not.toContain(TEST_POSTER);
      expect(getJobOffersStore().get("TEST-offer-1")).toEqual(before);
      expect(getJobOffersStore().size()).toBe(1);
    });

    it(`gives ${who} using the poster's idempotency key an offer of its own, never the poster's`, async () => {
      const first = await post({ "x-test-wallet": TEST_POSTER }, { id: "TEST-offer-1", idempotencyKey: "TEST-key-1" });
      expect(first.statusCode).toBe(201);
      const before = structuredClone(getJobOffersStore().get("TEST-offer-1"));
      const repeat = await post(headers, { idempotencyKey: "TEST-key-1" });
      expect(repeat.statusCode, repeat.body).toBe(201);
      expect(repeat.json().id).not.toBe("TEST-offer-1");
      expect(repeat.body).not.toContain(TEST_POSTER);
      expect(getJobOffersStore().get("TEST-offer-1")).toEqual(before);
      // The poster's repeat still finds the poster's own offer.
      const own = await post({ "x-test-wallet": TEST_POSTER }, { idempotencyKey: "TEST-key-1" });
      expect(own.statusCode).toBe(200);
      expect(own.json().id).toBe("TEST-offer-1");
      expect(getJobOffersStore().size()).toBe(2);
    });

    it(`refuses ${who} choosing a key of the server's own offers`, async () => {
      const res = await post(headers, { idempotencyKey: "bridge:req-TEST:node-1" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("offer_key_reserved");
      expect(getJobOffersStore().size()).toBe(0);
    });
  }

  it("keeps a stranger's create that raced the poster's through source verification apart from the poster's", async () => {
    _resetJobOffersStoreForTests();
    const STAND_IN_slowVerify = async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: true as const, body: {} }; };
    initJobOffersStore({ verify: STAND_IN_slowVerify });
    const extra = { idempotencyKey: "TEST-key-race", sourceVerifyUrl: "https://source.example.com/TEST" };
    const [poster, stranger] = await Promise.all([
      post({ "x-test-wallet": TEST_POSTER }, extra),
      post({ "x-test-wallet": TEST_STRANGER }, extra),
    ]);
    expect(poster.statusCode).toBe(201);
    expect(stranger.statusCode).toBe(201);
    expect(stranger.json().id).not.toBe(poster.json().id);
    const patched = await app.inject({ method: "PATCH", url: `/api/job-offers/${poster.json().id}`, headers: { "x-test-wallet": TEST_STRANGER }, payload: { pricing: { amount: 1, currency: "USD", model: "fixed" } } });
    expect(patched.statusCode).toBe(403);
    expect(getJobOffersStore().size()).toBe(2);
  });

  it("returns the poster's own offer on the poster's repeat", async () => {
    await post({ "x-test-wallet": TEST_POSTER }, { idempotencyKey: "TEST-key-2" });
    const repeat = await post({ "x-test-wallet": TEST_POSTER }, { idempotencyKey: "TEST-key-2" });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().note).toBe("already posted");
  });

  it("returns an offer kept with no poster digest to the proven wallet it names as poster, and to nobody else", async () => {
    const kept = await getJobOffersStore().create(offer({ id: "TEST-offer-kept", posterDid: TEST_POSTER }) as never);
    expect(kept.ok).toBe(true);
    const own = await post({ "x-test-wallet": TEST_POSTER }, { id: "TEST-offer-kept" });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().note).toBe("already posted");
    const stranger = await post({ "x-test-wallet": TEST_STRANGER }, { id: "TEST-offer-kept" });
    expect(stranger.statusCode).toBe(409);
    expect(getJobOffersStore().size()).toBe(1);
  });

  it("gives the server's publish a fresh offer, never one a caller posted under its key", async () => {
    const request = {
      id: "req-TEST",
      title: "TEST",
      description: "TEST",
      budget: 10,
      currency: "USD",
      deadline: new Date(Date.now() + 86_400_000).toISOString(),
      urgency: "standard",
      status: "decomposed",
      capabilityDag: [{
        id: "node-1", requestId: "req-TEST", name: "TEST", description: "TEST", capabilityType: "TEST.cap",
        category: "fabrication", dependencies: [], parallel: false, materials: [],
        estimatedCost: 10, estimatedHours: 1, status: "pending", evidenceRequirements: [],
        matchStatus: "matched", matchedCapabilityId: "cap-TEST", matchedKernelId: "kernel-TEST",
      }],
      totalEstimatedCost: 10,
      totalEstimatedHours: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as CapabilityRequest;
    // A caller can't take the server's key through the route...
    expect((await post({ "x-test-wallet": TEST_STRANGER }, { idempotencyKey: "bridge:req-TEST:node-1" })).statusCode).toBe(400);
    // ...nor through the store directly...
    const direct = await getJobOffersStore().create(
      { capabilityType: "TEST.cap", requirements: {}, pricing: { amount: 1, currency: "USD", model: "fixed" }, idempotencyKey: "bridge:req-TEST:node-1" } as never,
      { identity: "wallet:" + TEST_STRANGER, wallet: TEST_STRANGER },
    );
    expect(direct).toMatchObject({ ok: false, reason: "offer_key_reserved" });
    // ...so the publish creates a fresh offer under it, posted by nobody.
    const result = await produceJobOffersForRequest(request);
    expect(result.alreadyExisted).toEqual([]);
    expect(result.created).toHaveLength(1);
  });
});
