/**
 * POST /api/job-offers/:id/claim names only a kernel the caller operates.
 *
 * The operator work list only offers callers their own kernels; the claim holds the same line.
 * A claim in the name of a registered kernel the caller does not operate is refused (403), a
 * failed kernel read is refused (503), and either refusal writes nothing. A kernel id that is
 * not registered (a courier driver agent name, for example) claims exactly as before.
 *
 * Seeded kernels: kernel-nyc is operated by 0x1111…1111, kernel-sf by 0x2222…2222.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { initStore, closeStore } from "../db.js";
import {
  initJobOffersStore,
  getJobOffersStore,
  _resetJobOffersStoreForTests,
} from "../services/job-offers-store.js";

const WALLET_A = "0x1111111111111111111111111111111111111111"; // operates kernel-nyc
const WALLET_B = "0x2222222222222222222222222222222222222222"; // operates kernel-sf

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const wallet = req.headers["x-test-wallet"];
    if (typeof wallet === "string") {
      req.provenWallet = wallet.toLowerCase();
      req.provenWalletVia = "siwe-session";
    }
  });
  await app.register(jobOffersRoutes);
  await app.ready();
  return app;
}

async function createOffer(id: string): Promise<void> {
  const result = await getJobOffersStore().create({
    id,
    capabilityType: "fdm.print",
    requirements: {
      material: "PLA",
      nozzleMm: 0.4,
      layerHeightMm: 0.2,
      partFile: "ipfs://synthetic-part",
      quantity: 1,
    },
    pricing: { amount: 12, currency: "USD", model: "fixed" },
  });
  expect(result.ok).toBe(true);
}

function claim(app: FastifyInstance, id: string, wallet: string, kernelId: string) {
  return app.inject({
    method: "POST",
    url: `/api/job-offers/${id}/claim`,
    headers: { "x-test-wallet": wallet },
    payload: { kernelId },
  });
}

let app: FastifyInstance | undefined;

beforeEach(() => {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: true });
  _resetJobOffersStoreForTests();
  initJobOffersStore();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  closeStore();
  _resetJobOffersStoreForTests();
});

describe("POST /api/job-offers/:id/claim — the claimed kernel must be the caller's", () => {
  it("refuses a registered kernel the caller does not operate, and writes nothing", async () => {
    app = await buildApp();
    await createOffer("fdm-1");

    const res = await claim(app, "fdm-1", WALLET_A, "kernel-sf");
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.error).toBe("forbidden");
    expect(body.reason).toBe("not_kernel_operator");

    const view = await app.inject({ method: "GET", url: "/api/job-offers/fdm-1" });
    expect(view.statusCode).toBe(200);
    const { offer, events } = view.json();
    expect(offer.status).toBe("open");
    expect(offer.claimedByKernelId).toBeNull();
    expect(events.map((e: { event: string }) => e.event)).toEqual(["posted"]);
  });

  it("lets the kernel's operator claim in its name", async () => {
    app = await buildApp();
    await createOffer("fdm-2");

    const res = await claim(app, "fdm-2", WALLET_B, "kernel-sf");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.offer.status).toBe("claimed");
    expect(body.offer.claimedByKernelId).toBe("kernel-sf");

    const events = getJobOffersStore().getEvents("fdm-2");
    expect(events.filter((e) => e.event === "claimed")).toHaveLength(1);
  });

  it("keeps today's behaviour for a kernel id that is not registered", async () => {
    app = await buildApp();
    await createOffer("fdm-3");

    const res = await claim(app, "fdm-3", WALLET_A, "kernel-driver-7");
    expect(res.statusCode).toBe(200);
    expect(res.json().offer.claimedByKernelId).toBe("kernel-driver-7");
  });

  it("refuses with 503 when the kernel cannot be read, and writes nothing", async () => {
    app = await buildApp();
    await createOffer("fdm-4");

    closeStore();
    const res = await claim(app, "fdm-4", WALLET_A, "kernel-nyc");
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("read_failed");

    const store = getJobOffersStore();
    const offer = store.get("fdm-4")!;
    expect(offer.status).toBe("open");
    expect(offer.claimedByKernelId).toBeNull();
    expect(store.getEvents("fdm-4").some((e) => e.event === "claimed")).toBe(false);
  });
});
