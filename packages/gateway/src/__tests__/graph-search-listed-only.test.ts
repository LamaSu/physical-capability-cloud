import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphSearchRequest, RegisterGraphNodeInput } from "@pcc/spec";
import { closeStore, getRepos, initStore } from "../db.js";
import {
  _clearGraphSearchForTests,
  _seedGraphSearchForTests,
  searchGraph,
} from "../routes/graph-search.js";

const capabilityIds = ["cap-live", "cap-expired", "cap-dev-only"];
const request: GraphSearchRequest = {
  outcomeType: "widget",
  budgetUSD: 1000,
  minAssuranceTier: 0,
};

function seedNodes(ids: string[]): void {
  const nodes: RegisterGraphNodeInput[] = ids.map((capabilityId) => ({
    capabilityId,
    capabilityType: "widget",
    kernelId: "kernel-graph-listed",
    estimatedPriceUSD: 10,
    estimatedDurationMs: 100,
    assuranceTier: 0,
    inputTypes: [],
    outputTypes: ["widget"],
  }));
  _seedGraphSearchForTests({ nodes });
}

describe("graph search uses the public capability listing outside demo mode", () => {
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

  afterEach(() => {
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
});
