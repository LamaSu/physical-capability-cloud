/**
 * An offer claim cannot name a registered kernel the caller does not operate. Covers
 * POST /api/job-offers/:id/claim (kernelId) and POST /api/courier-jobs/:id/claim (driverAgent,
 * which the courier store passes through as the claim's kernelId).
 *
 * Seed: kernel-nyc is operated by 0x1111…1111, kernel-sf by 0x2222…2222. Unregistered ids
 * (courier driver names) keep today's behaviour. A refused claim writes nothing.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { initStore, closeStore } from "../db.js";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import {
  _resetJobOffersStoreForTests,
  initJobOffersStore,
  type JobOffer,
  type JobOfferEvent,
} from "../services/job-offers-store.js";

const OPERATOR_NYC = "0x1111111111111111111111111111111111111111";
const OPERATOR_SF = "0x2222222222222222222222222222222222222222";
const NOT_KERNEL_OPERATOR = { error: "forbidden", reason: "not_kernel_operator" };

let app: FastifyInstance;

beforeEach(async () => {
  _resetJobOffersStoreForTests();
  initJobOffersStore();
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: true });

  app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const wallet = req.headers["x-test-wallet"];
    if (typeof wallet === "string") {
      req.provenWallet = wallet.toLowerCase();
      req.provenWalletVia = "siwe-session";
    }
  });
  await app.register(jobOffersRoutes);
  await app.register(courierJobsRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  closeStore(); // a no-op when a test already closed the store
  _resetJobOffersStoreForTests();
});

async function postOffer(id: string) {
  const res = await app.inject({
    method: "POST", url: "/api/job-offers", headers: { "x-test-wallet": OPERATOR_SF },
    payload: {
      id,
      capabilityType: "fdm",
      requirements: { title: "Synthetic FDM test offer" },
      pricing: { amount: 10, currency: "USDC", model: "fixed" },
    },
  });
  expect(res.statusCode).toBe(201);
  return id;
}

async function postCourierJob(deliveryId: string) {
  const res = await app.inject({
    method: "POST", url: "/api/courier-jobs", headers: { "x-test-wallet": OPERATOR_SF },
    payload: { deliveryId, pickup: { name: "A" }, dropoff: { name: "B" } },
  });
  expect(res.statusCode).toBe(201);
  return deliveryId;
}

const claimOffer = (id: string, wallet: string, kernelId: string) => app.inject({
  method: "POST", url: `/api/job-offers/${id}/claim`, headers: { "x-test-wallet": wallet },
  payload: { kernelId },
});

const claimCourier = (id: string, wallet: string, driverAgent: string) => app.inject({
  method: "POST", url: `/api/courier-jobs/${id}/claim`, headers: { "x-test-wallet": wallet },
  payload: { driverAgent },
});

async function readOffer(id: string) {
  const res = await app.inject({ method: "GET", url: `/api/job-offers/${id}` });
  expect(res.statusCode).toBe(200);
  return res.json<{ offer: JobOffer; events: JobOfferEvent[] }>();
}

async function expectStillOpen(id: string) {
  const { offer, events } = await readOffer(id);
  expect(offer.status).toBe("open");
  expect(offer.claimedByKernelId).toBeNull();
  expect(events.map((e) => e.event)).toEqual(["posted"]);
}

describe("POST /api/job-offers/:id/claim names a kernel the caller operates", () => {
  it("refuses a registered kernel the caller does not operate and writes nothing", async () => {
    const id = await postOffer("offer-sf");
    const res = await claimOffer(id, OPERATOR_NYC, "kernel-sf");
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject(NOT_KERNEL_OPERATOR);
    await expectStillOpen(id);
  });

  it("lets the caller claim with a kernel they operate, after a refused claim", async () => {
    const id = await postOffer("offer-nyc");
    expect((await claimOffer(id, OPERATOR_NYC, "kernel-sf")).statusCode).toBe(403);
    const res = await claimOffer(id, OPERATOR_NYC, "kernel-nyc");
    expect(res.statusCode).toBe(200);
    expect(res.json().offer).toMatchObject({ status: "claimed", claimedByKernelId: "kernel-nyc" });
  });

  it("lets an unregistered kernel id through, as today", async () => {
    const id = await postOffer("offer-unregistered");
    const res = await claimOffer(id, OPERATOR_NYC, "kernel-driver-7");
    expect(res.statusCode).toBe(200);
    expect(res.json().offer).toMatchObject({ status: "claimed", claimedByKernelId: "kernel-driver-7" });
  });

  it("lets kernel-sf's operator claim with kernel-sf", async () => {
    const id = await postOffer("offer-sf-own");
    const res = await claimOffer(id, OPERATOR_SF, "kernel-sf");
    expect(res.statusCode).toBe(200);
    expect(res.json().offer).toMatchObject({ status: "claimed", claimedByKernelId: "kernel-sf" });
  });

  it("refuses with 503 when the kernel cannot be read, and writes nothing", async () => {
    const id = await postOffer("offer-read-fails");
    closeStore();
    const res = await claimOffer(id, OPERATOR_SF, "kernel-sf");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "read_failed" });
    await expectStillOpen(id);
  });
});

describe("POST /api/courier-jobs/:id/claim names a kernel the caller operates", () => {
  it("refuses driverAgent naming a registered kernel the caller does not operate; a driver name passes", async () => {
    const id = await postCourierJob("courier-sf");
    const refused = await claimCourier(id, OPERATOR_NYC, "kernel-sf");
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject(NOT_KERNEL_OPERATOR);
    await expectStillOpen(id);

    const res = await claimCourier(id, OPERATOR_NYC, "driver-7");
    expect(res.statusCode).toBe(200);
    expect(res.json().job).toMatchObject({ status: "claimed", claimedBy: "driver-7" });
  });
});
