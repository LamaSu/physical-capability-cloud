/**
 * The public kernel reads and the kernel agent-package routes, walked with a stranger's proven
 * wallet and with nobody signed in: an operator shows as a wallet or as nothing, and an id
 * that cannot sit inside a string literal is never written into code.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { kernelRoutes } from "../routes/kernels.js";
import { kernelAgentPackageRoutes } from "../routes/kernel-agent-package.js";

const EMAIL_KERNEL = "TEST-k-email";
const WALLET_KERNEL = "TEST-k-wallet";
const EMAIL = "TEST_operator@example.invalid";
let app: FastifyInstance;

beforeEach(async () => {
  app = await walkApp(kernelRoutes, kernelAgentPackageRoutes);
  seedKernel(EMAIL_KERNEL, EMAIL);
  seedKernel(WALLET_KERNEL, OWNER);
});
afterEach(async () => { await closeWalkApp(app); });

describe("the public kernel list shows a wallet as the operator, or nothing", () => {
  it("never serves an e-mail address, to a stranger or to nobody", async () => {
    for (const headers of [NOBODY, PROVEN(STRANGER)]) {
      const list = await app.inject({ method: "GET", url: "/api/kernels", headers });
      expect(list.statusCode).toBe(200);
      expect(list.body).not.toContain(EMAIL);
      const rows = (list.json().kernels ?? list.json().items ?? list.json()) as Array<{ id: string; operatorAddress: string | null }>;
      expect(rows.find((k) => k.id === EMAIL_KERNEL)?.operatorAddress).toBeNull();
      expect(rows.find((k) => k.id === WALLET_KERNEL)?.operatorAddress).toBe(OWNER);
      const one = await app.inject({ method: "GET", url: `/api/kernels/${EMAIL_KERNEL}`, headers });
      expect(one.body).not.toContain(EMAIL);
    }
  });
});

describe("kernel agent-package routes", () => {
  it("a stranger and nobody cannot write the configuration; reads leak no operator e-mail", async () => {
    for (const headers of [NOBODY, PROVEN(STRANGER)]) {
      const put = await app.inject({ method: "PUT", url: `/api/kernels/${WALLET_KERNEL}/agent-package/configure`, headers, payload: { tools: [] } });
      expect(put.statusCode).toBeGreaterThanOrEqual(401);
      for (const url of [`/api/kernels/${EMAIL_KERNEL}/agent-package`, `/api/kernels/${EMAIL_KERNEL}/agent-package/suggest`, `/api/kernels/${EMAIL_KERNEL}/sdk/python`]) {
        const res = await app.inject({ method: "GET", url, headers });
        expect(res.statusCode, url).toBeLessThan(500);
        expect(res.body, url).not.toContain(EMAIL);
      }
    }
  });

  it("an id with a quote is never written into an SDK snippet", async () => {
    const res = await app.inject({ method: "GET", url: `/api/kernels/${encodeURIComponent('TEST"+evil+"')}/sdk/python`, headers: PROVEN(STRANGER) });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("evil");
  });

  it("a new kernel id that would share capability ids with another operator's kernel is refused", async () => {
    // "cap-<kernel>-<type>" is a kernel's announcement id: kernel "X-a" type "b" and kernel "X"
    // type "a-b" would both announce "cap-X-a-b".
    for (const id of [`${WALLET_KERNEL}-laser`, "TEST-k"]) {
      const res = await app.inject({ method: "POST", url: "/api/kernels", headers: PROVEN(STRANGER), payload: { id, name: "TEST_kernel" } });
      expect(res.statusCode, `${id}: ${res.body}`).toBe(400);
      expect(res.json().error?.code ?? res.json().code ?? res.json().error).toBe("reserved_kernel_id");
    }
    const unrelated = await app.inject({ method: "POST", url: "/api/kernels", headers: PROVEN(STRANGER), payload: { id: "TEST-k-walletless", name: "TEST_kernel" } });
    expect(unrelated.statusCode, unrelated.body).toBeLessThan(300);
    // The operator's own second kernel may share the prefix: the ids it shares are its own.
    const own = await app.inject({ method: "POST", url: "/api/kernels", headers: PROVEN(OWNER), payload: { id: `${WALLET_KERNEL}-2`, name: "TEST_kernel" } });
    expect(own.statusCode, own.body).toBeLessThan(300);
  });

  it("the per-kernel agent card never serves an e-mail address as the operator", async () => {
    const { wellKnownRoutes } = await import("../routes/well-known.js");
    await closeWalkApp(app);
    const cards = await walkApp(wellKnownRoutes);
    try {
      seedKernel(EMAIL_KERNEL, EMAIL);
      const res = await cards.inject({ method: "GET", url: `/api/kernels/${EMAIL_KERNEL}/agent-card.json`, headers: NOBODY });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain(EMAIL);
    } finally {
      await closeWalkApp(cards);
      app = await walkApp(kernelRoutes, kernelAgentPackageRoutes);
    }
  });

  it("a heartbeat announces no capability whose id is not of the kernel-id form", async () => {
    const res = await app.inject({
      method: "POST", url: `/api/kernels/${WALLET_KERNEL}/heartbeat`, headers: PROVEN(OWNER),
      payload: { status: "online", capabilities: [{ type: "TEST type with spaces" }, { type: "TEST_fdm" }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    const { getRepos } = await import("../db.js");
    const ids = getRepos().capabilities.findAll().map((c: { id: string }) => c.id);
    expect(ids).toContain(`cap-${WALLET_KERNEL}-TEST_fdm`);
    expect(ids).not.toContain(`cap-${WALLET_KERNEL}-TEST type with spaces`);
  });
});

