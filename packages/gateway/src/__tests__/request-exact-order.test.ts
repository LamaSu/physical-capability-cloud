import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeStore, getRepos, initStore } from "../db.js";
import { requestRoutes } from "../routes/requests.js";
import { getEventBus } from "../services/event-bus.js";
import {
  _resetJobOffersStoreForTests,
  getJobOffersStore,
  initJobOffersStore,
} from "../services/job-offers-store.js";

const CAP_250 = "cap-exact-250";
const CAP_200 = "cap-exact-200";
const CAP_150 = "cap-exact-150";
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

describe("POST /api/requests with an exact buyer request", () => {
  let app: FastifyInstance;
  let publish: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("DATABASE_URL", "");
    delete process.env.DATABASE_URL;
    vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", "");
    delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    vi.stubEnv("PCC_UNMET_CAPTURE_ENABLED", "");
    closeStore();
    initStore({ seed: false });
    initJobOffersStore({});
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
    publish = vi.spyOn(getEventBus(), "publish");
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
      _resetJobOffersStoreForTests();
      vi.unstubAllEnvs();
    }
  });

  const requestCount = () => getRepos().requests.findAll().length;
  const jobOfferCount = () => getJobOffersStore().listOpen().length;
  const intentEvents = () =>
    publish.mock.calls.filter(([event]) => String((event as { eventType?: string }).eventType).startsWith("intent."));

  function order(request: unknown = buyerRequest(), scope: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/api/requests",
      payload: {
        title: "Exact print",
        description: "Print one part on a listing meeting every requirement",
        capabilityType: "fdm",
        ...scope,
        request,
      },
    });
  }

  /** Send an order that must be refused, and assert it changed nothing. */
  async function refusedOrder(request: unknown, scope: Record<string, unknown> = {}) {
    const requestsBefore = requestCount();
    const offersBefore = jobOfferCount();
    const response = await order(request, scope);
    expect(requestCount()).toBe(requestsBefore);
    expect(jobOfferCount()).toBe(offersBefore);
    expect(intentEvents()).toEqual([]);
    return response;
  }

  // ── Placed orders ───────────────────────────────────────────────────

  it("places an order on the pinned listing meeting gte 200 mm at the inclusive endpoint", async () => {
    const request = buyerRequest([gte(200)]);
    const before = requestCount();
    const response = await order(request, { capabilityId: CAP_200 });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.request.capabilityDag).toHaveLength(1);
    expect(body.request.capabilityDag[0].capabilityId).toBe(CAP_200);
    expect(body.exactSelection.request).toEqual(request);
    expect(Number.isFinite(Date.parse(body.exactSelection.asOf))).toBe(true);
    expect(body.exactSelection.scope).toEqual({ capabilityType: "fdm", capabilityId: CAP_200, consideredCount: 1 });
    expect(body.exactSelection.offerId).toBe(CAP_200);
    expect(body.exactSelection.results[0].factKeys).toContain("fact:envelope-x");
    expect(body.exactSelection.results[0]).toHaveProperty("reason");
    expect(requestCount()).toBe(before + 1);
    expect(getRepos().requests.findById(body.request.id)).toBeTruthy();
    expect(intentEvents()).toHaveLength(1);
  });

  it("places an order without a pin when exactly one listing meets gte 250 mm", async () => {
    const before = requestCount();
    const response = await order(buyerRequest([gte(250)]));
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.request.capabilityDag[0].capabilityId).toBe(CAP_250);
    expect(body.exactSelection.offerId).toBe(CAP_250);
    expect(body.exactSelection.scope).toEqual({ capabilityType: "fdm", consideredCount: 3 });
    expect(requestCount()).toBe(before + 1);
  });

  it("places a version 1 gte 150 mm order on the pinned 150 mm listing", async () => {
    const before = requestCount();
    const response = await order(buyerRequest([gte(150)]), { capabilityId: CAP_150 });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.request.capabilityDag[0].capabilityId).toBe(CAP_150);
    expect(body.exactSelection.offerId).toBe(CAP_150);
    expect(requestCount()).toBe(before + 1);
  });

  // ── Refused orders: nothing stored, offered or emitted ─────────────

  it("refuses to choose between two eligible listings for gte 200 mm without a pin", async () => {
    const request = buyerRequest([gte(200)]);
    const response = await refusedOrder(request);
    expect(response.statusCode).toBe(409);
    const body = response.json();
    expect(body.error).toBe("listing_choice_required");
    expect(Object.keys(body).sort()).toEqual(
      ["asOf", "eligible", "error", "excludedCount", "request", "scope", "unresolved"],
    );
    expect(body.request).toEqual(request);
    expect(body.scope).toEqual({ capabilityType: "fdm", consideredCount: 3 });
    expect(sortedOfferIds(body.eligible)).toEqual([CAP_200, CAP_250]);
    expect(body.unresolved).toEqual([]);
    expect(body.excludedCount).toBe(1);
  });

  it("refuses a pinned listing whose 200 mm envelope contradicts gte 201 mm", async () => {
    const response = await refusedOrder(buyerRequest([gte(201)]), { capabilityId: CAP_200 });
    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.error).toBe("no_matching_listing");
    expect(body.eligible).toEqual([]);
    expect(body.unresolved).toEqual([]);
    expect(body.excludedCount).toBe(1);
  });

  it("refuses a pinned inch-envelope listing as unresolved", async () => {
    const inchId = "cap-exact-inch";
    addListing(inchId, { envelope: { x: 10, y: 10, z: 10, unit: "in" } });
    const response = await refusedOrder(buyerRequest([gte(200)]), { capabilityId: inchId });
    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.error).toBe("no_matching_listing");
    expect(body.scope).toEqual({ capabilityType: "fdm", capabilityId: inchId, consideredCount: 1 });
    expect(body.eligible).toEqual([]);
    expect(body.unresolved).toEqual([{
      offerId: inchId,
      gaps: [{ predicateIndex: 0, factKeys: ["fact:envelope-x"], reason: "fact-missing" }],
    }]);
    expect(body.excludedCount).toBe(0);
  });

  it("refuses when required calibration evidence is missing for the pinned listing", async () => {
    const response = await refusedOrder(
      buyerRequest([exists("capability-type")], { requiredEvidence: ["calibration"] }),
      { capabilityId: CAP_250 },
    );
    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.error).toBe("no_matching_listing");
    expect(body.eligible).toEqual([]);
    expect(body.unresolved).toEqual([{
      offerId: CAP_250,
      gaps: [{
        predicateIndex: 0, factKeys: ["fact:capability-type"], reason: "evidence-missing", missingEvidence: ["calibration"],
      }],
    }]);
    expect(body.excludedCount).toBe(0);
  });

  it("re-evaluates version 2 and does not use the description's PETG claim", async () => {
    const response = await refusedOrder(
      buyerRequest([gte(150), equals("material:PETG", true)], { version: 2 }),
      { capabilityId: CAP_150 },
    );
    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.error).toBe("no_matching_listing");
    expect(body.request.version).toBe(2);
    expect(body.eligible).toEqual([]);
    expect(offerIds(body.unresolved)).toEqual([CAP_150]);
    expect(body.unresolved[0].gaps).toEqual([
      { predicateIndex: 1, factKeys: ["fact:material:PETG"], reason: "fact-missing" },
    ]);
  });

  it("refuses an exact request without capabilityType", async () => {
    const response = await refusedOrder(buyerRequest(), { capabilityType: undefined });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "bad_request", message: "capabilityType is required" });
  });

  it("refuses an exact request missing repeatAllowed", async () => {
    const response = await refusedOrder(
      { id: "invalid-exact-request", version: 1, predicates: [gte(200)] },
      { capabilityId: CAP_200 },
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_request" });
  });

  it("refuses an exact request with 33 predicates as too large", async () => {
    const response = await refusedOrder(
      buyerRequest(Array.from({ length: 33 }, () => exists("capability-type"))),
      { capabilityId: CAP_200 },
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "request_too_large" });
  });
});
