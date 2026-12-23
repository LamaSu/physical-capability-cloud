import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { ComposeRequest, ComposeResponse } from "@pcc/spec";
import { closeStore, getRepos, initStore } from "../db.js";
import { getCapabilityFacade } from "../facades/index.js";
import type { CapabilityDTO, PaginatedResult } from "../facades/types.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import {
  _clearComposeForTests,
  _registerCandidateForTests,
  composeRoutes,
  planComposition,
} from "../routes/compose.js";
import {
  _clearGraphSearchForTests,
  _seedGraphSearchForTests,
} from "../routes/graph-search.js";

const request: ComposeRequest = {
  outcomeType: "widget",
  budgetUSD: 1000,
  minAssuranceTier: 0,
};

function registerCandidates(ids: string[]): void {
  for (const capabilityId of ids) {
    _registerCandidateForTests({
      capabilityId,
      capabilityType: "widget",
      kernelId: "kernel-compose-listed",
      operatorAddress: "0x123",
      estimatedPriceUSD: 10,
      estimatedDurationMs: 100,
      assuranceTier: 0,
      available: true,
    });
  }
}

function enableProduction(): void {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PCC_DEMOS_ENABLED", "false");
}

describe("compose direct planner uses the public capability listing outside demo mode", () => {
  let app: FastifyInstance | undefined;

  async function buildApp(): Promise<FastifyInstance> {
    app = Fastify({ logger: false });
    await app.register(capabilityRoutes);
    await app.register(composeRoutes);
    await app.ready();
    return app;
  }

  beforeEach(() => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("DATABASE_URL", ":memory:");
    vi.stubEnv("PCC_COMPOSE_USE_FACADE", undefined);
    initStore({ seed: false });

    const repos = getRepos();
    const now = new Date();
    const future = new Date(now.getTime() + 3600_000).toISOString();
    repos.kernels.insert({
      id: "kernel-compose-listed",
      name: "compose listed kernel",
      operatorAddress: "0x123",
      location: { lat: 0, lng: 0 },
      physicalAddress: "test",
      maxAssuranceTier: 0,
      publicKey: "compose-listed-key",
      status: "online",
      registeredAt: now.toISOString(),
      lastHeartbeat: now.toISOString(),
      validUntil: future,
      version: "1.0.0",
    });
    _clearComposeForTests();
    _clearGraphSearchForTests();

    for (const row of [
      { id: "cap-live", validUntil: future },
      { id: "cap-expired", validUntil: "2000-01-01T00:00:00.000Z" },
    ]) {
      repos.capabilities.insert({
        ...row,
        kernelId: "kernel-compose-listed",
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

  it("proposes a pool candidate with a live listed capability in production", async () => {
    enableProduction();
    registerCandidates(["cap-live"]);

    const result = await planComposition(request);

    expect(result.status).toBe("proposed");
    expect(result.steps[0].capabilityId).toBe("cap-live");
  });

  it("excludes a pool candidate with an expired capability in production", async () => {
    enableProduction();
    registerCandidates(["cap-expired"]);

    const result = await planComposition(request);

    expect(result.status).not.toBe("proposed");
    expect(result.steps.map((step) => step.capabilityId)).not.toContain("cap-expired");
  });

  it("excludes a tenant-scoped pool candidate in production", async () => {
    enableProduction();
    getRepos().capabilities.update("cap-live", { tenantId: "tenant-a" });
    registerCandidates(["cap-live"]);

    const result = await planComposition(request);

    expect(result.status).not.toBe("proposed");
    expect(result.steps.map((step) => step.capabilityId)).not.toContain("cap-live");
  });

  it("excludes an unlisted pool candidate in production", async () => {
    enableProduction();
    registerCandidates(["cap-dev-only"]);

    const result = await planComposition(request);

    expect(result.status).not.toBe("proposed");
    expect(result.steps.map((step) => step.capabilityId)).not.toContain("cap-dev-only");
  });

  it("chooses the live listed candidate from an equally priced production pool", async () => {
    enableProduction();
    registerCandidates(["cap-expired", "cap-dev-only", "cap-live"]);

    const result = await planComposition(request);

    expect(result.status).toBe("proposed");
    expect(result.steps[0].capabilityId).toBe("cap-live");
  });

  it("rechecks the live listing after a registered candidate expires in production", async () => {
    enableProduction();
    registerCandidates(["cap-live"]);
    getRepos().capabilities.update("cap-live", { validUntil: "2000-01-01T00:00:00.000Z" });

    const result = await planComposition(request);

    expect(result.status).not.toBe("proposed");
    expect(result.steps.map((step) => step.capabilityId)).not.toContain("cap-live");
  });

  it("returns no_path_found for a graph-only live listed capability in production", async () => {
    enableProduction();
    _seedGraphSearchForTests({
      nodes: [{
        capabilityId: "cap-live",
        capabilityType: "widget",
        kernelId: "kernel-compose-listed",
        estimatedPriceUSD: 10,
        estimatedDurationMs: 100,
        assuranceTier: 0,
        inputTypes: [],
        outputTypes: ["widget"],
      }],
    });
    const server = await buildApp();

    const response = await server.inject({
      method: "POST",
      url: "/api/compose",
      payload: { ...request, outcomeChain: ["widget"] },
    });

    expect(response.statusCode).toBe(200);
    const result = response.json<ComposeResponse>();
    expect(result.status).toBe("no_path_found");
    expect(result.steps).toEqual([]);
  });

  it("proposes a facade-created capability from the public listing without graph data in production", async () => {
    enableProduction();
    vi.stubEnv("PCC_COMPOSE_USE_FACADE", "true");
    const created = await getCapabilityFacade().create({
      id: "cap-facade-listed",
      kernelId: "kernel-compose-listed",
      type: "facade-widget",
      name: "facade widget",
      assuranceTiers: [0],
      pricing: { currency: "USDC", baseCost: "10", minimum: "10" },
    });
    expect(created.success).toBe(true);
    if (!created.success) throw new Error(created.error.message);
    expect(created.data.created).toBe(true);
    const capability = created.data.capability;
    const server = await buildApp();

    const listed = await server.inject({
      method: "GET",
      url: "/api/capabilities?offset=0&limit=50",
    });
    expect(listed.statusCode).toBe(200);
    const page = listed.json<PaginatedResult<CapabilityDTO>>();
    expect(page.offset).toBe(0);
    expect(page.items.map((item) => item.id)).toContain(capability.id);

    const response = await server.inject({
      method: "POST",
      url: "/api/compose",
      payload: { ...request, outcomeType: capability.type },
    });

    expect(response.statusCode).toBe(201);
    const result = response.json<ComposeResponse>();
    expect(result.status).toBe("proposed");
    expect(result.steps.map((step) => step.capabilityId)).toEqual([capability.id]);
  });

  it("preserves an unlisted pool candidate in production demo mode", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMOS_ENABLED", "true");
    registerCandidates(["cap-dev-only"]);

    const result = await planComposition(request);

    expect(result.status).toBe("proposed");
    expect(result.steps[0].capabilityId).toBe("cap-dev-only");
  });

  it("preserves an unlisted pool candidate in the default test environment", async () => {
    registerCandidates(["cap-dev-only"]);

    const result = await planComposition(request);

    expect(result.status).toBe("proposed");
    expect(result.steps[0].capabilityId).toBe("cap-dev-only");
  });
});
