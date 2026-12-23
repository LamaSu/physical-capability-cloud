import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { OperatorWorkDTO, OperatorWorkItem } from "@pcc/spec";
import { initStore, closeStore } from "../../db.js";
import { operatorWorkRoutes } from "../../routes/operator-work.js";
import { jobOffersRoutes } from "../../routes/job-offers.js";
import {
  _resetJobOffersStoreForTests,
  initJobOffersStore,
  type CreateJobOfferInput,
  type JobOffer,
  type JobOfferEvent,
  type JobOffersStore,
} from "../../services/job-offers-store.js";

const OPERATOR_NYC = "0x1111111111111111111111111111111111111111";
const headers = { "x-test-wallet": OPERATOR_NYC };

let app: FastifyInstance;
let store: JobOffersStore;
let clockMs: number;

beforeEach(async () => {
  _resetJobOffersStoreForTests();
  clockMs = Date.parse("2026-12-23T12:00:00.000Z");
  store = initJobOffersStore({ now: () => new Date(clockMs) });
  // The read model uses Date too; keep its accept-by check on the same clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clockMs);

  process.env.PCC_DB_PATH = ":memory:";
  const db = initStore({ seed: true });
  for (const job of db.repos.jobs.findByKernel("kernel-nyc")) {
    db.repos.jobs.update(job.id, { status: "completed" });
  }

  app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const wallet = req.headers["x-test-wallet"];
    if (typeof wallet === "string") {
      req.provenWallet = wallet.toLowerCase();
      req.provenWalletVia = "siwe-session";
    }
  });
  await app.register(operatorWorkRoutes);
  await app.register(jobOffersRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  closeStore();
  _resetJobOffersStoreForTests();
  vi.useRealTimers();
});

function advance(ms: number) {
  clockMs += ms;
  vi.setSystemTime(clockMs);
}

async function createOffer(id: string, overrides: Partial<CreateJobOfferInput> = {}) {
  const result = await store.create({
    id,
    capabilityType: "fdm",
    requirements: { title: "Synthetic FDM test offer" },
    pricing: { amount: 10, currency: "USDC", model: "fixed" },
    ...overrides,
  });
  expect(result).toMatchObject({
    ok: true,
    created: true,
    offer: { id, status: "open", claimedByKernelId: null },
  });
  return id;
}

const get = (url: string) => app.inject({ method: "GET", url, headers });
const claim = (path: string) => app.inject({
  method: "POST", url: path, headers, payload: { kernelId: "kernel-nyc" },
});

async function readOffer(offerId: string) {
  const res = await get(`/api/job-offers/${offerId}`);
  expect(res.statusCode).toBe(200);
  return res.json<{ offer: JobOffer; events: JobOfferEvent[] }>();
}

async function readClaimPage(offerId: string) {
  const res = await get("/api/operator/work?limit=1");
  expect(res.statusCode).toBe(200);
  const page = res.json<OperatorWorkDTO>();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ refs: { offerId }, phase: "offered", mine: false });
  const action = page.items[0]!.actions.find((a) => a.op === "claim");
  expect(action).toEqual({
    op: "claim",
    allowed: true,
    reasonIfNot: null,
    kernelIds: ["kernel-nyc"],
    route: { method: "POST", path: `/api/job-offers/${offerId}/claim` },
  });
  expect(page.nextOffset).toBe(1);
  expect(page.snapshot).toEqual(expect.any(String));
  expect(page.snapshot.length).toBeGreaterThan(0);
  return { snapshot: page.snapshot, claimPath: action!.route.path };
}

function hasAllowedClaim(items: OperatorWorkItem[], offerId: string) {
  return items.some((item) => item.refs.offerId === offerId &&
    item.actions.some((action) => action.op === "claim" && action.allowed));
}

async function expectExpiredClaimRefused(
  offerId: string,
  claimPath: string,
  snapshot: string,
  reason: "heartbeat_lost" | "ttl_passed",
) {
  const refused = await claim(claimPath);
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({ error: "not_open", currentStatus: "expired" });

  const detail = await readOffer(offerId);
  expect(detail.offer).toMatchObject({ status: "expired", claimedByKernelId: null });
  expect(detail.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: "expired", reason }),
  ]));
  expect(detail.events.filter((event) => event.event === "claimed")).toHaveLength(0);

  const continued = await get(`/api/operator/work?limit=1&offset=1&snapshot=${encodeURIComponent(snapshot)}`);
  expect(continued.statusCode).toBe(409);
  expect(continued.json()).toMatchObject({ error: "list_changed", snapshot: expect.any(String) });
  expect(continued.json().snapshot).not.toBe(snapshot);

  const fresh = await get("/api/operator/work");
  expect(fresh.statusCode).toBe(200);
  expect(hasAllowedClaim(fresh.json<OperatorWorkDTO>().items, offerId)).toBe(false);
}

describe("stale operator work pages grant no claim", () => {
  it("refuses a repeated claim from an old page while preserving the list snapshot", async () => {
    const offerId = await createOffer("synthetic-repeated-claim");
    const { snapshot, claimPath } = await readClaimPage(offerId);

    const first = await claim(claimPath);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      ok: true, offer: { id: offerId, status: "claimed", claimedByKernelId: "kernel-nyc" },
    });
    const repeated = await claim(claimPath);
    expect(repeated.statusCode).toBe(409);
    expect(repeated.json()).toMatchObject({ error: "not_open", currentStatus: "claimed" });
    const detail = await readOffer(offerId);
    expect(detail.events.filter((event) => event.event === "claimed")).toHaveLength(1);

    // The caller's claim keeps job_offer:<id> ahead of the completed jobs.
    const continued = await get(`/api/operator/work?limit=1&offset=1&snapshot=${encodeURIComponent(snapshot)}`);
    expect(continued.statusCode).toBe(200);
    const next = continued.json<OperatorWorkDTO>();
    expect(next.snapshot).toBe(snapshot);
    expect(next.offset).toBe(1);
    expect(next.items).toHaveLength(1);
    expect(hasAllowedClaim(next.items, offerId)).toBe(false);

    const fresh = await get("/api/operator/work");
    expect(fresh.statusCode).toBe(200);
    const mine = fresh.json<OperatorWorkDTO>().items.find((item) => item.refs.offerId === offerId);
    expect(mine).toMatchObject({ mine: true, refs: { offerId } });
    expect(mine!.actions.some((action) => action.op === "claim")).toBe(false);
  });

  it("refuses the old page's claim after the poster heartbeat lapses", async () => {
    const offerId = await createOffer("synthetic-heartbeat-loss", { requireHeartbeat: true });
    const { snapshot, claimPath } = await readClaimPage(offerId);

    advance(6 * 60 * 1000);
    expect((await store.sweep()).expired).toBeGreaterThanOrEqual(1);
    await expectExpiredClaimRefused(offerId, claimPath, snapshot, "heartbeat_lost");
  });

  it("refuses the old page's claim after the 60-second accept-by time passes", async () => {
    const offerId = await createOffer("synthetic-ttl-passed", {
      validUntilIso: new Date(clockMs + 60 * 1000).toISOString(),
    });
    const { snapshot, claimPath } = await readClaimPage(offerId);

    advance(2 * 60 * 1000);
    expect((await store.sweep()).expired).toBeGreaterThanOrEqual(1);
    await expectExpiredClaimRefused(offerId, claimPath, snapshot, "ttl_passed");
  });

  it("leaves the offer status, claimant and events unchanged after two work reads", async () => {
    const offerId = await createOffer("synthetic-read-only");
    // HTTP JSON gives a detached snapshot, so later mutations cannot alter it.
    const before = await readOffer(offerId);
    expect(before.offer).toMatchObject({ status: "open", claimedByKernelId: null });
    expect(before.events.map((event) => event.event)).toEqual(["posted"]);

    for (let i = 0; i < 2; i++) {
      const res = await get("/api/operator/work");
      expect(res.statusCode).toBe(200);
      expect(res.json<OperatorWorkDTO>().items).toEqual(expect.arrayContaining([
        expect.objectContaining({ refs: { offerId }, phase: "offered", mine: false }),
      ]));
    }

    const after = await readOffer(offerId);
    expect(after.offer.status).toBe(before.offer.status);
    expect(after.offer.claimedByKernelId).toBe(before.offer.claimedByKernelId);
    expect(after.events).toEqual(before.events);
  });
});
