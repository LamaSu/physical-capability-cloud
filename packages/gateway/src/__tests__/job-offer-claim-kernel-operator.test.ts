/**
 * A claim may name a registered kernel only with proof of its operator wallet
 * (services/offer-claim-kernel.ts).
 *
 * POST /api/job-offers/:id/claim (body.kernelId) and POST /api/courier-jobs/:id/claim
 * (body.driverAgent, passed through as the claim's kernelId) refuse to name a registered kernel
 * unless the caller holds the admin secret or a proven wallet equal to the kernel's
 * operatorAddress. A claimed identity (an API key's operatorId, a session's userId) is never
 * enough. Unregistered ids claim as before; a failed kernel read refuses with 503.
 *
 * The seeded store has kernel-nyc operated by 0x1111…1111 and kernel-sf by 0x2222…2222.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import { initJobOffersStore, _resetJobOffersStoreForTests } from "../services/job-offers-store.js";
import { initCourierJobsStore, _resetCourierJobsStoreForTests } from "../services/courier-jobs-store.js";
import { closeStore, initStore } from "../db.js";

const NYC_WALLET = "0x1111111111111111111111111111111111111111";
const SF_WALLET = "0x2222222222222222222222222222222222222222";
const ADMIN_KEY = "offer-claim-kernel-admin";

let app: FastifyInstance;
let savedAdminKey: string | undefined;
let savedDbPath: string | undefined;

async function buildApp(): Promise<FastifyInstance> {
  const a = Fastify({ logger: false });
  a.addHook("onRequest", async (req) => {
    const text = (name: string) => {
      const v = req.headers[name];
      return typeof v === "string" ? v : undefined;
    };
    const wallet = text("x-test-wallet");
    if (wallet !== undefined) {
      req.provenWallet = wallet.toLowerCase();
      req.provenWalletVia = "siwe-session";
    }
    const operatorId = text("x-test-operator");
    if (operatorId !== undefined) (req as unknown as { operatorId: string }).operatorId = operatorId;
    const userId = text("x-test-user");
    if (userId !== undefined) (req as unknown as { userId: string }).userId = userId;
    const key = text("x-test-key");
    if (key !== undefined) req.apiKeyId = key;
  });
  await a.register(jobOffersRoutes);
  await a.register(courierJobsRoutes);
  await a.ready();
  return a;
}

beforeEach(async () => {
  savedAdminKey = process.env.PCC_ADMIN_KEY;
  savedDbPath = process.env.PCC_DB_PATH;
  process.env.PCC_ADMIN_KEY = ADMIN_KEY;
  process.env.PCC_DB_PATH = ":memory:";
  closeStore();
  initStore({ seed: true });
  _resetJobOffersStoreForTests();
  _resetCourierJobsStoreForTests();
  initJobOffersStore();
  initCourierJobsStore();
  app = await buildApp();
});

afterEach(async () => {
  await app?.close();
  closeStore();
  _resetJobOffersStoreForTests();
  _resetCourierJobsStoreForTests();
  if (savedAdminKey === undefined) delete process.env.PCC_ADMIN_KEY;
  else process.env.PCC_ADMIN_KEY = savedAdminKey;
  if (savedDbPath === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = savedDbPath;
});

// ── Helpers ────────────────────────────────────────────────────────────────

async function postOffer(): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/job-offers",
    headers: { "x-test-wallet": SF_WALLET },
    payload: {
      capabilityType: "lab.hplc",
      requirements: { sampleCount: 3 },
      pricing: { amount: 0, currency: "TEST", model: "quote-required" },
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function claimOffer(id: string, kernelId: string, headers: Record<string, string>) {
  return app.inject({ method: "POST", url: `/api/job-offers/${id}/claim`, headers, payload: { kernelId } });
}

/** Read the offer as its poster (a party), so status and claimedByKernelId are served. */
async function readOffer(id: string) {
  const res = await app.inject({ method: "GET", url: `/api/job-offers/${id}`, headers: { "x-test-wallet": SF_WALLET } });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  return { offer: body.offer, events: (body.events as Array<{ event: string }>).map((e) => e.event) };
}

async function expectStillOpen(id: string) {
  const { offer, events } = await readOffer(id);
  expect(offer.status).toBe("open");
  expect(offer.claimedByKernelId).toBeNull();
  expect(events).toEqual(["posted"]);
}

function expectOperatorProofRefusal(res: { statusCode: number; json: () => any }) {
  expect(res.statusCode).toBe(403);
  expect(res.json()).toMatchObject({ error: "forbidden", reason: "operator_proof_required" });
}

// ── POST /api/job-offers/:id/claim ─────────────────────────────────────────

describe("POST /api/job-offers/:id/claim names a registered kernel only with operator proof", () => {
  it("refuses a proven wallet naming a kernel another wallet operates", async () => {
    const id = await postOffer();
    const res = await claimOffer(id, "kernel-sf", { "x-test-wallet": NYC_WALLET });
    expectOperatorProofRefusal(res);
    await expectStillOpen(id);
  });

  it("refuses a key whose claimed operatorId is the kernel's operator, without proof", async () => {
    const id = await postOffer();
    const res = await claimOffer(id, "kernel-sf", { "x-test-operator": SF_WALLET, "x-test-key": "key-claimed-sf" });
    expectOperatorProofRefusal(res);
    await expectStillOpen(id);
  });

  it("refuses a session whose userId is the kernel's operator, without proof", async () => {
    const id = await postOffer();
    const res = await claimOffer(id, "kernel-sf", { "x-test-user": SF_WALLET, "x-test-key": "key-session-sf" });
    expectOperatorProofRefusal(res);
    await expectStillOpen(id);
  });

  it("accepts the kernel's proven operator wallet", async () => {
    const id = await postOffer();
    const res = await claimOffer(id, "kernel-sf", { "x-test-wallet": SF_WALLET });
    expect(res.statusCode).toBe(200);
    expect(res.json().offer.status).toBe("claimed");
    expect(res.json().offer.claimedByKernelId).toBe("kernel-sf");
    const { offer } = await readOffer(id);
    expect(offer.status).toBe("claimed");
    expect(offer.claimedByKernelId).toBe("kernel-sf");
  });

  it("lets a proven wallet claim with its own kernel after being refused another's", async () => {
    const id = await postOffer();
    const refused = await claimOffer(id, "kernel-sf", { "x-test-wallet": NYC_WALLET });
    expectOperatorProofRefusal(refused);
    const accepted = await claimOffer(id, "kernel-nyc", { "x-test-wallet": NYC_WALLET });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().offer.claimedByKernelId).toBe("kernel-nyc");
  });

  it("lets a claimed key name an unregistered id, as before", async () => {
    const id = await postOffer();
    const res = await claimOffer(id, "kernel-driver-7", { "x-test-key": "key-driver-7" });
    expect(res.statusCode).toBe(200);
    expect(res.json().offer.status).toBe("claimed");
    expect(res.json().offer.claimedByKernelId).toBe("kernel-driver-7");
  });

  it("refuses with 503 when the kernel cannot be read, and writes nothing", async () => {
    const id = await postOffer();
    closeStore();
    const res = await claimOffer(id, "kernel-sf", { "x-test-wallet": SF_WALLET });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "read_failed" });
    await expectStillOpen(id);
  });

  it("accepts the admin secret naming any registered kernel", async () => {
    const id = await postOffer();
    const res = await claimOffer(id, "kernel-sf", { "x-admin-key": ADMIN_KEY, "x-test-key": "key-admin" });
    expect(res.statusCode).toBe(200);
    expect(res.json().offer.claimedByKernelId).toBe("kernel-sf");
  });
});

// ── POST /api/courier-jobs/:id/claim ───────────────────────────────────────

let courierSeq = 0;

async function postCourierJob(): Promise<string> {
  const deliveryId = `courier-claim-${++courierSeq}`;
  const res = await app.inject({
    method: "POST",
    url: "/api/courier-jobs",
    headers: { "x-test-wallet": SF_WALLET },
    payload: { deliveryId, pickup: { name: "A" }, dropoff: { name: "B" } },
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function claimCourier(id: string, driverAgent: string, headers: Record<string, string>) {
  return app.inject({ method: "POST", url: `/api/courier-jobs/${id}/claim`, headers, payload: { driverAgent } });
}

async function expectCourierStillOpen(id: string) {
  const res = await app.inject({ method: "GET", url: `/api/courier-jobs/${id}`, headers: { "x-test-wallet": SF_WALLET } });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.job.status).toBe("open");
  expect(body.job.claimedBy ?? null).toBeNull();
  expect((body.events as Array<{ event: string }>).map((e) => e.event)).toEqual(["posted"]);
}

describe("POST /api/courier-jobs/:id/claim names a registered kernel only with operator proof", () => {
  it("refuses a proven wallet naming a kernel another wallet operates", async () => {
    const id = await postCourierJob();
    const res = await claimCourier(id, "kernel-sf", { "x-test-wallet": NYC_WALLET });
    expectOperatorProofRefusal(res);
    await expectCourierStillOpen(id);
  });

  it("refuses a claimed key naming a registered kernel", async () => {
    const id = await postCourierJob();
    const res = await claimCourier(id, "kernel-sf", { "x-test-operator": SF_WALLET, "x-test-key": "key-claimed-sf" });
    expectOperatorProofRefusal(res);
    await expectCourierStillOpen(id);
  });

  it("lets a claimed key name a driver that is not a registered kernel, as before", async () => {
    const id = await postCourierJob();
    const res = await claimCourier(id, "driver-7", { "x-test-key": "key-driver-7" });
    expect(res.statusCode).toBe(200);
    expect(res.json().job.status).toBe("claimed");
    expect(res.json().job.claimedBy).toBe("driver-7");
  });
});
