import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphSearchResponse, Result } from "@pcc/spec";
import { closeStore, getRepos, initStore } from "../db.js";
import { CapabilityFacade } from "../facades/capability.facade.js";
import type { CapabilityDTO, PaginatedResult } from "../facades/types.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import {
  _clearGraphSearchForTests,
  _seedGraphSearchForTests,
  graphSearchRoutes,
} from "../routes/graph-search.js";
import { matchListings } from "../services/request-matcher.js";

const kernelId = "kernel-hidden-discovery";
const graphRequest = { outcomeType: "delivery", budgetUSD: 100, minAssuranceTier: 0 };
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
const optionIds = (response: GraphSearchResponse) => response.options
  .flatMap((option) => option.steps.map((step) => step.capabilityId)).sort();

function unsetEnv(name: string): void {
  vi.stubEnv(name, "");
  delete process.env[name];
}

function dataOf<T>(result: Result<T>): T {
  expect(result.success).toBe(true);
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

function seedGraph(): void {
  _seedGraphSearchForTests({
    nodes: ["P", "S"].map((capabilityId) => ({
      capabilityId,
      capabilityType: "courier.dispatch",
      kernelId,
      estimatedPriceUSD: 10,
      estimatedDurationMs: 100,
      assuranceTier: 0,
      inputTypes: [],
      outputTypes: ["delivery"],
    })),
  });
}

describe("capability discovery tenant visibility", () => {
  let app: FastifyInstance;
  let gatedApp: FastifyInstance;
  const facade = new CapabilityFacade();

  beforeEach(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    unsetEnv("DATABASE_URL");
    unsetEnv("RAILWAY_VOLUME_MOUNT_PATH");
    vi.stubEnv("NODE_ENV", "production");
    unsetEnv("PCC_DEMOS_ENABLED");
    closeStore();
    initStore({ seed: false });
    __resetScopeCacheForTests();

    const now = new Date();
    const future = new Date(now.getTime() + 3600_000).toISOString();
    const repos = getRepos();
    repos.kernels.insert({
      id: kernelId,
      name: "discovery kernel",
      operatorAddress: "0x123",
      location: { lat: 0, lng: 0 },
      physicalAddress: "test",
      maxAssuranceTier: 0,
      publicKey: "discovery-key",
      status: "online",
      registeredAt: now.toISOString(),
      lastHeartbeat: now.toISOString(),
      validUntil: future,
      version: "1.0.0",
    });
    for (const row of [
      { id: "P", tenantId: null, validUntil: future },
      { id: "S", tenantId: "tenant-a", validUntil: future },
      { id: "E", tenantId: null, validUntil: new Date(now.getTime() - 3600_000).toISOString() },
      { id: "X", tenantId: "", validUntil: future },
    ]) {
      repos.capabilities.insert({
        ...row,
        kernelId,
        type: "courier.dispatch",
        name: `courier ${row.id}`,
        materials: [],
        assuranceTiers: [0],
        pricing: { currency: "USDC", baseCost: "10", minimum: "10" },
        availability: {},
        location: { lat: 0, lng: 0 },
        queueDepth: 0,
      });
    }
    _clearGraphSearchForTests();

    gatedApp = Fastify({ logger: false });
    await gatedApp.register(apiGate);
    await gatedApp.register(scopeChecker);
    await gatedApp.register(capabilityRoutes);
    await gatedApp.ready();

    // The existing API gate requires credentials for by-kernel/by-type and
    // graph POSTs. Exercise their discovery handlers separately without
    // changing the gate; the public paged read above uses the real middleware.
    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const tenantId = req.headers["x-test-tenant"];
      if (typeof tenantId === "string") req.tenantId = tenantId;
    });
    await app.register(capabilityRoutes);
    await app.register(graphSearchRoutes);
    await app.ready();
  });

  afterEach(async () => {
    try {
      await Promise.all([app?.close(), gatedApp?.close()]);
    } finally {
      closeStore();
      __resetScopeCacheForTests();
      vi.unstubAllEnvs();
    }
  });

  it("counts and pages only public live capabilities for anonymous discovery", async () => {
    const response = await gatedApp.inject({ method: "GET", url: "/api/capabilities?offset=0&limit=50" });
    expect(response.statusCode).toBe(200);
    const body = response.json<PaginatedResult<CapabilityDTO>>();
    expect(ids(body.items)).toEqual(["P"]);
    expect(body.total).toBe(1);
    expect(body.hasMore).toBe(false);

    const pages = [];
    for (const offset of [0, 1]) {
      const page = await gatedApp.inject({ method: "GET", url: `/api/capabilities?offset=${offset}&limit=1` });
      expect(page.statusCode).toBe(200);
      const result = page.json<PaginatedResult<CapabilityDTO>>();
      expect(result.total).toBe(1);
      expect(result.hasMore).toBe(false);
      expect(ids(result.items)).not.toContain("S");
      expect(ids(result.items)).not.toContain("X");
      pages.push(...result.items);
    }
    expect(ids(pages)).toEqual(["P"]);
  });

  it.each([
    "/api/capabilities?type=courier",
    "/api/capabilities/by-type/courier.dispatch",
    `/api/capabilities/by-kernel/${kernelId}`,
    "/api/capabilities/search?q=courier",
  ])("anonymous %s returns only the public live capability", async (url) => {
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(ids(body.items ?? body.capabilities)).toEqual(["P"]);
  });

  it.each([
    "/api/capabilities?offset=0&limit=50",
    "/api/capabilities?type=courier",
    "/api/capabilities/by-type/courier.dispatch",
    `/api/capabilities/by-kernel/${kernelId}`,
    "/api/capabilities/search?q=courier",
  ])("%s passes the caller's tenant to discovery", async (url) => {
    const response = await app.inject({ method: "GET", url, headers: { "x-test-tenant": "tenant-a" } });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(ids(body.items ?? body.capabilities)).toEqual(["P", "S"]);
  });

  it.each([
    { tenantId: "tenant-a", expected: ["P", "S"] },
    { tenantId: "tenant-b", expected: ["P"] },
  ])("facade list respects tenant $tenantId", async ({ tenantId, expected }) => {
    const result = dataOf(await facade.list({ tenantId }));
    expect(ids(result.items)).toEqual(expected);
    expect(result.total).toBe(expected.length);
    expect(result.hasMore).toBe(false);
  });

  it("includeExpired bypasses TTL without exposing scoped capabilities", async () => {
    const result = dataOf(await facade.list({ includeExpired: true }));
    expect(ids(result.items)).toEqual(["E", "P"]);
    expect(result.total).toBe(2);
    expect(ids(dataOf(await facade.search({}, { includeExpired: true })).items)).toEqual(["E", "P"]);
    expect(ids(dataOf(await facade.listByKernel(kernelId, { includeExpired: true })))).toEqual(["E", "P"]);
    expect(ids(dataOf(await facade.listByType("courier.dispatch", { includeExpired: true })))).toEqual(["E", "P"]);
  });

  it("malformed tenant ids never make a scoped row visible, even to the same caller", async () => {
    for (const tenantId of ["", "tenant a", "tenant\n", "tenant-\u007f", "t".repeat(129)]) {
      getRepos().capabilities.update("X", { tenantId });
      const result = dataOf(await facade.list({ tenantId }));
      expect(ids(result.items)).toEqual(["P"]);
    }
  });

  it("graph search offers only public capabilities in production and preserves demo options", async () => {
    seedGraph();
    const response = await app.inject({ method: "POST", url: "/api/capabilities/graph-search", payload: graphRequest });
    expect(response.statusCode).toBe(201);
    expect(optionIds(response.json())).toEqual(["P"]);

    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const demo = await app.inject({ method: "POST", url: "/api/capabilities/graph-search", payload: graphRequest });
    expect(demo.statusCode).toBe(201);
    expect(optionIds(demo.json())).toEqual(["P", "S"]);
  });

  it("graph stats count only public capabilities in production", async () => {
    seedGraph();
    const response = await app.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(response.statusCode).toBe(200);
    expect(response.json().nodeCount).toBe(1);

    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const demo = await app.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(demo.statusCode).toBe(200);
    expect(demo.json().nodeCount).toBe(2);
  });

  it("graph retrieval filters scoped options from a stored demo proposal", async () => {
    seedGraph();
    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const created = await app.inject({ method: "POST", url: "/api/capabilities/graph-search", payload: graphRequest });
    expect(created.statusCode).toBe(201);
    const proposal = created.json<GraphSearchResponse>();
    expect(optionIds(proposal)).toEqual(["P", "S"]);

    unsetEnv("PCC_DEMOS_ENABLED");
    const url = `/api/capabilities/graph-search/${proposal.searchId}`;
    const retrieved = await app.inject({ method: "GET", url });
    expect(retrieved.statusCode).toBe(200);
    expect(optionIds(retrieved.json())).toEqual(["P"]);

    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const demo = await app.inject({ method: "GET", url });
    expect(demo.statusCode).toBe(200);
    expect(demo.json()).toEqual(proposal);
  });

  it("buyer request matching offers only the public live capability", () => {
    expect(matchListings("courier.dispatch").matches.map((match) => match.capabilityId)).toEqual(["P"]);
  });

  it("buyer request matching refuses a pinned scoped capability without revealing its tenant", () => {
    const result = matchListings("courier.dispatch", { capabilityId: "S" });
    expect(result.matches).toEqual([]);
    expect(result.reason).toEqual(expect.any(String));
    expect(result.reason).not.toContain("tenant-a");
  });
});
