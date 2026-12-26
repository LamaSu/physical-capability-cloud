/**
 * Every route of routes/compliance-templates.ts, walked with a stranger's proven wallet and with
 * nobody signed in.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { complianceTemplateRoutes } from "../routes/compliance-templates.js";
import { getRepos } from "../db.js";

const K = "TEST-k-owner";
let app: FastifyInstance;
const template = { regulationId: "TEST-21-CFR-11", name: "TEST_ records rule", version: "1", status: "active" };
const profile = { kernelId: K, industry: "TEST_industry", templateIds: [] };

beforeEach(async () => {
  app = await walkApp(complianceTemplateRoutes);
  seedKernel(K, OWNER);
});
afterEach(async () => { await closeWalkApp(app); });

describe("compliance profiles are the operator's; templates start as drafts", () => {
  it("a stranger's proven wallet, a key naming the operator, and nobody write no profile", async () => {
    // A kernel the caller may not act on answers like a kernel that is not registered.
    const missing = await app.inject({ method: "POST", url: "/api/compliance/profiles", headers: PROVEN(STRANGER), payload: { ...profile, kernelId: "TEST-k-none" } });
    for (const headers of [PROVEN(STRANGER), CLAIMED(OWNER)]) {
      const res = await app.inject({ method: "POST", url: "/api/compliance/profiles", headers, payload: profile });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(missing.json());
    }
    expect((await app.inject({ method: "POST", url: "/api/compliance/profiles", headers: NOBODY, payload: profile })).statusCode).toBe(401);
    expect(getRepos().analytics.findComplianceProfilesByKernel(K)).toEqual([]);
  });

  it("the kernel's proven operator writes its profile", async () => {
    const res = await app.inject({ method: "POST", url: "/api/compliance/profiles", headers: PROVEN(OWNER), payload: profile });
    expect(res.statusCode).toBe(201);
    expect(getRepos().analytics.findComplianceProfilesByKernel(K)).toHaveLength(1);
  });

  it("a template from anybody but the admin starts as a draft, and only the admin activates it", async () => {
    const created = await app.inject({ method: "POST", url: "/api/compliance/templates", headers: PROVEN(STRANGER), payload: template });
    expect(created.statusCode).toBe(201);
    expect(created.json().template.status).toBe("draft");
    const id = created.json().template.id;
    expect((await app.inject({ method: "POST", url: `/api/compliance/templates/${id}/activate`, headers: PROVEN(STRANGER) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/api/compliance/templates/${id}/activate`, headers: NOBODY })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/compliance/templates", headers: NOBODY, payload: template })).statusCode).toBe(401);
    const activated = await app.inject({ method: "POST", url: `/api/compliance/templates/${id}/activate`, headers: ADMIN });
    expect(activated.json().template.status).toBe("active");
  });

  it("the reads answer a stranger and nobody alike", async () => {
    await app.inject({ method: "POST", url: "/api/compliance/profiles", headers: ADMIN, payload: profile });
    for (const url of ["/api/compliance/templates/search?q=TEST", "/api/compliance/templates", "/api/compliance/templates/TEST-none",
      `/api/compliance/profiles/${K}`, `/api/compliance/scores/${K}`]) {
      const stranger = await app.inject({ method: "GET", url, headers: PROVEN(STRANGER) });
      const nobody = await app.inject({ method: "GET", url, headers: NOBODY });
      expect(stranger.statusCode, url).toBeLessThan(500);
      expect(nobody.statusCode, url).toBe(stranger.statusCode);
    }
  });
});
