/**
 * Which deadline counts for a claimed offer: the claimer's answers name when the claim lapses and which of its
 * two ends comes first (an hour without a step, or the longest hold); the offer's own end ends no claim; work that
 * has begun lapses by none of them.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { apiGate } from "../middleware/api-gate.js";
import { kernelRoutes } from "../routes/kernels.js";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { initStore, closeStore, getStore } from "../db.js";
import {
  initJobOffersStore, getJobOffersStore, _resetJobOffersStoreForTests,
  FREE_CLAIM_LAPSE_MS, FREE_CLAIM_MAX_HOLD_MS, MAX_OPEN_FREE_CLAIMS_PER_CLAIMER,
  type SqliteDatabaseLike,
} from "../services/job-offers-store.js";

const PREV_DB = process.env.PCC_DB_PATH;
const OPERATOR = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // local chain 31337, account 2
const KERNEL = "TEST-kernel-claim-lapse";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const START = Date.parse("2026-06-19T00:00:00.000Z");

let mockNowMs = START;
const now = () => new Date(mockNowMs);
let app: FastifyInstance;
let sqlite: SqliteDatabaseLike;
const keys = { poster: "", driver: "", stranger: "", operator: "" };
const as = (key: string) => ({ authorization: `Bearer ${key}` });

const offerBody = (extra: Record<string, unknown> = {}) => ({
  capabilityType: "TEST.cap",
  requirements: { detail: "TEST" },
  pricing: { amount: 10, currency: "USD", model: "fixed" },
  validUntil: new Date(START + 30 * 24 * HOUR).toISOString(),
  ...extra,
});
async function posted(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/job-offers", headers: as(keys.poster), payload: offerBody(extra) });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
const claim = (id: string, key: string, kernelId = "TEST-free-driver") =>
  app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(key), payload: { kernelId } });
const event = (id: string, key: string, kind: string) =>
  app.inject({ method: "POST", url: `/api/job-offers/${id}/events`, headers: as(key), payload: { event: kind, note: "TEST" } });
const read = (id: string, key?: string) =>
  app.inject({ method: "GET", url: `/api/job-offers/${id}`, headers: key ? as(key) : {} });
const statusOf = async (id: string) => (await read(id)).json().offer.status as string;
const iso = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  closeStore();
  initStore({ seed: false });
  sqlite = (getStore().db as unknown as { $client: SqliteDatabaseLike }).$client;
  app = Fastify({ logger: false });
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(jobOffersRoutes);
  await app.register(courierJobsRoutes);
  await app.ready();
  keys.poster = provisionApiKey({ operatorId: "TEST_poster", name: "TEST_poster", scopes: ["*"] }).rawKey;
  keys.driver = provisionApiKey({ operatorId: "TEST_driver", name: "TEST_driver", scopes: ["*"] }).rawKey;
  keys.stranger = provisionApiKey({ operatorId: "TEST_stranger", name: "TEST_stranger", scopes: ["*"] }).rawKey;
  keys.operator = provisionApiKey({ operatorId: OPERATOR, name: "TEST_operator", scopes: ["*"] }).rawKey;
  const reg = await app.inject({
    method: "POST", url: "/api/kernels", headers: as(keys.operator),
    payload: { id: KERNEL, name: "TEST kernel", location: { lat: 1, lng: 1 }, physicalAddress: "TEST_address" },
  });
  expect(reg.statusCode, reg.body).toBe(201);
}, 60_000);

afterAll(async () => {
  await app?.close();
  _resetJobOffersStoreForTests();
  closeStore();
  if (PREV_DB === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = PREV_DB;
});

beforeEach(() => {
  mockNowMs = START;
  sqlite.prepare("DELETE FROM job_offers").run();
  sqlite.prepare("DELETE FROM job_offer_events").run();
  _resetJobOffersStoreForTests();
  initJobOffersStore({ sqlite, now });
});

describe("which deadline counts for a claimed offer", () => {
  it("a fresh claim lapses after an hour without a step, and says so", async () => {
    const id = await posted();
    const res = await claim(id, keys.driver);
    expect(res.json()).toMatchObject({ ok: true, claimLapsesAt: iso(START + FREE_CLAIM_LAPSE_MS), claimLapsesBecause: "an_hour_without_a_step" });
    expect((await read(id, keys.driver)).json().claimLapsesBecause).toBe("an_hour_without_a_step");
    expect((await read(id, keys.poster)).json().claimLapsesBecause).toBeUndefined();
  });

  it("an arrival time past the longest hold: the longest hold comes first, and says so", async () => {
    const id = await posted();
    const res = await app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(keys.driver), payload: { kernelId: "TEST-free-driver", etaMin: 48 * 60 } });
    expect(res.json()).toMatchObject({ claimLapsesAt: iso(START + FREE_CLAIM_MAX_HOLD_MS), claimLapsesBecause: "longest_hold" });
  });

  it("the offer's own end ends no claim, and work that has begun lapses by none", async () => {
    const id = await posted({ validUntil: iso(START + 30 * MIN) });
    await claim(id, keys.driver);
    mockNowMs = START + 45 * MIN;
    const during = (await read(id, keys.driver)).json();
    expect(during.offer.status).toBe("claimed");
    expect(during.claimLapsesBecause).toBe("an_hour_without_a_step");
    expect((await event(id, keys.driver, "in_progress")).statusCode).toBe(200);
    mockNowMs = START + 30 * HOUR;
    const begun = (await read(id, keys.driver)).json();
    expect(begun.offer.status).toBe("in_progress");
    expect(begun).toMatchObject({ claimLapsesAt: null, claimLapsesBecause: null });
  });

  it("a courier claim names the same end in its claim answer, its event answer and its read", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/courier-jobs", headers: as(keys.poster),
      payload: { deliveryId: "TEST-d-deadline", pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1, lng: 2 }, feeUSD: 5 },
    });
    expect(created.statusCode, created.body).toBe(201);
    const claimed = await app.inject({ method: "POST", url: "/api/courier-jobs/TEST-d-deadline/claim", headers: as(keys.driver), payload: { driverAgent: "TEST-free-driver", etaMin: 48 * 60 } });
    expect(claimed.json()).toMatchObject({ ok: true, claimLapsesAt: iso(START + FREE_CLAIM_MAX_HOLD_MS), claimLapsesBecause: "longest_hold" });
    const note = await app.inject({ method: "POST", url: "/api/courier-jobs/TEST-d-deadline/events", headers: as(keys.driver), payload: { event: "note", note: "TEST" } });
    expect(note.json()).toMatchObject({ claimLapsesAt: iso(START + FREE_CLAIM_MAX_HOLD_MS), claimLapsesBecause: "longest_hold" });
    const own = (await app.inject({ method: "GET", url: "/api/courier-jobs/TEST-d-deadline", headers: as(keys.driver) })).json();
    expect(own).toMatchObject({ claimLapsesAt: iso(START + FREE_CLAIM_MAX_HOLD_MS), claimLapsesBecause: "longest_hold" });
    expect((await app.inject({ method: "GET", url: "/api/courier-jobs/TEST-d-deadline", headers: as(keys.poster) })).json()).not.toHaveProperty("claimLapsesBecause");
  });

  it("an hour that runs from the arrival time is named by that hour, not by the longest hold", async () => {
    const id = await posted();
    const res = await app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(keys.driver), payload: { kernelId: "TEST-free-driver", etaMin: 120 } });
    expect(res.json()).toMatchObject({ claimLapsesAt: iso(START + 120 * MIN + FREE_CLAIM_LAPSE_MS), claimLapsesBecause: "an_hour_without_a_step" });
  });
});
