import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../db.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { requestRoutes } from "../routes/requests.js";

const CAP_250 = "cap-exact-250";
const CAP_200 = "cap-exact-200";
const CAP_150 = "cap-exact-150";
const KERNEL_250 = "kernel-exact-250";
const KERNEL_200 = "kernel-exact-200";
const KERNEL_150 = "kernel-exact-150";
const LISTING_NAMES = ["Exact 250 printer", "Exact 200 printer", "Exact 150 printer"];
const fact = (id: string) => ({ kind: "ref", ref: { kind: "fact", id } });
const quantity = (value: number) => ({ kind: "literal", quantity: { value, unit: "mm" } });
const gte = (value: number, axis = "x") => ({
  kind: "comparison", operator: "gte", left: fact(`envelope-${axis}`), right: quantity(value),
});
const exists = (id: string) => ({ kind: "exists", subject: { kind: "fact", id } });
const equals = (id: string, value: string | boolean) => ({
  kind: "equals", left: fact(id), right: { kind: "literal", value },
});
const buyerRequest = (predicates: unknown[] = [gte(200)], overrides: Record<string, unknown> = {}) => ({
  id: "buyer-exact-request", version: 1, predicates, repeatAllowed: false, ...overrides,
});
const offerIds = (rows: { offerId: string }[]) => rows.map((row) => row.offerId);
const sortedOfferIds = (rows: { offerId: string }[]) => offerIds(rows).sort();
type CapabilityInsert = Parameters<ReturnType<typeof getRepos>["capabilities"]["insert"]>[0];

function addListing(id: string, changes: Partial<CapabilityInsert> = {}): void {
  getRepos().capabilities.insert({ ...getRepos().capabilities.findById(CAP_250)!, ...changes, id });
}

function expectedOrder(asOf: string, request: unknown, ids: string[]): string[] {
  const key = (id: string) => createHash("sha256").update(`${asOf}\n${JSON.stringify(request)}\n${id}`).digest("hex");
  return [...ids].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
}

describe("POST /api/requests/match exact buyer requests", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("DATABASE_URL", "");
    delete process.env.DATABASE_URL;
    vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", "");
    delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    closeStore();
    initStore({ seed: false });
    const now = new Date().toISOString();
    const repos = getRepos();
    for (const [index, size] of [250, 200, 150].entries()) {
      const kernelId = `kernel-exact-${size}`;
      repos.kernels.insert({
        id: kernelId,
        name: `Synthetic kernel ${size}`,
        operatorAddress: `operator-${size}@manufacturing.example`,
        location: { lat: 0, lng: 0 },
        physicalAddress: `${size} Test Way, manufacturing.example`,
        maxAssuranceTier: 0,
        publicKey: `synthetic-key-${size}`,
        status: "online",
        registeredAt: now,
        lastHeartbeat: now,
        version: "0.1.0",
      });
      repos.capabilities.insert({
        id: `cap-exact-${size}`,
        kernelId,
        type: "fdm",
        name: LISTING_NAMES[index]!,
        description: size === 150 ? "This description claims PETG support" : "Synthetic test listing",
        materials: size === 150 ? ["PLA"] : ["PLA", "PETG"],
        envelope: { x: size, y: 200, z: 200, unit: "mm" },
        assuranceTiers: [0],
        pricing: { currency: "USDC", baseCost: String(size / 10), minimum: "1" },
        availability: {},
        location: { lat: 0, lng: 0 },
        queueDepth: index,
      });
    }
    app = Fastify({ logger: false });
    await app.register(requestRoutes);
    await app.ready();
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      vi.restoreAllMocks();
      closeStore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  function match(request: unknown = buyerRequest(), scope: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm", ...scope, request },
    });
  }

  it("selects every listing meeting gte 200 mm and discloses no excluded identity or commercial fields", async () => {
    const request = buyerRequest();
    const response = await match(request);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(["asOf", "eligible", "excludedCount", "request", "scope", "unresolved"]);
    expect(body.request).toEqual(request);
    expect(Number.isFinite(Date.parse(body.asOf))).toBe(true);
    expect(body.scope).toEqual({ capabilityType: "fdm", consideredCount: 3 });
    expect(sortedOfferIds(body.eligible)).toEqual([CAP_200, CAP_250]);
    expect(body.unresolved).toEqual([]);
    expect(body.excludedCount).toBe(1);
    expect(response.body).not.toContain(CAP_150);
    for (const text of [...LISTING_NAMES, "pricing", "queueDepth"]) expect(response.body).not.toContain(text);
    for (const row of body.eligible) expect(Object.keys(row).sort()).toEqual(["offerId", "results"]);
  });

  it("uses typed materials and leaves a description-only PETG claim unresolved", async () => {
    const response = await match(buyerRequest([equals("material:PETG", true)]));
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(sortedOfferIds(body.eligible)).toEqual([CAP_200, CAP_250]);
    expect(body.unresolved).toEqual([{
      offerId: CAP_150,
      gaps: [{ predicateIndex: 0, factKeys: ["fact:material:PETG"], reason: "fact-missing" }],
    }]);
    expect(body.excludedCount).toBe(0);
  });

  it("claims no calibration evidence for any listing", async () => {
    const response = await match(buyerRequest([exists("capability-type")], { requiredEvidence: ["calibration"] }));
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.eligible).toEqual([]);
    expect(sortedOfferIds(body.unresolved)).toEqual([CAP_150, CAP_200, CAP_250]);
    expect(body.excludedCount).toBe(0);
    for (const row of body.unresolved) {
      expect(row.gaps).toEqual([{
        predicateIndex: 0, factKeys: ["fact:capability-type"], reason: "evidence-missing", missingEvidence: ["calibration"],
      }]);
    }
    expect(offerIds(body.unresolved)).toEqual(expectedOrder(body.asOf, body.request, [CAP_150, CAP_200, CAP_250]));
  });

  it("keeps an inch envelope unresolved when its listing is pinned", async () => {
    getRepos().capabilities.update(CAP_250, { envelope: { x: 10, y: 10, z: 10, unit: "in" } });
    const response = await match(buyerRequest(), { capabilityId: CAP_250 });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.scope).toEqual({ capabilityType: "fdm", capabilityId: CAP_250, consideredCount: 1 });
    expect(body.eligible).toEqual([]);
    expect(body.unresolved).toEqual([{
      offerId: CAP_250,
      gaps: [{ predicateIndex: 0, factKeys: ["fact:envelope-x"], reason: "fact-missing" }],
    }]);
    expect(body.excludedCount).toBe(0);
  });

  it("includes both endpoints of an inclusive 150..200 mm range", async () => {
    const response = await match(buyerRequest([{
      kind: "within-range", value: fact("envelope-x"), minimum: quantity(150), maximum: quantity(200),
    }]));
    expect(response.statusCode).toBe(200);
    expect(sortedOfferIds(response.json().eligible)).toEqual([CAP_150, CAP_200]);
    expect(response.json().excludedCount).toBe(1);
  });

  it("projects capability type and all three millimetre axes as typed facts", async () => {
    const response = await match(buyerRequest([
      equals("capability-type", "fdm"), equals("material:PLA", true), gte(100), gte(200, "y"), gte(200, "z"),
    ]));
    expect(response.statusCode).toBe(200);
    expect(sortedOfferIds(response.json().eligible)).toEqual([CAP_150, CAP_200, CAP_250]);
    expect(response.json().unresolved).toEqual([]);
  });

  it.each(["name", "description", "price", "pricing", "queue", "queueDepth"])("does not turn %s into a fact", async (field) => {
    const response = await match(buyerRequest([exists(field)]));
    expect(response.statusCode).toBe(200);
    expect(response.json().eligible).toEqual([]);
    expect(response.json().unresolved).toHaveLength(3);
    for (const row of response.json().unresolved) expect(row.gaps[0].reason).toBe("fact-missing");
  });

  it.each([null, "200", Number.NaN, Number.POSITIVE_INFINITY])("omits all envelope facts when one axis is not finite: %s", async (y) => {
    getRepos().capabilities.update(CAP_250, { envelope: { x: 250, y, z: 200, unit: "mm" } as any });
    const response = await match(buyerRequest([gte(200)]), { capabilityId: CAP_250 });
    expect(response.statusCode).toBe(200);
    expect(response.json().eligible).toEqual([]);
    expect(response.json().unresolved[0].gaps[0].reason).toBe("fact-missing");
  });

  it("does not coerce a non-string material into a fact", async () => {
    getRepos().capabilities.update(CAP_250, { materials: [42] as any });
    const response = await match(buyerRequest([exists("material:42")]), { capabilityId: CAP_250 });
    expect(response.statusCode).toBe(200);
    expect(response.json().eligible).toEqual([]);
    expect(response.json().unresolved[0].gaps[0].reason).toBe("fact-missing");
  });

  it("omits expired and tenant listings from all lists and counts", async () => {
    addListing("cap-exact-expired", { validUntil: new Date(Date.now() - 1000).toISOString() });
    addListing("cap-exact-tenant", { tenantId: "tenant-exact" });
    addListing("cap-exact-empty-tenant", { tenantId: "" });
    const response = await match(buyerRequest([gte(100)]));
    expect(response.statusCode).toBe(200);
    expect(response.json().scope.consideredCount).toBe(3);
    expect(sortedOfferIds(response.json().eligible)).toEqual([CAP_150, CAP_200, CAP_250]);
    expect(response.json().unresolved).toEqual([]);
    expect(response.json().excludedCount).toBe(0);
    for (const id of ["cap-exact-expired", "cap-exact-tenant", "cap-exact-empty-tenant"]) expect(response.body).not.toContain(id);
  });

  it("re-evaluates added predicates in version 2 and echoes each exact request", async () => {
    const firstRequest = buyerRequest([gte(150)]);
    const first = await match(firstRequest);
    expect(first.statusCode).toBe(200);
    expect(first.json().request).toEqual(firstRequest);
    expect(first.json().eligible).toHaveLength(3);
    const secondRequest = buyerRequest([gte(150), gte(250)], { version: 2, requiredEvidence: [] });
    const second = await match(secondRequest);
    expect(second.statusCode).toBe(200);
    expect(second.json().request).toEqual(secondRequest);
    expect(offerIds(second.json().eligible)).toEqual([CAP_250]);
    expect(second.json().excludedCount).toBe(2);
  });

  it("orders by request/asOf hash without rewarding a low id, price, or queue", async () => {
    const extraId = "aaa-exact-order-control";
    addListing(extraId, { pricing: { currency: "USDC", baseCost: "999", minimum: "1" }, queueDepth: 99 });
    const request = buyerRequest([gte(100)]);
    const allIds = [CAP_150, CAP_200, CAP_250, extraId];
    const firstIds: string[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const time of ["2030-01-01T00:00:00.000Z", "2030-01-01T00:01:00.000Z", "2030-01-01T00:02:00.000Z"]) {
      vi.setSystemTime(new Date(time));
      getRepos().capabilities.update(extraId, { pricing: { currency: "USDC", baseCost: "999", minimum: "1" }, queueDepth: 99 });
      const before = await match(request);
      expect(before.statusCode).toBe(200);
      const body = before.json();
      expect(body.asOf).toBe(time);
      const order = offerIds(body.eligible);
      expect(order).toEqual(expectedOrder(body.asOf, body.request, allIds));
      firstIds.push(order[0]!);
      getRepos().capabilities.update(extraId, { pricing: { currency: "USDC", baseCost: "0", minimum: "0" }, queueDepth: 0 });
      const after = await match(request);
      expect(after.statusCode).toBe(200);
      expect(after.json()).toEqual(body);
    }
    expect(firstIds.some((id) => id !== extraId)).toBe(true);
  });

  it("applies kernel scope before counting or excluding", async () => {
    const response = await match(buyerRequest(), { kernelId: KERNEL_150 });
    expect(response.statusCode).toBe(200);
    expect(response.json().scope).toEqual({ capabilityType: "fdm", kernelId: KERNEL_150, consideredCount: 1 });
    expect(response.json().eligible).toEqual([]);
    expect(response.json().unresolved).toEqual([]);
    expect(response.json().excludedCount).toBe(1);
    const pinned = await match(buyerRequest(), { capabilityId: CAP_250, kernelId: KERNEL_250 });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json().scope).toEqual({ capabilityType: "fdm", capabilityId: CAP_250, kernelId: KERNEL_250, consideredCount: 1 });
  });

  it("accepts exactly 32 predicates and 16 evidence entries", async () => {
    const response = await match(buyerRequest(Array.from({ length: 32 }, () => exists("capability-type")), {
      requiredEvidence: Array.from({ length: 16 }, (_, index) => `evidence-${index}`),
    }));
    expect(response.statusCode).toBe(200);
    expect(response.json().scope.consideredCount).toBe(3);
  });

  it.each([
    ["33 predicates", () => buyerRequest(Array.from({ length: 33 }, () => exists("capability-type")))],
    ["17 evidence entries", () => buyerRequest(undefined, { requiredEvidence: Array.from({ length: 17 }, (_, i) => `evidence-${i}`) })],
    ["257-character evidence", () => buyerRequest(undefined, { requiredEvidence: ["e".repeat(257)] })],
    ["257-character request id", () => buyerRequest(undefined, { id: "r".repeat(257) })],
    ["257-character nested predicate ref", () => buyerRequest([exists("f".repeat(257))])],
    ["257-character unrecognized nested value", () => buyerRequest(undefined, { extra: { nested: "x".repeat(257) } })],
  ] as const)("rejects %s before any store call", async (_name, makeRequest) => {
    const reposSpy = vi.spyOn(store, "getRepos");
    closeStore();
    const response = await match(makeRequest());
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "request_too_large" });
    expect(reposSpy).not.toHaveBeenCalled();
  });

  it("lets Fastify reject a 20 KiB body with 413", async () => {
    const response = await match(buyerRequest(), { padding: "x".repeat(20 * 1024) });
    expect(response.statusCode).toBe(413);
    expect(response.json().code).toBe("FST_ERR_CTP_BODY_TOO_LARGE");
  });

  it.each([
    ["capabilityType", { nested: "fdm" }], ["capabilityId", { id: CAP_250 }], ["kernelId", 123],
    ["capabilityType", "t".repeat(257)], ["capabilityId", "c".repeat(257)], ["kernelId", "k".repeat(257)],
    ["capabilityType", null], ["capabilityId", null], ["kernelId", null],
  ] as const)("rejects malformed %s scope before any store call", async (field, value) => {
    const reposSpy = vi.spyOn(store, "getRepos");
    closeStore();
    const response = await match(buyerRequest(), { [field]: value });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "bad_request", message: expect.any(String) });
    expect(reposSpy).not.toHaveBeenCalled();
  });

  it("returns 503 only when the store itself is unavailable", async () => {
    closeStore();
    const response = await match();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "listing_store_unavailable" });
  });

  it("does not disguise a listing query failure as store unavailability", async () => {
    vi.spyOn(getRepos().capabilities, "findByType").mockImplementation(() => { throw new Error("synthetic query failure"); });
    const response = await match();
    expect(response.statusCode).toBe(500);
    expect(response.json().error).not.toBe("listing_store_unavailable");
  });

  it("rejects a request missing repeatAllowed", async () => {
    const response = await match({ id: "invalid-exact-request", version: 1, predicates: [gte(200)] });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_request" });
  });

  it("rejects malformed requests even when the pinned listing is absent", async () => {
    const response = await match({ id: "invalid-exact-request", version: 1, predicates: [gte(200)] }, { capabilityId: "missing-exact-listing" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_request" });
  });

  it("preserves the existing 400 for a missing capabilityType", async () => {
    for (const payload of [{}, { request: buyerRequest() }]) {
      const response = await app.inject({ method: "POST", url: "/api/requests/match", payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "bad_request", message: "capabilityType is required" });
    }
  });

  it("returns empty exact lists for an unknown capability type", async () => {
    const response = await match(buyerRequest(), { capabilityType: "unregistered-exact-type" });
    expect(response.statusCode).toBe(200);
    expect(response.json().scope).toEqual({ capabilityType: "unregistered-exact-type", consideredCount: 0 });
    expect(response.json().eligible).toEqual([]);
    expect(response.json().unresolved).toEqual([]);
    expect(response.json().excludedCount).toBe(0);
  });

  it.each([
    ["missing", "cap-exact-missing", 'No capability cap-exact-missing found'],
    ["expired", CAP_250, `Capability ${CAP_250} listing has expired`],
    ["wrong type", CAP_200, `Capability ${CAP_200} is type "cnc", not "fdm"`],
    ["tenant", CAP_150, `No capability ${CAP_150} found`],
  ])("preserves the existing 404 body for a %s pinned listing", async (state, capabilityId, message) => {
    if (state === "expired") getRepos().capabilities.update(capabilityId, { validUntil: new Date(Date.now() - 1000).toISOString() });
    if (state === "wrong type") getRepos().capabilities.update(capabilityId, { type: "cnc", validUntil: new Date(Date.now() - 1000).toISOString() });
    if (state === "tenant") getRepos().capabilities.update(capabilityId, { tenantId: "tenant-exact" });
    const response = await match(buyerRequest(), { capabilityId });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "no_matching_listing", message, matches: [], count: 0 });
  });

  it("keeps the legacy response and its current ordering byte-for-byte without request", async () => {
    getRepos().capabilities.update(CAP_250, { queueDepth: 1 });
    getRepos().capabilities.update(CAP_200, { queueDepth: 0 });
    getRepos().capabilities.update(CAP_150, { queueDepth: 1 });
    const expected = {
      matches: [
        { capabilityId: CAP_200, kernelId: KERNEL_200, capabilityType: "fdm", name: LISTING_NAMES[1], basePrice: "20.00", currency: "USDC", queueDepth: 0 },
        { capabilityId: CAP_150, kernelId: KERNEL_150, capabilityType: "fdm", name: LISTING_NAMES[2], basePrice: "15.00", currency: "USDC", queueDepth: 1 },
        { capabilityId: CAP_250, kernelId: KERNEL_250, capabilityType: "fdm", name: LISTING_NAMES[0], basePrice: "25.00", currency: "USDC", queueDepth: 1 },
      ],
      count: 3,
    };
    const response = await app.inject({ method: "POST", url: "/api/requests/match", payload: { capabilityType: "fdm" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expected);
    expect(response.body).toBe(JSON.stringify(expected));
  });
});
