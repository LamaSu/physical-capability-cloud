/**
 * The registry routes (an entity, its reputation, the leaderboard, the entity list) read the
 * chain node through the shared chain-read guard: each read counts against the per-minute limit,
 * a repeat within a few seconds is answered from the last answer, and the early answers a handler
 * gives without the node (a malformed id, no known agents) stay free.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STAND_IN_chain = vi.hoisted(() => ({
  rows: [] as Array<{ onchainStatus: string; onchainAgentId: string }>,
  calls: [] as string[],
}));
vi.mock("../db.js", () => ({ getRepos: () => ({ apiKeys: { listActive: () => STAND_IN_chain.rows } }) }));
vi.mock("@pcc/identity-8004", () => ({
  REGISTRY_ADDRESSES: {
    84532: { identityRegistry: "0x1111111111111111111111111111111111111111", reputationRegistry: "0x2222222222222222222222222222222222222222" },
  },
  IdentityRegistryClient: class {
    async ownerOf(agentId: bigint) { STAND_IN_chain.calls.push(`ownerOf:${agentId}`); return "0x7777777777777777777777777777777777777777"; }
    async getAgentURI(agentId: bigint) { STAND_IN_chain.calls.push(`getAgentURI:${agentId}`); return "https://example.invalid/TEST_agent"; }
  },
  ReputationRegistryClient: class {
    async getClients(agentId: bigint) { STAND_IN_chain.calls.push(`getClients:${agentId}`); return ["0x3333333333333333333333333333333333333333"]; }
    async getSummary(agentId: bigint) {
      STAND_IN_chain.calls.push(`getSummary:${agentId}`);
      return { count: 2n, summaryValue: 300n, summaryValueDecimals: 2 };
    }
  },
}));

import { registryRoutes, resetRegistryClientsForTest } from "../routes/registry.js";
import { CHAIN_READS_PER_MINUTE, __setChainReadGuardForTest, guardedChainRead } from "../services/chain-read-guard.js";

let app: FastifyInstance;
let savedChain: string | undefined;
const clock = 1_000_000;

async function useUpTheMinute(): Promise<void> {
  for (let i = 0; i < CHAIN_READS_PER_MINUTE; i++) await guardedChainRead(`TEST_filler:${i}`, async () => i);
}

beforeEach(async () => {
  savedChain = process.env.IDENTITY_REGISTRY_CHAIN_ID;
  process.env.IDENTITY_REGISTRY_CHAIN_ID = "84532";
  STAND_IN_chain.rows = [{ onchainStatus: "written", onchainAgentId: "7" }, { onchainStatus: "written", onchainAgentId: "8" }];
  STAND_IN_chain.calls = [];
  __setChainReadGuardForTest({ now: () => clock });
  resetRegistryClientsForTest();
  app = Fastify({ logger: false });
  await app.register(registryRoutes);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  if (savedChain === undefined) delete process.env.IDENTITY_REGISTRY_CHAIN_ID;
  else process.env.IDENTITY_REGISTRY_CHAIN_ID = savedChain;
  resetRegistryClientsForTest();
});
afterAll(() => __setChainReadGuardForTest());

describe("registry reads count against the shared chain-read limit", () => {
  for (const url of [
    "/api/registry/entities",
    "/api/registry/entities/7",
    "/api/registry/reputation/7",
    "/api/registry/reputation/leaderboard",
  ]) {
    it(`${url} is refused by name, without a node call, once the minute's reads are used`, async () => {
      await useUpTheMinute();
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: "chain_reads_busy" });
      expect(res.headers["retry-after"]).toBeDefined();
      expect(STAND_IN_chain.calls).toEqual([]);
    });
  }

  it("the entity's reputation is guarded too: with one read left, the entity is read and the reputation refused", async () => {
    for (let i = 0; i < CHAIN_READS_PER_MINUTE - 1; i++) await guardedChainRead(`TEST_filler:${i}`, async () => i);
    const res = await app.inject({ method: "GET", url: "/api/registry/entities/7" });
    expect(res.statusCode).toBe(503);
    expect(STAND_IN_chain.calls).toEqual(["ownerOf:7", "getAgentURI:7"]);
  });

  it("a repeat within a few seconds is answered from the last answer and makes no node call", async () => {
    const first = await app.inject({ method: "GET", url: "/api/registry/reputation/7" });
    expect(first.statusCode).toBe(200);
    const callsAfterFirst = STAND_IN_chain.calls.length;
    const again = await app.inject({ method: "GET", url: "/api/registry/reputation/7" });
    expect(again.json()).toEqual(first.json());
    expect(STAND_IN_chain.calls.length).toBe(callsAfterFirst);
  });

  it("the answers a handler gives without the node stay free: a malformed id and an empty list", async () => {
    await useUpTheMinute();
    expect((await app.inject({ method: "GET", url: "/api/registry/entities/TEST_id" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/registry/reputation/TEST_id" })).statusCode).toBe(400);
    STAND_IN_chain.rows = [];
    const list = await app.inject({ method: "GET", url: "/api/registry/entities" });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ entities: [], total: 0 });
    const board = await app.inject({ method: "GET", url: "/api/registry/reputation/leaderboard" });
    expect(board.statusCode).toBe(200);
    expect(board.json()).toEqual({ leaderboard: [], source: "onchain" });
  });
});
