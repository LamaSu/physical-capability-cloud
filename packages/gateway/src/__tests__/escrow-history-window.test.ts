/**
 * The escrow history route's window: a follow-up look with nothing new is an empty, complete
 * answer naming the block to ask from next time; any other reversed pair is refused naming both
 * blocks; every answer names the network and the newest block at the time of reading.
 */
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const STAND_IN_calls = vi.hoisted(() => ({ events: 0 }));
vi.mock("../facades/index.js", () => {
  const facade = {
    getChainEvents: async () => { STAND_IN_calls.events++; return { success: true, data: [{ eventName: "TEST_Funded", blockNumber: 45_000 }] }; },
  };
  return { getSettlementFacade: () => facade };
});

import { escrowRoutes } from "../routes/escrow.js";
import { __setChainReadGuardForTest } from "../services/chain-read-guard.js";

const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const LATEST = 50_000n;
let app: FastifyInstance;
let creation: bigint | undefined;

beforeEach(async () => {
  STAND_IN_calls.events = 0;
  creation = undefined;
  __setChainReadGuardForTest({ latestBlock: async () => LATEST, now: () => 1_000_000, creationBlock: () => creation });
  app = Fastify();
  await app.register(escrowRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });
afterAll(() => __setChainReadGuardForTest());

const get = (q: string) => app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?${q}` });

describe("escrow history: the window asked for", () => {
  it("a follow-up one past the newest block is an empty, complete look that names where to ask next, without a node call", async () => {
    const res = await get("fromBlock=50001");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ events: [], fromBlock: "50001", toBlock: "50000", complete: true, nextToBlock: null, nextFromBlock: "50001", latestBlock: "50000" });
    expect(typeof body.chainId).toBe("number");
    expect(STAND_IN_calls.events).toBe(0);
  });

  it("a start one above the end asked for is an empty look with both bounds as asked", async () => {
    const body = (await get("fromBlock=20001&toBlock=20000")).json();
    expect(body).toMatchObject({ events: [], fromBlock: "20001", toBlock: "20000", complete: true, nextFromBlock: "20001" });
  });

  it("an end asked for past the newest block is answered as the newest block: no window of blocks that don't exist yet is called complete", async () => {
    const res = await get("fromBlock=50001&toBlock=60000");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ events: [], fromBlock: "50001", toBlock: "50000", complete: true, nextFromBlock: "50001", latestBlock: "50000" });
    expect(STAND_IN_calls.events).toBe(0);
  });

  it("any other reversed pair is refused by name with both numbers", async () => {
    const res = await get("fromBlock=20005&toBlock=20000");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_block_range", from_block: "20005", to_block: "20000" });
    expect(res.json().message).toMatch(/fromBlock 20005 is after toBlock 20000/);
    expect(STAND_IN_calls.events).toBe(0);
  });

  it("a saved place several blocks past the newest block is an empty, complete look that keeps the place to go on from", async () => {
    const res = await get("fromBlock=50005");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ events: [], fromBlock: "50005", toBlock: "50000", complete: true, nextToBlock: null, nextFromBlock: "50005", latestBlock: "50000" });
    expect(STAND_IN_calls.events).toBe(0);
  });

  it("a start past the newest block with an end asked for below the newest block is a reversed pair and refused by name", async () => {
    const res = await get("fromBlock=50005&toBlock=20000");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_block_range", from_block: "50005", to_block: "20000" });
    expect(res.json().message).toMatch(/fromBlock 50005 is after toBlock 20000/);
    expect(STAND_IN_calls.events).toBe(0);
  });

  it("an ordinary window is read and names the network and the newest block", async () => {
    const body = (await get("fromBlock=45000&toBlock=50000")).json();
    expect(body).toMatchObject({ fromBlock: "45000", toBlock: "50000", complete: false, nextToBlock: "44999", nextFromBlock: null, latestBlock: "50000" });
    expect(body.events).toHaveLength(1);
    expect(typeof body.chainId).toBe("number");
  });

  it("a window that ends in the past is complete and still says that later blocks have to be asked for", async () => {
    creation = 15_000n;
    const body = (await get("toBlock=20000")).json();
    expect(body).toMatchObject({ fromBlock: "15000", toBlock: "20000", complete: true, nextToBlock: null, nextFromBlock: "20001", latestBlock: "50000" });
  });
});
