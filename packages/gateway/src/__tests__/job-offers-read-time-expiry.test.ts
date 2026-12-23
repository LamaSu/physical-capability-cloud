import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import {
  _resetJobOffersStoreForTests,
  initJobOffersStore,
  type CreateJobOfferInput,
  type JobOffer,
  type JobOffersStore,
  type SqliteDatabaseLike,
} from "../services/job-offers-store.js";
import {
  _resetCourierJobsStoreForTests,
  getCourierJobsStore,
} from "../services/courier-jobs-store.js";

const START_MS = Date.parse("2030-04-01T12:00:00.000Z");
const MINUTE_MS = 60 * 1000;
const POSTER = { identity: "key:poster", wallet: null };
const CLAIMER = { identity: "key:claimer", wallet: null };
const STATUS_FIELDS = ["open", "expired", "claimed", "delivered", "cancelled"] as const;

let nowMs: number;
let store: JobOffersStore;
let app: FastifyInstance;

async function createOffer(overrides: Partial<CreateJobOfferInput> = {}): Promise<JobOffer> {
  const result = await store.create({
    id: "courier-1",
    capabilityType: "courier.dispatch",
    requirements: { pickup: { name: "A" }, dropoff: { name: "B" } },
    pricing: { amount: 7, currency: "USD", model: "fixed" },
    validUntilIso: new Date(START_MS + 10 * MINUTE_MS).toISOString(),
    ...overrides,
  }, POSTER);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Could not create offer: ${result.reason}`);
  return result.offer;
}

async function healthCounts() {
  const generic = await app.inject({ method: "GET", url: "/api/job-offers/healthz" });
  const courier = await app.inject({ method: "GET", url: "/api/courier-jobs/healthz" });
  expect(generic.statusCode).toBe(200);
  expect(courier.statusCode).toBe(200);
  const offers = generic.json();
  const jobs = courier.json();
  return {
    generic: {
      offers: offers.offers,
      ...Object.fromEntries(STATUS_FIELDS.map((field) => [field, offers[field]])),
      in_progress: offers.in_progress,
    },
    courier: {
      jobs: jobs.jobs,
      ...Object.fromEntries(STATUS_FIELDS.map((field) => [field, jobs[field]])),
      in_transit: jobs.in_transit,
    },
  };
}

async function expectCourierState(id: string, status: "open" | "expired" | "delivered" | "cancelled") {
  const ids = status === "open" ? [id] : [];
  const feeds = [
    { url: "/api/job-offers/open?capabilityType=courier.dispatch", key: "offers" },
    { url: "/api/courier-jobs/open", key: "jobs" },
    { url: "/api/courier-jobs/jobs/open", key: "jobs" },
  ];
  for (const { url, key } of feeds) {
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode, url).toBe(200);
    const body = response.json();
    expect(body.count, url).toBe(ids.length);
    expect(body[key].map((offer: JobOffer) => offer.id), url).toEqual(ids);
    for (const offer of body[key]) expect(offer.status, url).toBe("open");
    if (key === "offers") expect(body.total, url).toBe(ids.length);
  }

  const counts = await healthCounts();
  const expected = {
    open: 0, expired: 0, claimed: 0, delivered: 0, cancelled: 0,
    [status]: 1,
  };
  expect(counts.generic).toEqual({ offers: 1, ...expected, in_progress: 0 });
  expect(counts.courier).toEqual({ jobs: 1, ...expected, in_transit: 0 });
  expect(store.listOpen({}).map((offer) => offer.id)).toEqual(ids);
  expect(store.listOpen({ capabilityType: "courier.dispatch" }).map((offer) => offer.id)).toEqual(ids);
  expect(store.countByStatus(status)).toBe(1);
  expect(store.countByStatus(status, "courier.dispatch")).toBe(1);
  expect(store.size()).toBe(1);
  expect(store.size("courier.dispatch")).toBe(1);
  expect(store.readStatus(store.get(id)!)).toBe(status);
  expect(store.readView(id)?.status).toBe(status);
  expect(getCourierJobsStore().readView(id)?.status).toBe(status);

  for (const url of [
    `/api/job-offers/${id}`,
    `/api/courier-jobs/${id}`,
    `/api/courier-jobs/jobs/${id}`,
  ]) {
    for (const headers of [{}, { "x-test-key": "poster" }]) {
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode, url).toBe(200);
      const body = response.json();
      expect((body.offer ?? body.job).status, url).toBe(status);
    }
  }
  return counts;
}

beforeEach(async () => {
  _resetCourierJobsStoreForTests();
  _resetJobOffersStoreForTests();
  nowMs = START_MS;
  store = initJobOffersStore({ now: () => new Date(nowMs) });
  app = Fastify({ logger: false });
  app.addHook("onRequest", async (request) => {
    const key = request.headers["x-test-key"];
    if (typeof key === "string") request.apiKeyId = key;
  });
  await app.register(jobOffersRoutes);
  await app.register(courierJobsRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  _resetCourierJobsStoreForTests();
  _resetJobOffersStoreForTests();
});

describe("job offer expiry before the periodic sweep", () => {
  it("removes a lapsed ten-minute offer from every open feed and reads it as expired without changing storage", async () => {
    const offer = await createOffer();
    nowMs += 11 * MINUTE_MS;

    await expectCourierState(offer.id, "expired");

    expect(store.get(offer.id)?.status).toBe("open");
    expect(getCourierJobsStore().get(offer.id)?.status).toBe("open");
    const view = store.readView(offer.id)!;
    expect(view).not.toBe(offer);
    expect(view.requirements).toBe(offer.requirements);
    expect(store.readView("missing")).toBeUndefined();
    expect(getCourierJobsStore().readView("missing")).toBeUndefined();
  });

  it("keeps the offer open exactly at validUntil and expires it one millisecond later", async () => {
    const offer = await createOffer();
    nowMs = Date.parse(offer.validUntil);
    await expectCourierState(offer.id, "open");

    nowMs += 1;
    await expectCourierState(offer.id, "expired");
    expect(offer.status).toBe("open");
  });

  it("keeps the heartbeat grace inclusive and restores an unswept offer after a heartbeat", async () => {
    const offer = await createOffer({
      requireHeartbeat: true,
      validUntilIso: new Date(START_MS + 30 * MINUTE_MS).toISOString(),
    });
    nowMs += 5 * MINUTE_MS;
    await expectCourierState(offer.id, "open");

    nowMs += 1;
    await expectCourierState(offer.id, "expired");
    expect(offer.status).toBe("open");

    expect(store.heartbeat(offer.id, POSTER).ok).toBe(true);
    await expectCourierState(offer.id, "open");
    nowMs += 5 * MINUTE_MS;
    await expectCourierState(offer.id, "open");
    nowMs += 1;
    await expectCourierState(offer.id, "expired");
  });

  it("uses postedAt for an offer whose required heartbeat timestamp is absent", async () => {
    const offer = await createOffer({ requireHeartbeat: true });
    // A legacy stored offer can predate the lastHeartbeatAt field.
    offer.lastHeartbeatAt = null;
    nowMs += 5 * MINUTE_MS;
    await expectCourierState(offer.id, "open");
    nowMs += 1;
    await expectCourierState(offer.id, "expired");
  });

  it.each([
    { requireHeartbeat: false, elapsedMs: 11 * MINUTE_MS, reason: "ttl_passed" },
    { requireHeartbeat: true, elapsedMs: 5 * MINUTE_MS + 1, reason: "heartbeat_lost" },
  ])("leaves SQLite, the offer and events untouched on $reason reads, then sweeps once", async ({ requireHeartbeat, elapsedMs, reason }) => {
    const run = vi.fn();
    const prepare = vi.fn(() => ({ run, all: () => [], get: () => undefined }));
    const sqlite: SqliteDatabaseLike = { prepare };
    store = initJobOffersStore({ sqlite, now: () => new Date(nowMs) });
    const offer = await createOffer({ requireHeartbeat });
    const beforeOffer = structuredClone(offer);
    const beforeEvents = structuredClone(store.getEvents(offer.id));
    prepare.mockClear();
    run.mockClear();
    nowMs += elapsedMs;

    const beforeCounts = await expectCourierState(offer.id, "expired");
    expect(prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(store.get(offer.id)).toEqual(beforeOffer);
    expect(store.getEvents(offer.id)).toEqual(beforeEvents);

    expect((await store.sweep()).expired).toBe(1);
    expect(store.get(offer.id)?.status).toBe("expired");
    const expiredEvents = store.getEvents(offer.id).filter((event) => event.event === "expired");
    expect(expiredEvents).toHaveLength(1);
    expect(expiredEvents[0]).toMatchObject({ reason });
    expect(await expectCourierState(offer.id, "expired")).toEqual(beforeCounts);
    expect((await store.sweep()).expired).toBe(0);
    expect(store.getEvents(offer.id).filter((event) => event.event === "expired")).toEqual(expiredEvents);
  });

  it.each(["delivered", "cancelled"] as const)("keeps a %s offer's status past its window", async (status) => {
    const offer = await createOffer({ requireHeartbeat: true });
    if (status === "delivered") {
      expect((await store.claim(offer.id, { kernelId: "courier-kernel" }, CLAIMER)).ok).toBe(true);
      expect(store.recordEvent(offer.id, "delivered", CLAIMER, null, null).ok).toBe(true);
    } else {
      expect(store.cancel(offer.id, POSTER).ok).toBe(true);
    }
    nowMs += 11 * MINUTE_MS;

    await expectCourierState(offer.id, status);
    expect((await store.sweep()).expired).toBe(0);
    expect(store.get(offer.id)?.status).toBe(status);
    expect(store.getEvents(offer.id).some((event) => event.event === "expired")).toBe(false);
  });

  it.each(["open", "expired", "claimed", "in_progress", "delivered", "cancelled"] as const)("counts a lab offer with status %s only in generic health", async (status) => {
    const offer = await createOffer({ id: "lab-1", capabilityType: "lab.hplc" });
    if (["claimed", "in_progress", "delivered"].includes(status)) {
      expect((await store.claim(offer.id, { kernelId: "lab-kernel" }, CLAIMER)).ok).toBe(true);
    }
    if (status === "in_progress" || status === "delivered") {
      expect(store.recordEvent(offer.id, status, CLAIMER, null, null).ok).toBe(true);
    }
    if (status === "cancelled") expect(store.cancel(offer.id, POSTER).ok).toBe(true);
    if (status === "expired") nowMs += 11 * MINUTE_MS;

    const counts = await healthCounts();
    expect(counts.generic).toMatchObject({ offers: 1, [status]: 1 });
    expect(counts.courier).toEqual({
      jobs: 0, open: 0, expired: 0, claimed: 0, in_transit: 0, delivered: 0, cancelled: 0,
    });
    expect(store.size("lab.hplc")).toBe(1);
    expect(store.size("courier.dispatch")).toBe(0);
    expect(store.countByStatus(status, "lab.hplc")).toBe(1);
    expect(store.countByStatus(status, "courier.dispatch")).toBe(0);
  });

  it("keeps an unparseable validUntil open on every read and does not expire it in the sweep", async () => {
    const offer = await createOffer();
    expect(store.patch(offer.id, POSTER, { validUntil: "not-a-date" }).ok).toBe(true);
    nowMs += 24 * 60 * MINUTE_MS;

    await expectCourierState(offer.id, "open");
    expect((await store.sweep()).expired).toBe(0);
    await expectCourierState(offer.id, "open");
    expect(store.get(offer.id)?.validUntil).toBe("not-a-date");
  });
});
