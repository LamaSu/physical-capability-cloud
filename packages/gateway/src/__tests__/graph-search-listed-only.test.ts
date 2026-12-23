import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { GraphSearchRequest, GraphSearchResponse, RegisterGraphNodeInput } from "@pcc/spec";
import { closeStore, getRepos, initStore } from "../db.js";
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

describe("graph search uses the public capability listing outside demo mode", () => {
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
    vi.unstubAllEnvs();
  });

  it("keeps a graph node with a live listed capability in production", () => {
    seedNodes(["cap-live"]);

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    const result = searchGraph(request);

    expect(result.options).toHaveLength(1);
    expect(result.options[0].steps[0].capabilityId).toBe("cap-live");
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

  it("excludes unlisted nodes and keeps only the live id in a mixed production graph", () => {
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

    expect(
      mixed.options.flatMap((option) => option.steps.map((step) => step.capabilityId)),
    ).toEqual(["cap-live"]);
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

  it("rechecks the listing on retrieval after the only capability expires in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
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

    const url = `/api/capabilities/graph-search/${proposal.searchId}`;
    const retrieved = await server.inject({ method: "GET", url });
    expect(retrieved.statusCode).toBe(200);
    expect(retrieved.json()).toEqual({ ...proposal, options: [] });

    // Filtering the response leaves the stored proposal intact.
    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const stored = await server.inject({ method: "GET", url });
    expect(stored.statusCode).toBe(200);
    expect(stored.json()).toEqual(proposal);
  });

  it("keeps the still-listed option when another capability expires in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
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

    const retrieved = await server.inject({
      method: "GET",
      url: `/api/capabilities/graph-search/${proposal.searchId}`,
    });
    expect(retrieved.statusCode).toBe(200);
    const result = retrieved.json<GraphSearchResponse>();
    expect(result.options).toHaveLength(1);
    expect(result.options[0].steps.map((step) => step.capabilityId)).toEqual(["cap-live"]);
    expect(result).toEqual({
      ...proposal,
      options: [proposal.options.find((option) => option.steps[0].capabilityId === "cap-live")],
    });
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

  it("counts only listed graph nodes, edges and types in production stats", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "false");
    seedStatsGraph();
    const server = await buildApp();

    const response = await server.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      nodeCount: 1,
      edgeCount: 0,
      capabilityTypes: ["widget"],
      capabilityTypeCount: 1,
      lastRebuiltAt: expect.any(String),
    });

    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    const unfiltered = await server.inject({ method: "GET", url: "/api/capabilities/graph-stats" });
    expect(unfiltered.statusCode).toBe(200);
    expect(response.json().lastRebuiltAt).toBe(unfiltered.json().lastRebuiltAt);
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
