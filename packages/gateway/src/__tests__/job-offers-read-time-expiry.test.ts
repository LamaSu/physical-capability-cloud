import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import {
  _resetJobOffersStoreForTests,
  initJobOffersStore,
  type JobOffer,
  type JobOffersStore,
} from "../services/job-offers-store.js";

const MINUTE = 60_000;
const TTL = 10 * MINUTE;
const GENERIC_FEED = "/api/job-offers/open?capabilityType=courier.dispatch";
const COURIER_FEED = "/api/courier-jobs/open";
const GENERIC_HEALTH = "/api/job-offers/healthz";
const COURIER_HEALTH = "/api/courier-jobs/healthz";

let mockNowMs: number;
let store: JobOffersStore;
let app: FastifyInstance;
const now = () => new Date(mockNowMs);

beforeEach(async () => {
  _resetJobOffersStoreForTests();
  mockNowMs = Date.parse("2026-06-19T00:00:00.000Z");
  store = initJobOffersStore({ now });
  app = Fastify({ logger: false });
  await app.register(jobOffersRoutes);
  await app.register(courierJobsRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  _resetJobOffersStoreForTests();
});

async function postOffer(
  id = "courier-1",
  capabilityType = "courier.dispatch",
  validForMs = TTL,
): Promise<JobOffer> {
  const validUntil = new Date(mockNowMs + validForMs).toISOString();
  const response = await app.inject({
    method: "POST",
    url: "/api/job-offers",
    payload: {
      id,
      capabilityType,
      requirements: { pickup: { name: "Store" }, dropoff: { name: "Customer" } },
      pricing: { amount: 7, currency: "USD", model: "fixed" },
      validUntil,
    },
  });
  expect(response.statusCode).toBe(201);
  expect(response.json()).toMatchObject({ id, status: "open", validUntil });
  return store.get(id)!;
}

async function read(url: string) {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode).toBe(200);
  return response.json();
}

function expectKeys(body: Record<string, unknown>, keys: string[]): void {
  expect(Object.keys(body).sort()).toEqual([...keys].sort());
}

describe("job-offer read-time expiry", () => {
  it("removes an unswept expiry from both open feeds and counts, preserving response shapes", async () => {
    const offer = await postOffer();
    mockNowMs += 11 * MINUTE;

    const genericFeed = await read(GENERIC_FEED);
    expectKeys(genericFeed, ["offers", "count", "total", "offset", "limit", "ts"]);
    expect(genericFeed).toEqual({
      offers: [], count: 0, total: 0, offset: 0, limit: 100, ts: expect.any(String),
    });
    const genericHealth = await read(GENERIC_HEALTH);
    expectKeys(genericHealth, [
      "ok", "service", "offers", "open", "expired", "claimed", "in_progress", "delivered", "cancelled", "ts",
    ]);
    expect(genericHealth).toEqual({
      ok: true, service: "job-offers (generic matching primitive)", offers: 1,
      open: 0, expired: 1, claimed: 0, in_progress: 0, delivered: 0, cancelled: 0,
      ts: expect.any(String),
    });

    for (const url of [COURIER_FEED, "/api/courier-jobs/jobs/open"]) {
      const courierFeed = await read(url);
      expectKeys(courierFeed, ["jobs", "count", "ts"]);
      expect(courierFeed).toEqual({ jobs: [], count: 0, ts: expect.any(String) });
    }
    const courierHealth = await read(COURIER_HEALTH);
    expectKeys(courierHealth, [
      "ok", "service", "jobs", "open", "expired", "claimed", "in_transit", "delivered", "cancelled", "ts",
    ]);
    expect(courierHealth).toEqual({
      ok: true, service: "courier-jobs (v0.2 shim over generic job-offers)", jobs: 1,
      open: 0, expired: 1, claimed: 0, in_transit: 0, delivered: 0, cancelled: 0,
      ts: expect.any(String),
    });
    expect(offer.status).toBe("open");
  });

  it("keeps an offer open exactly at validUntil and expires it one millisecond later", async () => {
    const offer = await postOffer();
    mockNowMs += TTL;

    expect(store.readStatus(offer)).toBe("open");
    expect(await read(GENERIC_FEED)).toMatchObject({ count: 1, total: 1 });
    expect(await read(COURIER_FEED)).toMatchObject({ count: 1 });
    expect(await read(GENERIC_HEALTH)).toMatchObject({ open: 1, expired: 0 });
    expect(await read(COURIER_HEALTH)).toMatchObject({ open: 1, expired: 0 });
    expect((await store.sweep()).expired).toBe(0);

    mockNowMs += 1;
    expect(store.readStatus(offer)).toBe("expired");
    expect(await read(GENERIC_FEED)).toMatchObject({ offers: [], count: 0 });
    expect(await read(COURIER_FEED)).toMatchObject({ jobs: [], count: 0 });
    expect(await read(GENERIC_HEALTH)).toMatchObject({ open: 0, expired: 1 });
    expect(await read(COURIER_HEALTH)).toMatchObject({ open: 0, expired: 1 });
    expect(offer.status).toBe("open");
  });

  it("keeps reads free of state, event, and sqlite writes until one idempotent sweep", async () => {
    const run = vi.fn();
    const prepare = vi.fn((_sql: string) => ({ run, all: vi.fn(() => []), get: vi.fn() }));
    store = initJobOffersStore({ now, sqlite: { prepare } });
    const offer = await postOffer();
    const originalOffer = structuredClone(offer);
    const originalEvents = structuredClone(store.getEvents(offer.id));
    prepare.mockClear();
    run.mockClear();
    mockNowMs += 11 * MINUTE;

    expect(store.readStatus(offer)).toBe("expired");
    expect(store.countByStatus("open")).toBe(0);
    expect(store.countByStatus("expired")).toBe(1);
    expect(store.listOpen({})).toEqual([]);
    expect(store.listOpen({ capabilityType: "courier.dispatch" })).toEqual([]);
    for (const url of [GENERIC_FEED, GENERIC_HEALTH, COURIER_FEED, COURIER_HEALTH]) {
      await read(url);
    }
    expect(store.get(offer.id)).toEqual(originalOffer);
    expect(store.getEvents(offer.id)).toEqual(originalEvents);
    expect(store.getEvents(offer.id).filter((event) => event.event === "expired")).toHaveLength(0);
    expect(prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    expect((await store.sweep()).expired).toBe(1);
    expect(offer.status).toBe("expired");
    expect(offer.expiredAt).toBe(now().toISOString());
    expect(store.getEvents(offer.id).filter((event) => event.event === "expired")).toEqual([
      { at: now().toISOString(), event: "expired", reason: "ttl_passed" },
    ]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare.mock.calls[0][0]).toContain("INSERT INTO job_offers");
    expect(prepare.mock.calls[1][0]).toContain("INSERT INTO job_offer_events");
    expect(run).toHaveBeenCalledTimes(2);

    prepare.mockClear();
    run.mockClear();
    expect((await store.sweep()).expired).toBe(0);
    expect(store.countByStatus("open")).toBe(0);
    expect(store.countByStatus("expired")).toBe(1);
    expect(await read(GENERIC_HEALTH)).toMatchObject({ offers: 1, open: 0, expired: 1 });
    expect(await read(COURIER_HEALTH)).toMatchObject({ jobs: 1, open: 0, expired: 1 });
    expect(store.getEvents(offer.id).filter((event) => event.event === "expired")).toHaveLength(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("preserves delivered and cancelled statuses after their validity windows", async () => {
    const delivered = await postOffer("delivered");
    const cancelled = await postOffer("cancelled");
    delivered.status = "delivered";
    cancelled.status = "cancelled";
    mockNowMs += 11 * MINUTE;

    expect(store.readStatus(delivered)).toBe("delivered");
    expect(store.readStatus(cancelled)).toBe("cancelled");
    expect(store.countByStatus("delivered")).toBe(1);
    expect(store.countByStatus("cancelled")).toBe(1);
    expect(store.countByStatus("expired")).toBe(0);
    expect(await read(GENERIC_HEALTH)).toMatchObject({ offers: 2, open: 0, expired: 0, delivered: 1, cancelled: 1 });
    expect(await read(COURIER_HEALTH)).toMatchObject({ jobs: 2, open: 0, expired: 0, delivered: 1, cancelled: 1 });
    expect((await store.sweep()).expired).toBe(0);
  });

  it("excludes every other capability type from courier health counts", async () => {
    await postOffer("lab-1", "lab.hplc");
    mockNowMs += 11 * MINUTE;

    expect(await read(GENERIC_HEALTH)).toMatchObject({ offers: 1, open: 0, expired: 1 });
    expect(await read(COURIER_HEALTH)).toMatchObject({
      jobs: 0, open: 0, expired: 0, claimed: 0, in_transit: 0, delivered: 0, cancelled: 0,
    });
    expect(await read(COURIER_FEED)).toMatchObject({ jobs: [], count: 0 });
  });

  it("lists only fresh offers and counts swept and unswept expiries once each", async () => {
    const swept = await postOffer("swept");
    const unswept = await postOffer("unswept", "courier.dispatch", 20 * MINUTE);
    mockNowMs += 11 * MINUTE;
    expect((await store.sweep()).expired).toBe(1);
    mockNowMs += 10 * MINUTE;
    const fresh = await postOffer("fresh");

    expect(swept.status).toBe("expired");
    expect(unswept.status).toBe("open");
    expect(store.listOpen({})).toEqual([fresh]);
    expect(store.listOpen({ capabilityType: "courier.dispatch" })).toEqual([fresh]);
    expect(store.countByStatus("expired")).toBe(2);
    expect(store.countByStatus("open")).toBe(1);
    expect(store.countByStatus("open") + store.countByStatus("expired")).toBe(store.size());
    expect(await read(GENERIC_HEALTH)).toMatchObject({ offers: 3, open: 1, expired: 2 });
    expect(await read(COURIER_HEALTH)).toMatchObject({ jobs: 3, open: 1, expired: 2 });
    expect((await read(GENERIC_FEED)).offers.map((offer: JobOffer) => offer.id)).toEqual([fresh.id]);
  });

  it("keeps an offer with an unparseable stored validUntil open in feeds and counts", async () => {
    const offer = await postOffer();
    offer.validUntil = "not-an-iso-date";
    mockNowMs += 11 * MINUTE;

    expect(store.readStatus(offer)).toBe("open");
    expect(store.countByStatus("open")).toBe(1);
    expect(store.countByStatus("expired")).toBe(0);
    expect(store.listOpen({})).toEqual([offer]);
    expect(store.listOpen({ capabilityType: "courier.dispatch" })).toEqual([offer]);
    expect(await read(GENERIC_FEED)).toMatchObject({ offers: [{ id: offer.id }], count: 1 });
    expect(await read(COURIER_FEED)).toMatchObject({ jobs: [{ id: offer.id }], count: 1 });
    expect(await read(GENERIC_HEALTH)).toMatchObject({ offers: 1, open: 1, expired: 0 });
    expect(await read(COURIER_HEALTH)).toMatchObject({ jobs: 1, open: 1, expired: 0 });
    expect((await store.sweep()).expired).toBe(0);
    expect(offer.status).toBe("open");
  });
});
