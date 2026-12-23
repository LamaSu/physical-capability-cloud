import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { GraphSearchRequest, GraphSearchResponse, RegisterGraphNodeInput } from "@pcc/spec";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import {
  _clearGraphSearchForTests,
  _seedGraphSearchForTests,
  graphSearchRoutes,
  searchGraph,
} from "../routes/graph-search.js";

const capabilityIds = ["cap-live", "cap-expired", "cap-dev-only"];
const request: GraphSearchRequest = {
  outcomeType: "widget",
  budgetUSD: 1000,
  minAssuranceTier: 0,
};

function seedNodes(ids: string[], capabilityType = "widget"): void {
  const nodes: RegisterGraphNodeInput[] = ids.map((capabilityId) => ({
    capabilityId,
    capabilityType,
    kernelId: "kernel-graph-listed",
    estimatedPriceUSD: 10,
    estimatedDurationMs: 100,
    assuranceTier: 0,
    inputTypes: [],
    outputTypes: ["widget"],
  }));
  _seedGraphSearchForTests({ nodes });
}

function seedStatsGraph(): void {
  seedNodes(["cap-live", "cap-expired"]);
  seedNodes(["cap-dev-only"], "hidden-type");
  _seedGraphSearchForTests({
    edges: ["cap-expired", "cap-dev-only"].map((toCapabilityId) => ({
      fromCapabilityId: "cap-live",
      toCapabilityId,
      capabilityTypeFlow: "widget",
    })),
  });
}

describe("graph search is retired outside demo mode", () => {
  let app: FastifyInstance | undefined;

  async function buildApp(): Promise<FastifyInstance> {
    app = Fastify({ logger: false });
    await app.register(graphSearchRoutes);
    await app.ready();
    return app;
  }

  beforeEach(() => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("DATABASE_URL", ":memory:");
    initStore({ seed: false });

    const repos = getRepos();
    const now = new Date();
    const future = new Date(now.getTime() + 3600_000).toISOString();
    repos.kernels.insert({
      id: "kernel-graph-listed",
      name: "graph listed kernel",
      operatorAddress: "0x123",
      location: { lat: 0, lng: 0 },
      physicalAddress: "test",
      maxAssuranceTier: 0,
      publicKey: "graph-listed-key",
      status: "online",
      registeredAt: now.toISOString(),
      lastHeartbeat: now.toISOString(),
      validUntil: future,
      version: "1.0.0",
    });
    _clearGraphSearchForTests();

    for (const row of [
      { id: "cap-live", validUntil: future },
      { id: "cap-expired", validUntil: "2000-01-01T00:00:00.000Z" },
    ]) {
      repos.capabilities.insert({
        ...row,
        kernelId: "kernel-graph-listed",
        type: "widget",
        name: row.id,
        materials: [],
        assuranceTiers: [0],
        pricing: { currency: "USDC", baseCost: "10", minimum: "10" },
        availability: {},
        location: { lat: 0, lng: 0 },
        queueDepth: 0,
      });
    }
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    closeStore();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("returns an empty proposal for a live listed capability in production without reading the graph", async () => {
    seedNodes(["cap-live"]);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const server = await buildApp();
    const select = vi.spyOn(getStore().db, "select");
    const created = await server.inject({
      method: "POST",
      url: "/api/capabilities/graph-search",
      payload: request,
    });
    expect(created.statusCode).toBe(201);
    const result = created.json<GraphSearchResponse>();

    expect(result.options).toEqual([]);
    expect(result.searchStats).toEqual({
      nodesExplored: 0,
      edgesExplored: 0,
      durationMs: expect.any(Number),
      cappedAtMaxDepth: false,
      cappedAtBudget: false,
    });
    const direct = searchGraph(request);
    expect(direct.options).toEqual([]);
    expect(direct.searchStats).toEqual({ ...result.searchStats, durationMs: expect.any(Number) });
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();

    for (const proposal of [result, direct]) {
      const retrieved = await server.inject({
        method: "GET",
        url: `/api/capabilities/graph-search/${proposal.searchId}`,
      });
      expect(retrieved.statusCode).toBe(200);
      expect(retrieved.json()).toEqual(proposal);
    }
  });

  it("still rejects an invalid production search request with 400", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const server = await buildApp();

    const response = await server.inject({
      method: "POST",
      url: "/api/capabilities/graph-search",
      payload: {},
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid_body");
  });

  it("excludes a graph node with an expired capability in production", () => {
    seedNodes(["cap-expired"]);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const result = searchGraph(request);

    expect(result.options).toEqual([]);
    expect(
      result.options.flatMap((option) => option.steps.map((step) => step.capabilityId)),
    ).toEqual([]);
  });

  it("excludes every node in unlisted and mixed production graphs", () => {
    seedNodes(["cap-dev-only"]);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const unlisted = searchGraph(request);

    expect(unlisted.options).toEqual([]);
    expect(
      unlisted.options.flatMap((option) => option.steps.map((step) => step.capabilityId)),
    ).toEqual([]);

    seedNodes(capabilityIds);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const mixed = searchGraph(request);

    expect(mixed.options).toEqual([]);
  });

  it("preserves all three single-step options in dev mode", () => {
    seedNodes(capabilityIds);

    vi.stubEnv("NODE_ENV", "test");
    const result = searchGraph(request);

    expect(result.options.map((option) => option.steps.length)).toEqual([1, 1, 1]);
    expect(
      result.options.flatMap((option) => option.steps.map((step) => step.capabilityId)).sort(),
    ).toEqual([...capabilityIds].sort());
  });

  it("hides stored demo options in production and preserves them when demo mode returns", async () => {
    vi.stubEnv("NODE_ENV", "test");
    seedNodes(["cap-live"]);
    const server = await buildApp();

    const created = await server.inject({
      method: "POST",
      url: "/api/capabilities/graph-search",
      payload: request,
    });
    expect(created.statusCode).toBe(201);
    const proposal = created.json<GraphSearchResponse>();
    expect(proposal.options).toHaveLength(1);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");

    const url = `/api/capabilities/graph-search/${proposal.searchId}`;
    const retrieved = await server.inject({ method: "GET", url });
    expect(retrieved.statusCode).toBe(200);
    expect(retrieved.json()).toEqual({ ...proposal, options: [] });

    vi.stubEnv("NODE_ENV", "test");
    const stored = await server.inject({ method: "GET", url });
    expect(stored.statusCode).toBe(200);
    expect(stored.json()).toEqual(proposal);
  });

  it("hides all stored options when only one capability expires in production", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const repos = getRepos();
    repos.capabilities.insert({
      ...repos.capabilities.findById("cap-live")!,
      id: "cap-live-2",
      name: "cap-live-2",
    });
    seedNodes(["cap-live", "cap-live-2"]);
    const server = await buildApp();

    const created = await server.inject({
      method: "POST",
      url: "/api/capabilities/graph-search",
      payload: request,
    });
    expect(created.statusCode).toBe(201);
    const proposal = created.json<GraphSearchResponse>();
    expect(proposal.options).toHaveLength(2);

    repos.capabilities.update("cap-live-2", { validUntil: "2000-01-01T00:00:00.000Z" });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");

    const retrieved = await server.inject({
      method: "GET",
      url: `/api/capabilities/graph-search/${proposal.searchId}`,
    });
    expect(retrieved.statusCode).toBe(200);
    const result = retrieved.json<GraphSearchResponse>();
    expect(result).toEqual({ ...proposal, options: [] });
  });

  it("preserves missing and expired proposal status codes in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const server = await buildApp();
    const proposal = searchGraph(request);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(proposal.expiresAt));

    const url = `/api/capabilities/graph-search/${proposal.searchId}`;
    const expired = await server.inject({ method: "GET", url });
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error).toBe("search_expired");

    const missing = await server.inject({ method: "GET", url });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("search_not_found");
  });

  it("returns the stored option after its capability expires in demo mode", async () => {
    vi.stubEnv("NODE_ENV", "test");
    seedNodes(["cap-live"]);
    const server = await buildApp();

    const created = await server.inject({
      method: "POST",
      url: "/api/capabilities/graph-search",
      payload: request,
    });
    expect(created.statusCode).toBe(201);
    const proposal = created.json<GraphSearchResponse>();
    expect(proposal.options).toHaveLength(1);

    getRepos().capabilities.update("cap-live", { validUntil: "2000-01-01T00:00:00.000Z" });

    const retrieved = await server.inject({
      method: "GET",
      url: `/api/capabilities/graph-search/${proposal.searchId}`,
    });
    expect(retrieved.statusCode).toBe(200);
    expect(retrieved.json()).toEqual(proposal);
  });

  it("returns empty production stats without reading listed or unlisted graph data", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    seedStatsGraph();
    const server = await buildApp();
    const select = vi.spyOn(getStore().db, "select");

    const response = await server.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      nodeCount: 0,
      edgeCount: 0,
      capabilityTypes: [],
      capabilityTypeCount: 0,
      lastRebuiltAt: null,
    });
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();

    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const unfiltered = await server.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(unfiltered.statusCode).toBe(200);
    expect(unfiltered.json()).toEqual({
      nodeCount: 3,
      edgeCount: 2,
      capabilityTypes: ["hidden-type", "widget"],
      capabilityTypeCount: 2,
      lastRebuiltAt: expect.any(String),
    });
  });

  it("counts every graph node, edge and type in demo stats", async () => {
    vi.stubEnv("NODE_ENV", "test");
    seedStatsGraph();
    const server = await buildApp();

    const response = await server.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      nodeCount: 3,
      edgeCount: 2,
      capabilityTypes: ["hidden-type", "widget"],
      capabilityTypeCount: 2,
      lastRebuiltAt: expect.any(String),
    });
  });
});
