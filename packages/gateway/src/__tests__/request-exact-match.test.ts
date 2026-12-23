import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { schema } from "@pcc/store";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { requestRoutes } from "../routes/requests.js";
import { listingFacts } from "../services/request-matcher.js";

const { shopKernels, capabilities } = schema;
const CAP_250 = "cap-exact-250";
const CAP_200 = "cap-exact-200";
const CAP_150 = "cap-exact-150";
const KERNEL_250 = "kernel-exact-250";
const KERNEL_200 = "kernel-exact-200";
const KERNEL_150 = "kernel-exact-150";

const fact = (id: string) => ({ kind: "ref", ref: { kind: "fact", id } });
const millimeters = (value: number) => ({ kind: "literal", quantity: { value, unit: "mm" } });
const envelopeAtLeast = (value: number) => ({
  kind: "comparison", operator: "gte", left: fact("envelope-x"), right: millimeters(value),
});
const petgRequired = () => ({
  kind: "equals", left: fact("material:PETG"), right: { kind: "literal", value: true },
});
const buyerRequest = (predicates: unknown[] = [envelopeAtLeast(200)]) => ({
  id: "request-exact-synthetic", version: 1, predicates, repeatAllowed: false,
});
const offerIds = (offers: Array<{ offerId: string }>) => offers.map(({ offerId }) => offerId);

async function buildApp(): Promise<FastifyInstance> {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: false });
  const { db } = getStore();
  const now = new Date().toISOString();
  const kernels = [KERNEL_250, KERNEL_200, KERNEL_150].map((id) => ({
    id,
    name: `Synthetic shop ${id}`,
    operatorAddress: `${id}@synthetic.example`,
    physicalAddress: "Synthetic site",
    location: { lat: 0, lng: 0 },
    maxAssuranceTier: 2,
    publicKey: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    reputation: 0,
    totalJobsCompleted: 0,
    status: "online",
    registeredAt: now,
    lastHeartbeat: now,
    version: "0.1.0",
  }));
  db.insert(shopKernels).values(kernels).run();

  db.insert(capabilities).values([
    { id: CAP_250, kernelId: KERNEL_250, x: 250, materials: ["PLA", "PETG"] },
    { id: CAP_200, kernelId: KERNEL_200, x: 200, materials: ["PETG"] },
    { id: CAP_150, kernelId: KERNEL_150, x: 150, materials: ["PLA"] },
  ].map(({ id, kernelId, x, materials }) => ({
    id,
    kernelId,
    type: "fdm",
    name: `Synthetic FDM ${x}`,
    description: "Free text claiming calibration, PETG and a 1000 mm envelope is not a fact",
    materials,
    envelope: { x, y: 200, z: 200, unit: "mm" as const },
    assuranceTiers: [0, 1],
    pricing: { currency: "USDC", baseCost: "20", minimum: "20" },
    availability: {},
    location: { lat: 0, lng: 0 },
    queueDepth: 0,
    validUntil: new Date(Date.now() + 60_000).toISOString(),
  }))).run();

  const app = Fastify({ logger: false });
  await app.register(requestRoutes);
  await app.ready();
  return app;
}

function cloneListing(id: string, changes: Partial<typeof capabilities.$inferInsert> = {}): void {
  getRepos().capabilities.insert({
    ...getRepos().capabilities.findById(CAP_250)!, id, ...changes,
  });
}

describe("POST /api/requests/match with an exact buyer request", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp();
  });

  afterEach(async () => {
    if (app) await app.close();
    closeStore();
  });

  it("selects gte envelope matches in offer id order and hides contradicted listing ids", async () => {
    const before = Date.now();
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", request: buyerRequest() },
    });
    const after = Date.now();
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(offerIds(json.eligible)).toEqual([CAP_200, CAP_250]);
    expect(json.unresolved).toEqual([]);
    expect(json.excludedCount).toBe(1);
    expect(json.scope).toEqual({ capabilityType: "fdm", consideredCount: 3 });
    expect(Object.keys(json).sort()).toEqual([
      "asOf", "eligible", "excludedCount", "request", "scope", "unresolved",
    ]);
    expect(new Date(json.asOf).toISOString()).toBe(json.asOf);
    expect(Date.parse(json.asOf)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(json.asOf)).toBeLessThanOrEqual(after);
    expect(res.body).not.toContain(CAP_150);
    expect(res.body).not.toContain("Synthetic FDM");
    expect(res.body).not.toContain("pricing");
    expect(res.body).not.toContain("queueDepth");
  });

  it("leaves a missing PETG fact unresolved even when the description claims PETG", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", request: buyerRequest([petgRequired()]) },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(offerIds(json.eligible)).toEqual([CAP_200, CAP_250]);
    expect(json.unresolved).toEqual([expect.objectContaining({
      offerId: CAP_150,
      gaps: [expect.objectContaining({ predicateIndex: 0, reason: "fact-missing" })],
    })]);
    expect(json.excludedCount).toBe(0);
  });

  it("requires evidence on facts and leaves every otherwise matching listing unresolved", async () => {
    const request = { ...buyerRequest([envelopeAtLeast(100)]), requiredEvidence: ["calibration"] };
    const res = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", request },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.eligible).toEqual([]);
    expect(offerIds(json.unresolved)).toEqual([CAP_150, CAP_200, CAP_250]);
    for (const offer of json.unresolved) {
      expect(offer.gaps).toEqual([expect.objectContaining({
        predicateIndex: 0, reason: "evidence-missing", missingEvidence: ["calibration"],
      })]);
    }
    expect(json.excludedCount).toBe(0);
  });

  it("leaves an inch envelope unresolved rather than treating its value as millimeters", async () => {
    getRepos().capabilities.update(CAP_250, { envelope: { x: 250, y: 200, z: 200, unit: "in" } });
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", capabilityId: CAP_250, request: buyerRequest() },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.eligible).toEqual([]);
    expect(json.unresolved).toEqual([expect.objectContaining({
      offerId: CAP_250,
      gaps: [expect.objectContaining({ reason: "fact-missing" })],
    })]);
    expect(json.scope).toEqual({ capabilityType: "fdm", capabilityId: CAP_250, consideredCount: 1 });
  });

  it("includes both endpoints of an envelope range", async () => {
    const request = buyerRequest([{
      kind: "within-range", value: fact("envelope-x"),
      minimum: millimeters(150), maximum: millimeters(200),
    }]);
    const res = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", request },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(offerIds(json.eligible)).toEqual([CAP_150, CAP_200]);
    expect(json.unresolved).toEqual([]);
    expect(json.excludedCount).toBe(1);
    expect(res.body).not.toContain(CAP_250);
  });

  it("omits expired and tenant-scoped listings from results and consideredCount", async () => {
    const expiredId = "cap-exact-expired";
    const tenantId = "cap-exact-tenant";
    cloneListing(expiredId, { validUntil: new Date(Date.now() - 60_000).toISOString() });
    cloneListing(tenantId, { tenantId: "tenant-exact-private" });
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", request: buyerRequest([envelopeAtLeast(100)]) },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(offerIds(json.eligible)).toEqual([CAP_150, CAP_200, CAP_250]);
    expect(json.scope.consideredCount).toBe(3);
    expect(json.excludedCount).toBe(0);
    expect(res.body).not.toContain(expiredId);
    expect(res.body).not.toContain(tenantId);
  });

  it("echoes the exact request and reevaluates a new version with an added predicate", async () => {
    const requestV1 = buyerRequest([envelopeAtLeast(150)]);
    const first = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", request: requestV1 },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().request).toEqual(requestV1);
    expect(offerIds(first.json().eligible)).toEqual([CAP_150, CAP_200, CAP_250]);

    const requestV2 = { ...requestV1, version: 2, predicates: [...requestV1.predicates, petgRequired()] };
    const second = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", request: requestV2 },
    });
    expect(second.statusCode).toBe(200);
    const json = second.json();
    expect(json.request).toEqual(requestV2);
    expect(offerIds(json.eligible)).toEqual([CAP_200, CAP_250]);
    expect(json.unresolved).toEqual([expect.objectContaining({
      offerId: CAP_150,
      gaps: [expect.objectContaining({ predicateIndex: 1, reason: "fact-missing" })],
    })]);
  });

  it("orders by offer id despite different prices and queue depths", async () => {
    getRepos().capabilities.update(CAP_200, {
      queueDepth: 99, pricing: { currency: "USDC", baseCost: "999", minimum: "999" },
    });
    getRepos().capabilities.update(CAP_250, {
      queueDepth: 0, pricing: { currency: "USDC", baseCost: "1", minimum: "1" },
    });
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", request: buyerRequest() },
    });
    expect(res.statusCode).toBe(200);
    expect(offerIds(res.json().eligible)).toEqual([CAP_200, CAP_250]);
  });

  it("applies kernel scope before counting or selecting offers", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", kernelId: KERNEL_250, request: buyerRequest() },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(offerIds(json.eligible)).toEqual([CAP_250]);
    expect(json.scope).toEqual({ capabilityType: "fdm", kernelId: KERNEL_250, consideredCount: 1 });
  });

  it("rejects a request that omits repeatAllowed", async () => {
    const request = { id: "request-exact-invalid", version: 1, predicates: [envelopeAtLeast(200)] };
    const res = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", request },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "invalid_request" });
  });

  it("keeps the existing missing capabilityType error for an exact request", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { request: buyerRequest() },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bad_request", message: "capabilityType is required" });
  });

  it("returns empty lists and consideredCount zero when the type has no listings", async () => {
    const request = buyerRequest();
    const res = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "exact-no-such-type", request },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.request).toEqual(request);
    expect(json.scope).toEqual({ capabilityType: "exact-no-such-type", consideredCount: 0 });
    expect(json.eligible).toEqual([]);
    expect(json.unresolved).toEqual([]);
    expect(json.excludedCount).toBe(0);
  });

  it("returns the existing 404 for a pinned expired listing", async () => {
    getRepos().capabilities.update(CAP_250, { validUntil: new Date(Date.now() - 60_000).toISOString() });
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", capabilityId: CAP_250, request: buyerRequest() },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: "no_matching_listing", message: `Capability ${CAP_250} listing has expired`, matches: [], count: 0,
    });
  });

  it("returns the existing 404 for a pinned missing listing", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", capabilityId: "cap-exact-missing", request: buyerRequest() },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: "no_matching_listing", message: "No capability cap-exact-missing found", matches: [], count: 0,
    });
  });

  it("returns the existing 404 for a pinned listing with the wrong type", async () => {
    getRepos().capabilities.update(CAP_250, { type: "cnc" });
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", capabilityId: CAP_250, request: buyerRequest() },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: "no_matching_listing", message: `Capability ${CAP_250} is type "cnc", not "fdm"`, matches: [], count: 0,
    });
  });

  it("reports store unavailability distinctly", async () => {
    closeStore();
    const res = await app.inject({
      method: "POST", url: "/api/requests/match",
      payload: { capabilityType: "fdm", request: buyerRequest() },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "listing_store_unavailable" });
  });

  it("preserves the existing response shape when request is absent", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", capabilityId: CAP_200 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      matches: [{
        capabilityId: CAP_200, kernelId: KERNEL_200, capabilityType: "fdm", name: "Synthetic FDM 200",
        basePrice: "20.00", currency: "USDC", queueDepth: 0,
      }],
      count: 1,
    });
  });
});

describe("listingFacts", () => {
  it("projects only typed capability, material, and finite millimeter envelope facts without evidence", () => {
    const row = {
      id: "cap-exact-facts", kernelId: "kernel-exact-facts", type: "fdm", name: "PETG 1000 mm",
      description: "calibration complete; tolerance 0.01 mm; material ABS",
      materials: ["PLA", "PETG"],
      envelope: { x: 250, y: 200, z: 150, unit: "mm" },
      tolerances: { linear: "0.01 mm" },
      pricing: { currency: "USDC", baseCost: "7", minimum: "7" },
      queueDepth: 4,
    };
    const baseFacts = {
      "fact:capability-type": { value: "fdm" },
      "fact:material:PLA": { value: true },
      "fact:material:PETG": { value: true },
    };
    expect(listingFacts(row)).toEqual({
      ...baseFacts,
      "fact:envelope-x": { quantity: { value: 250, unit: "mm" } },
      "fact:envelope-y": { quantity: { value: 200, unit: "mm" } },
      "fact:envelope-z": { quantity: { value: 150, unit: "mm" } },
    });
    expect(listingFacts({ ...row, envelope: { ...row.envelope, unit: "in" } })).toEqual(baseFacts);
    expect(listingFacts({ ...row, envelope: { ...row.envelope, x: NaN } })).toEqual(baseFacts);
    expect(listingFacts({ ...row, envelope: { ...row.envelope, y: Infinity } })).toEqual(baseFacts);
    expect(listingFacts({ ...row, envelope: { ...row.envelope, z: -Infinity } })).toEqual(baseFacts);
  });
});
