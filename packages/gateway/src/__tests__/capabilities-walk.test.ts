/**
 * Every route of routes/capabilities.ts, walked with a stranger's proven wallet and with nobody
 * signed in. The reads are the public catalog; the one write publishes on a kernel and belongs
 * to that kernel's operator.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import { getRepos } from "../db.js";
import { getKernelFacade } from "../facades/index.js";

const K = "TEST-k-owner";
const SK = "TEST-k";
let app: FastifyInstance;

beforeEach(async () => {
  app = await walkApp(capabilityRoutes);
  seedKernel(K, OWNER);
  seedKernel(SK, STRANGER);
});
afterEach(async () => { await closeWalkApp(app); });

const capability = (over: Record<string, unknown> = {}) => ({
  kernelId: K, type: "fdm", name: "TEST_ printer", pricing: { currency: "USDC", baseCost: "0", minimum: "0" }, ...over,
});
const publish = (headers: Record<string, string>, over: Record<string, unknown> = {}) =>
  app.inject({ method: "POST", url: "/api/capabilities", headers, payload: capability(over) });

describe("a kernel's capabilities are published by its operator only", () => {
  it("a stranger's proven wallet, a key naming nobody's kernel, and nobody signed in publish nothing on another's kernel", async () => {
    // A kernel the caller may not act on answers like a kernel that is not registered.
    const missing = await publish(PROVEN(STRANGER), { kernelId: "TEST-k-none" });
    for (const headers of [PROVEN(STRANGER), CLAIMED(STRANGER)]) {
      const res = await publish(headers);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(missing.json());
    }
    expect((await publish(NOBODY)).statusCode).toBe(401);
    expect(getRepos().capabilities.findAll().filter((c: { kernelId: string }) => c.kernelId === K)).toEqual([]);
  });

  it("the kernel's proven operator, the key it registered with, and the admin publish", async () => {
    expect((await publish(PROVEN(OWNER))).statusCode).toBe(201);
    expect((await publish(CLAIMED(OWNER), { type: "cnc" })).statusCode).toBe(201);
    expect((await publish(ADMIN, { type: "laser" })).statusCode).toBe(201);
  });

  it("an id another kernel's own announcement would use cannot be taken", async () => {
    // Kernel "TEST-k" type "owner-fdm" makes the id kernel "TEST-k-owner" announces for type "fdm".
    const shared = await publish(PROVEN(STRANGER), { kernelId: SK, type: "owner-fdm" });
    expect(shared.statusCode).toBe(400);
    expect(shared.json().error).toBe("reserved_capability_id");
    const chosen = await publish(PROVEN(STRANGER), { kernelId: SK, type: "resin", id: `cap-${K}-fdm` });
    expect(chosen.json().error).toBe("reserved_capability_id");
    expect(getRepos().capabilities.findById(`cap-${K}-fdm`)).toBeFalsy();
  });

  it("kernel and capability ids take the kernel-id form", async () => {
    const badType = await publish(ADMIN, { type: "two words" });
    expect(badType.json().error).toBe("invalid_capability_id");
    const badId = await publish(ADMIN, { id: "TEST\nid" });
    expect(badId.json().error).toBe("invalid_capability_id");
    const kernel = await getKernelFacade().register({ id: "TEST bad \"id\"", name: "TEST_", location: { lat: 0, lng: 0 } } as never, undefined, undefined, undefined,
      { admin: true, provenWallet: null, claimed: null });
    expect(kernel.success).toBe(false);
    if (!kernel.success) expect(kernel.error.code).toBe("invalid_kernel_id");
  });

  it("the public catalog reads answer everybody alike", async () => {
    await publish(ADMIN);
    const id = `cap-${K}-fdm`;
    for (const url of ["/api/capabilities/types", "/api/capabilities/templates", "/api/capabilities", `/api/capabilities/by-kernel/${K}`,
      "/api/capabilities/by-type/fdm", "/api/capabilities/search?q=printer", `/api/capabilities/${id}`, `/api/capabilities/${id}/button`, `/api/capabilities/${id}/td`]) {
      const stranger = await app.inject({ method: "GET", url, headers: PROVEN(STRANGER) });
      const nobody = await app.inject({ method: "GET", url, headers: NOBODY });
      expect(stranger.statusCode, url).toBeLessThan(500);
      expect(nobody.statusCode, url).toBe(stranger.statusCode);
    }
  });
});
