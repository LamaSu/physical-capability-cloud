/**
 * Every route of routes/operator.ts, walked with a stranger's proven wallet and with nobody
 * signed in, on a kernel another wallet operates.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { operatorRoutes } from "../routes/operator.js";

const K = "TEST-k-owner";
let app: FastifyInstance;
let approvalId: string;

beforeEach(async () => {
  app = await walkApp(operatorRoutes);
  seedKernel(K, OWNER);
  const created = await app.inject({
    method: "POST", url: "/api/operator/approvals", headers: ADMIN,
    payload: { kernelId: K, agentId: "TEST_agent", capabilityType: "fdm", parameters: { TEST_secret: "TEST_value" } },
  });
  expect(created.statusCode).toBeLessThan(300);
  approvalId = created.json().approval.id;
});
afterEach(async () => { await closeWalkApp(app); });

const kernelRoutes = () => [
  { method: "PUT" as const, url: `/api/operator/policy/${K}`, payload: { emergencyStop: false } },
  { method: "PATCH" as const, url: `/api/operator/policy/${K}`, payload: { emergencyStop: false } },
  { method: "POST" as const, url: "/api/operator/emergency-stop", payload: { kernelId: K } },
  { method: "POST" as const, url: "/api/operator/emergency-resume", payload: { kernelId: K } },
  { method: "POST" as const, url: "/api/operator/approvals", payload: { kernelId: K, agentId: "TEST_agent" } },
  { method: "GET" as const, url: `/api/operator/approvals?kernelId=${K}` },
  { method: "POST" as const, url: `/api/operator/approvals/${approvalId}/approve`, payload: {} },
  { method: "POST" as const, url: `/api/operator/approvals/${approvalId}/reject`, payload: { reason: "TEST_" } },
  { method: "POST" as const, url: `/api/operator/approvals/${approvalId}/consume`, payload: {} },
  { method: "POST" as const, url: "/api/operator/scopes/TEST-scope-none/accept", payload: {} },
  { method: "POST" as const, url: "/api/operator/scopes/TEST-scope-none/funding-prepare", payload: {} },
  { method: "GET" as const, url: "/api/operator/scopes/TEST-scope-none/funding-prepare/signature" },
];

describe("operator routes refuse callers without a right to the kernel", () => {
  it("a stranger's proven wallet changes nothing and reads no approval on any route", async () => {
    for (const r of kernelRoutes()) {
      const res = await app.inject({ ...r, headers: PROVEN(STRANGER) });
      expect(res.statusCode, `${r.method} ${r.url}: ${res.body}`).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain("TEST_value");
    }
    const policy = await app.inject({ method: "GET", url: `/api/operator/policy/${K}`, headers: PROVEN(STRANGER) });
    expect(Object.keys(policy.json().policy)).toEqual(["emergencyStop"]);
  });

  it("nobody signed in is refused on every kernel route", async () => {
    for (const r of kernelRoutes()) {
      const res = await app.inject({ ...r, headers: NOBODY });
      expect(res.statusCode, `${r.method} ${r.url}`).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain("TEST_value");
    }
    const list = await app.inject({ method: "GET", url: "/api/operator/approvals", headers: NOBODY });
    expect(list.statusCode).toBe(401);
  });

  it("the approvals list needs a kernel: without one only the admin gets it", async () => {
    const stranger = await app.inject({ method: "GET", url: "/api/operator/approvals", headers: PROVEN(STRANGER) });
    expect(stranger.statusCode).toBe(400);
    expect(stranger.json().error).toBe("kernel_id_required");
    const owner = await app.inject({ method: "GET", url: "/api/operator/approvals?status=pending", headers: PROVEN(OWNER) });
    expect(owner.statusCode).toBe(400);
    const admin = await app.inject({ method: "GET", url: "/api/operator/approvals", headers: ADMIN });
    expect(admin.json().approvals.map((a: { id: string }) => a.id)).toContain(approvalId);
  });

  it("a stranger asking for another operator's approvals gets the answer of an unregistered kernel", async () => {
    const foreign = await app.inject({ method: "GET", url: `/api/operator/approvals?kernelId=${K}`, headers: PROVEN(STRANGER) });
    const missing = await app.inject({ method: "GET", url: "/api/operator/approvals?kernelId=TEST-k-none", headers: PROVEN(STRANGER) });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(missing.json());
  });

  it("the kernel's proven operator reads its approvals", async () => {
    const res = await app.inject({ method: "GET", url: `/api/operator/approvals?kernelId=${K}`, headers: PROVEN(OWNER) });
    expect(res.statusCode).toBe(200);
    expect(res.json().approvals.map((a: { id: string }) => a.id)).toEqual([approvalId]);
  });

  it("the four reads without a source answer 501 to everybody", async () => {
    for (const url of ["/api/operator/machines", "/api/operator/earnings", "/api/operator/certifications", "/api/operator/maintenance"]) {
      for (const headers of [NOBODY, PROVEN(STRANGER)]) {
        expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(501);
      }
    }
  });
});
