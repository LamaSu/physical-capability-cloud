/**
 * A claim under a free name (an offer that names no machine) whose work has not begun lapses an hour after the
 * latest of the claim, the time from which the work can begin (a courier offer's `requirements.pickupReadyAt`) and
 * the claimer's last step (a `note` is no step) and the claim plus the claimer's `etaMin` (a finite number above
 * zero; anything else counts as none); at the latest 24 hours after the later of the claim and that time.
 * One claimer holds at most 20 free-name claims that are not finished (`claimed` and not lapsed, or `in_progress`,
 * a courier's `pickup` included); delivering one or the poster cancelling one frees a place. Claims under a machine the caller operates are not counted and do not
 * lapse. Only the claimer reads `claimLapsesAt`. A courier job whose chosen id is taken is refused by that name.
 *
 * Mounted behind the real gate with real API keys; the store's clock is set by the test.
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

describe("a free-name claim runs from the time the work can begin", () => {
  it("a claim three hours before the parcel is ready holds after 3:59 and is open after 4:01", async () => {
    const id = await posted({ capabilityType: "courier.dispatch", requirements: { pickupReadyAt: iso(START + 3 * HOUR) } });
    const res = await claim(id, keys.driver);
    expect(res.statusCode).toBe(200);
    expect(res.json().claimLapsesAt).toBe(iso(START + 4 * HOUR));
    mockNowMs = START + 3 * HOUR + 59 * MIN;
    expect(await statusOf(id)).toBe("claimed");
    mockNowMs = START + 4 * HOUR + 1 * MIN;
    expect(await statusOf(id)).toBe("open");
  });

  it("a parcel ready 30 hours after the claim: the 24-hour cap runs from the ready time, not the claim", async () => {
    const id = await posted({ capabilityType: "courier.dispatch", requirements: { pickupReadyAt: iso(START + 30 * HOUR) } });
    const res = await claim(id, keys.driver);
    expect(res.statusCode).toBe(200);
    expect(res.json().claimLapsesAt).toBe(iso(START + 31 * HOUR));
    mockNowMs = START + 24 * HOUR + 1 * MIN;
    expect(await statusOf(id)).toBe("claimed");
    mockNowMs = START + 31 * HOUR + 1 * MIN;
    expect(await statusOf(id)).toBe("open");
  });

  it("the courier route answers and reads the same", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/courier-jobs", headers: as(keys.poster),
      payload: { deliveryId: "TEST-d-ready", pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1, lng: 2 }, pickupReadyAt: iso(START + 3 * HOUR), feeUSD: 5 },
    });
    expect(res.statusCode, res.body).toBe(201);
    const claimed = await app.inject({ method: "POST", url: "/api/courier-jobs/TEST-d-ready/claim", headers: as(keys.driver), payload: { driverAgent: "TEST-free-driver" } });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json().claimLapsesAt).toBe(iso(START + 4 * HOUR));
    expect((await app.inject({ method: "GET", url: "/api/courier-jobs/TEST-d-ready", headers: as(keys.driver) })).json().claimLapsesAt).toBe(iso(START + 4 * HOUR));
    expect((await app.inject({ method: "GET", url: "/api/courier-jobs/TEST-d-ready", headers: as(keys.poster) })).json()).not.toHaveProperty("claimLapsesAt");
    const note = await app.inject({ method: "POST", url: "/api/courier-jobs/TEST-d-ready/events", headers: as(keys.driver), payload: { event: "note", note: "TEST" } });
    expect(note.json().claimLapsesAt).toBe(iso(START + 4 * HOUR));
    const pickup = await app.inject({ method: "POST", url: "/api/courier-jobs/TEST-d-ready/events", headers: as(keys.driver), payload: { event: "pickup" } });
    expect(pickup.statusCode).toBe(200);
    expect(pickup.json().claimLapsesAt).toBeNull();
  });
});

describe("what renews a free-name claim", () => {
  it("a note renews nothing", async () => {
    const id = await posted();
    expect((await claim(id, keys.driver)).json().claimLapsesAt).toBe(iso(START + HOUR));
    mockNowMs = START + 50 * MIN;
    const note = await event(id, keys.driver, "note");
    expect(note.statusCode).toBe(200);
    expect(note.json().claimLapsesAt).toBe(iso(START + HOUR));
    mockNowMs = START + HOUR + 1000;
    expect(await statusOf(id)).toBe("open");
  });

  it("a step does", async () => {
    const id = await posted();
    expect((await claim(id, keys.driver)).statusCode).toBe(200);
    mockNowMs = START + 50 * MIN;
    const step = await event(id, keys.driver, "progress_update");
    expect(step.json().claimLapsesAt).toBe(iso(START + 50 * MIN + HOUR));
    mockNowMs = START + HOUR + 1000;
    expect(await statusOf(id)).toBe("claimed");
    expect((await read(id, keys.driver)).json().claimLapsesAt).toBe(iso(START + 50 * MIN + HOUR));
  });

  it("24 hours end it in spite of steps", async () => {
    const id = await posted();
    expect((await claim(id, keys.driver)).statusCode).toBe(200);
    let last = "";
    for (let t = 50 * MIN; t < FREE_CLAIM_MAX_HOLD_MS; t += 50 * MIN) {
      mockNowMs = START + t;
      const step = await event(id, keys.driver, "acknowledged");
      expect(step.statusCode, `step at ${t / MIN} min`).toBe(200);
      last = step.json().claimLapsesAt;
    }
    expect(last).toBe(iso(START + FREE_CLAIM_MAX_HOLD_MS));
    mockNowMs = START + FREE_CLAIM_MAX_HOLD_MS - 1000;
    expect(await statusOf(id)).toBe("claimed");
    mockNowMs = START + FREE_CLAIM_MAX_HOLD_MS + 1000;
    expect(await statusOf(id)).toBe("open");
  });
});

describe("who reads claimLapsesAt", () => {
  it("never a stranger, the poster, or anybody unsigned; the poster's own event answer lacks it", async () => {
    const id = await posted();
    expect((await claim(id, keys.driver)).statusCode).toBe(200);
    expect((await read(id, keys.driver)).json().claimLapsesAt).toBe(iso(START + HOUR));
    for (const key of [keys.poster, keys.stranger, undefined]) {
      const res = await read(id, key);
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty("claimLapsesAt");
      expect(res.body).not.toContain(iso(START + HOUR));
    }
    const posterNote = await event(id, keys.poster, "note");
    expect(posterNote.statusCode).toBe(200);
    expect(posterNote.json()).not.toHaveProperty("claimLapsesAt");
  });
});

describe("how many free-name claims one claimer holds", () => {
  it(`the ${MAX_OPEN_FREE_CLAIMS_PER_CLAIMER + 1}st is refused, and goes through after one has lapsed`, async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_FREE_CLAIMS_PER_CLAIMER + 2; i++) ids.push(await posted());
    // An older claim that will lapse first.
    expect((await claim(ids[0]!, keys.driver)).statusCode).toBe(200);
    mockNowMs = START + 30 * MIN;
    for (const id of ids.slice(1, MAX_OPEN_FREE_CLAIMS_PER_CLAIMER)) expect((await claim(id, keys.driver)).statusCode).toBe(200);
    const extra = ids[MAX_OPEN_FREE_CLAIMS_PER_CLAIMER]!;
    const refused = await claim(extra, keys.driver);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "open_claim_limit", limit: MAX_OPEN_FREE_CLAIMS_PER_CLAIMER });
    expect(refused.body).not.toContain("TEST_driver");
    expect(await statusOf(extra)).toBe("open");
    // Another caller is not counted against this claimer.
    expect((await claim(ids[MAX_OPEN_FREE_CLAIMS_PER_CLAIMER + 1]!, keys.stranger)).statusCode).toBe(200);
    // The first claim lapses: the next one goes through.
    mockNowMs = START + HOUR + 1000;
    expect((await claim(extra, keys.driver)).statusCode).toBe(200);
    const another = await posted();
    expect((await claim(another, keys.driver)).statusCode).toBe(409);
  });

  it("claims whose work has begun are still counted; delivering one, or the poster cancelling one, frees a place", async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_FREE_CLAIMS_PER_CLAIMER; i++) {
      const id = await posted();
      expect((await claim(id, keys.driver)).statusCode).toBe(200);
      expect((await event(id, keys.driver, "in_progress")).statusCode).toBe(200);
      ids.push(id);
    }
    // Past any lapse: work that has begun does not lapse and stays counted.
    mockNowMs = START + FREE_CLAIM_MAX_HOLD_MS + HOUR;
    const next = await posted();
    const refused = await claim(next, keys.driver);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "open_claim_limit", limit: MAX_OPEN_FREE_CLAIMS_PER_CLAIMER });
    expect(refused.json().message).toContain("deliver one");
    // The claimer cannot cancel; that is the poster's.
    expect((await event(ids[0]!, keys.driver, "cancelled")).statusCode).toBe(403);
    expect((await claim(next, keys.driver)).statusCode).toBe(409);
    expect((await event(ids[0]!, keys.driver, "delivered")).statusCode).toBe(200);
    expect((await claim(next, keys.driver)).statusCode).toBe(200);
    const last = await posted();
    expect((await claim(last, keys.driver)).statusCode).toBe(409);
    expect((await event(ids[1]!, keys.poster, "cancelled")).statusCode).toBe(200);
    expect((await claim(last, keys.driver)).statusCode).toBe(200);
  });

  it("the courier route: a picked-up job stays counted until it is delivered", async () => {
    const job = (deliveryId: string) => ({ deliveryId, pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1, lng: 2 }, feeUSD: 5 });
    const cClaim = (id: string) =>
      app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(keys.driver), payload: { driverAgent: "TEST-free-driver" } });
    const cEvent = (id: string, kind: string) =>
      app.inject({ method: "POST", url: `/api/courier-jobs/${id}/events`, headers: as(keys.driver), payload: { event: kind, note: "TEST" } });
    const post = async (id: string) =>
      expect((await app.inject({ method: "POST", url: "/api/courier-jobs", headers: as(keys.poster), payload: job(id) })).statusCode).toBe(201);
    for (let i = 0; i < MAX_OPEN_FREE_CLAIMS_PER_CLAIMER; i++) {
      await post(`TEST-d-held-${i}`);
      expect((await cClaim(`TEST-d-held-${i}`)).statusCode).toBe(200);
      expect((await cEvent(`TEST-d-held-${i}`, "pickup")).statusCode).toBe(200);
    }
    await post("TEST-d-next");
    const refused = await cClaim("TEST-d-next");
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "open_claim_limit", limit: MAX_OPEN_FREE_CLAIMS_PER_CLAIMER });
    expect((await cEvent("TEST-d-held-0", "delivered")).statusCode).toBe(200);
    expect((await cClaim("TEST-d-next")).statusCode).toBe(200);
  });

  it("claims under a machine the caller operates stay outside: not counted, never lapse, no claimLapsesAt", async () => {
    const bound: string[] = [];
    for (let i = 0; i < 3; i++) bound.push(await posted());
    for (let i = 0; i < MAX_OPEN_FREE_CLAIMS_PER_CLAIMER; i++) expect((await claim(await posted(), keys.operator)).statusCode).toBe(200);
    expect((await claim(await posted(), keys.operator)).statusCode).toBe(409);
    for (const id of bound) {
      const res = await claim(id, keys.operator, KERNEL);
      expect(res.statusCode).toBe(200);
      expect(res.json().claimLapsesAt).toBeNull();
    }
    mockNowMs = START + FREE_CLAIM_MAX_HOLD_MS + HOUR;
    for (const id of bound) {
      expect(await statusOf(id)).toBe("claimed");
      expect((await read(id, keys.operator)).json().claimLapsesAt).toBeNull();
    }
  });
});

describe("a courier job whose chosen id is refused by name", () => {
  const job = (deliveryId: string) => ({ deliveryId, pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1, lng: 2 }, feeUSD: 5 });

  it("an id another poster used answers 409 offer_key_taken", async () => {
    expect((await app.inject({ method: "POST", url: "/api/courier-jobs", headers: as(keys.poster), payload: job("TEST-d-twice") })).statusCode).toBe(201);
    const res = await app.inject({ method: "POST", url: "/api/courier-jobs", headers: as(keys.stranger), payload: job("TEST-d-twice") });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("offer_key_taken");
    expect(res.body).not.toContain("TEST_poster");
  });

  it("a reserved key answers 400 offer_key_reserved", async () => {
    const STAND_IN_reserved = { ok: false as const, reason: "offer_key_reserved" as const, error: "TEST reserved" };
    const spy = vi.spyOn(getJobOffersStore(), "create").mockResolvedValueOnce(STAND_IN_reserved);
    try {
      const res = await app.inject({ method: "POST", url: "/api/courier-jobs", headers: as(keys.poster), payload: job("TEST-d-reserved") });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "offer_key_reserved", message: "TEST reserved" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the arrival time the claimer gives (etaMin) counts", () => {
  const routes = {
    "job offer": async (etaMin: unknown, omit = false, extra: Record<string, unknown> = {}) => {
      const id = await posted(extra.pickupReadyAt ? { capabilityType: "courier.dispatch", requirements: extra } : {});
      const payload: Record<string, unknown> = { kernelId: "TEST-free-driver" };
      if (!omit) payload.etaMin = etaMin;
      const res = await app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(keys.driver), payload });
      return { id, res, status: async () => statusOf(id), step: (kind: string) => event(id, keys.driver, kind) };
    },
    courier: async (etaMin: unknown, omit = false, extra: Record<string, unknown> = {}) => {
      const id = `TEST-d-eta-${Math.random().toString(36).slice(2, 10)}`;
      const made = await app.inject({
        method: "POST", url: "/api/courier-jobs", headers: as(keys.poster),
        payload: { deliveryId: id, pickup: { lat: 1, lng: 1 }, dropoff: { lat: 1, lng: 2 }, feeUSD: 5, ...extra },
      });
      expect(made.statusCode, made.body).toBe(201);
      // A courier job without a ready time stays posted two hours; this one stays long enough to see the lapse.
      const longer = await app.inject({
        method: "PATCH", url: `/api/courier-jobs/${id}`, headers: as(keys.poster),
        payload: { validUntil: iso(START + 30 * 24 * HOUR) },
      });
      expect(longer.statusCode, longer.body).toBe(200);
      const payload: Record<string, unknown> = { driverAgent: "TEST-free-driver" };
      if (!omit) payload.etaMin = etaMin;
      const res = await app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: as(keys.driver), payload });
      const status = async () =>
        (await app.inject({ method: "GET", url: `/api/courier-jobs/${id}`, headers: as(keys.poster) })).json().job.status as string;
      const step = (kind: string) =>
        app.inject({ method: "POST", url: `/api/courier-jobs/${id}/events`, headers: as(keys.driver), payload: { event: kind, note: "TEST" } });
      return { id, res, status, step };
    },
  } as const;
  const OPEN = { "job offer": "open", courier: "open" } as const;

  for (const [name, make] of Object.entries(routes) as [keyof typeof routes, (typeof routes)[keyof typeof routes]][]) {
    it(`${name}: etaMin 75 holds after 2:14 and is open after 2:16`, async () => {
      const c = await make(75);
      expect(c.res.statusCode, c.res.body).toBe(200);
      expect(c.res.json().claimLapsesAt).toBe(iso(START + 75 * MIN + FREE_CLAIM_LAPSE_MS));
      mockNowMs = START + 2 * HOUR + 14 * MIN;
      expect(await c.status()).not.toBe(OPEN[name]);
      mockNowMs = START + 2 * HOUR + 16 * MIN;
      expect(await c.status()).toBe(OPEN[name]);
    });

    it(`${name}: an etaMin of a million minutes ends at the 24-hour cap`, async () => {
      const c = await make(1_000_000);
      expect(c.res.statusCode, c.res.body).toBe(200);
      expect(c.res.json().claimLapsesAt).toBe(iso(START + FREE_CLAIM_MAX_HOLD_MS));
      mockNowMs = START + FREE_CLAIM_MAX_HOLD_MS - MIN;
      expect(await c.status()).not.toBe(OPEN[name]);
      mockNowMs = START + FREE_CLAIM_MAX_HOLD_MS + MIN;
      expect(await c.status()).toBe(OPEN[name]);
    });

    for (const [label, value, omit] of [["0", 0, false], ["-5", -5, false], ['"75"', "75", false], ["null", null, false], ["missing", undefined, true]] as const) {
      it(`${name}: etaMin ${label} counts as none (the hour from the claim)`, async () => {
        const c = await make(value, omit);
        expect(c.res.statusCode, c.res.body).toBe(200);
        expect(c.res.json().claimLapsesAt).toBe(iso(START + FREE_CLAIM_LAPSE_MS));
        mockNowMs = START + 59 * MIN;
        expect(await c.status()).not.toBe(OPEN[name]);
        mockNowMs = START + 61 * MIN;
        expect(await c.status()).toBe(OPEN[name]);
      });
    }

    it(`${name}: a later pickupReadyAt wins over etaMin`, async () => {
      const c = await make(75, false, { pickupReadyAt: iso(START + 3 * HOUR) });
      expect(c.res.statusCode, c.res.body).toBe(200);
      expect(c.res.json().claimLapsesAt).toBe(iso(START + 4 * HOUR));
    });

    // The courier route has no step that keeps a claim `claimed` (its `pickup` begins the work).
    if (name === "job offer") it(`${name}: a later step wins over etaMin`, async () => {
      const c = await make(75);
      mockNowMs = START + 2 * HOUR;
      const st = await c.step("acknowledged");
      expect(st.statusCode, st.body).toBe(200);
      mockNowMs = START + 2 * HOUR + 59 * MIN;
      expect(await c.status()).not.toBe(OPEN[name]);
      mockNowMs = START + 3 * HOUR + MIN;
      expect(await c.status()).toBe(OPEN[name]);
    });
  }

  it("a lapsed claim made again by somebody else follows the new claimer's etaMin", async () => {
    const id = await posted();
    expect((await app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(keys.driver), payload: { kernelId: "TEST-free-driver", etaMin: 300 } })).statusCode).toBe(200);
    mockNowMs = START + 6 * HOUR + MIN;
    const again = await app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers: as(keys.stranger), payload: { kernelId: "TEST-free-other", etaMin: 30 } });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().claimLapsesAt).toBe(iso(mockNowMs + 30 * MIN + FREE_CLAIM_LAPSE_MS));
  });
});
