/**
 * The chain reads under /api/escrow/chain/** go through the shared chain-read guard on the real
 * routes: each one counts against the per-minute limit, repeats and simultaneous reads count once,
 * and the event read names the piece of history it covers.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const STAND_IN_facade = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; args: unknown[] }>,
  release: null as null | (() => void),
}));

vi.mock("../facades/index.js", () => {
  const record = (name: string, answer: unknown) => async (...args: unknown[]) => {
    STAND_IN_facade.calls.push({ name, args });
    if (STAND_IN_facade.release === null) return answer;
    await new Promise<void>((resolve) => { const prev = STAND_IN_facade.release!; STAND_IN_facade.release = () => { prev(); resolve(); }; });
    return answer;
  };
  const facade = {
    getChainEvents: record("getChainEvents", { success: true, data: [{ eventName: "TEST_Funded", blockNumber: 45_000 }] }),
    getTokenBalance: record("getTokenBalance", { success: true, data: { balance: "1" } }),
    getTokenAllowance: record("getTokenAllowance", { success: true, data: { allowance: "1" } }),
    getDispute: record("getDispute", { success: true, data: { disputed: false } }),
    getChainState: record("getChainState", { success: true, data: { state: "TEST_state" } }),
  };
  return { getSettlementFacade: () => facade };
});

import { escrowRoutes } from "../routes/escrow.js";
import {
  CHAIN_READS_PER_MINUTE, MAX_CHAIN_LOG_BLOCKS, __setChainReadGuardForTest, guardedChainRead,
} from "../services/chain-read-guard.js";

const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const TOKEN = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const LATEST = 50_000n;
let clock = 1_000_000;
let app: FastifyInstance;

async function useUpTheMinute(): Promise<void> {
  for (let i = 0; i < CHAIN_READS_PER_MINUTE; i++) {
    await guardedChainRead(`TEST_filler:${i}`, async () => i);
  }
}

beforeEach(async () => {
  STAND_IN_facade.calls = [];
  STAND_IN_facade.release = null;
  __setChainReadGuardForTest({ latestBlock: async () => LATEST, now: () => clock });
  app = Fastify();
  await app.register(escrowRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });
afterAll(() => __setChainReadGuardForTest());

describe("every chain read under /api/escrow/chain/** counts against the shared limit", () => {
  const routes = [
    `/api/escrow/chain/${ESCROW}/events`,
    `/api/escrow/chain/token/${TOKEN}/balance/${ACCOUNT}`,
    `/api/escrow/chain/token/${TOKEN}/allowance/${ACCOUNT}/${ESCROW}`,
    `/api/escrow/chain/${ESCROW}/dispute/0`,
    `/api/escrow/chain/${ESCROW}/state`,
  ];
  for (const url of routes) {
    it(`refuses by name once the minute's reads are used: ${url.replace(/0x[0-9a-fA-F]{40}/g, "<address>")}`, async () => {
      __setChainReadGuardForTest({ latestBlock: async () => LATEST, now: () => clock });
      // The event read needs the latest block first; it is read before the minute is used up.
      if (url.endsWith("/events")) await guardedChainRead("latest-block", async () => LATEST.toString());
      await useUpTheMinute();
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: "chain_reads_busy" });
      expect(res.headers["retry-after"]).toBeDefined();
      expect(STAND_IN_facade.calls).toEqual([]);
    });
  }
});

describe("reads of the same thing at the same moment share one answer", () => {
  it("two simultaneous state reads make one node call and count once", async () => {
    // The node holds its answer until both requests have arrived.
    STAND_IN_facade.release = () => {};
    const url = `/api/escrow/chain/${ESCROW}/state`;
    const first = app.inject({ method: "GET", url });
    const second = app.inject({ method: "GET", url });
    await new Promise((r) => setTimeout(r, 20));
    STAND_IN_facade.release!();
    const [a, b] = await Promise.all([first, second]);
    expect(a.statusCode).toBe(200);
    expect(b.json()).toEqual(a.json());
    expect(STAND_IN_facade.calls.filter((c) => c.name === "getChainState")).toHaveLength(1);
    // One read counted: every other read of the minute is still free.
    for (let i = 0; i < CHAIN_READS_PER_MINUTE - 1; i++) {
      expect((await guardedChainRead(`TEST_after:${i}`, async () => i)).ok).toBe(true);
    }
    expect((await guardedChainRead("TEST_one_too_many", async () => 0)).ok).toBe(false);
  });
});

describe("a cut history says so", () => {
  it("names the blocks it covers, that earlier events may exist, and where the next earlier piece ends", async () => {
    const res = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events` });
    expect(res.statusCode).toBe(200);
    const from = LATEST - MAX_CHAIN_LOG_BLOCKS + 1n;
    // Both ends are read, so the piece holds exactly MAX_CHAIN_LOG_BLOCKS blocks.
    expect(LATEST - from + 1n).toBe(MAX_CHAIN_LOG_BLOCKS);
    expect(res.json()).toMatchObject({
      fromBlock: from.toString(), toBlock: LATEST.toString(), complete: false, earlierMayExist: true,
      nextToBlock: (from - 1n).toString(), creationBlock: null,
    });
    // The upper end is fixed: the node is asked for exactly the blocks the answer names.
    expect(STAND_IN_facade.calls[0]).toEqual({ name: "getChainEvents", args: [ESCROW, from, LATEST] });
  });

  it("the next earlier piece ends where the last one said, and the upper end never passes it", async () => {
    const res = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?toBlock=39999` });
    expect(res.json()).toMatchObject({ fromBlock: "30000", toBlock: "39999", nextToBlock: "29999" });
    expect(STAND_IN_facade.calls[0]?.args).toEqual([ESCROW, 30_000n, 39_999n]);
  });

  it("when the server knows the block the escrow was made in, the history ends there and is complete", async () => {
    __setChainReadGuardForTest({
      latestBlock: async () => LATEST, now: () => clock,
      creationBlock: (address) => (address === ESCROW.toLowerCase() ? 44_000n : undefined),
    });
    const res = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events` });
    expect(res.json()).toMatchObject({
      fromBlock: "44000", toBlock: LATEST.toString(), creationBlock: "44000", complete: true, earlierMayExist: false, nextToBlock: null,
    });
  });

  it("a forward piece that begins before the escrow was made says no earlier events exist", async () => {
    __setChainReadGuardForTest({
      latestBlock: async () => LATEST, now: () => clock,
      creationBlock: (address) => (address === ESCROW.toLowerCase() ? 500n : undefined),
    });
    const before = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?fromBlock=100` });
    expect(before.json()).toMatchObject({ complete: false, earlierMayExist: false, nextToBlock: null });
    const after = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?fromBlock=600` });
    expect(after.json()).toMatchObject({ complete: false, earlierMayExist: true, nextToBlock: "599" });
  });

  it("a start block alone further back than one piece gets the piece that begins there, and names where the next one begins", async () => {
    const res = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?fromBlock=100` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      fromBlock: "100", toBlock: (100n + MAX_CHAIN_LOG_BLOCKS - 1n).toString(), complete: false,
      nextFromBlock: (100n + MAX_CHAIN_LOG_BLOCKS).toString(),
    });
    expect(STAND_IN_facade.calls[0]).toEqual({ name: "getChainEvents", args: [ESCROW, 100n, 100n + MAX_CHAIN_LOG_BLOCKS - 1n] });
    // Paging on: the last piece ends at the newest block, and has no next one.
    const last = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?fromBlock=${LATEST - 5n}` });
    expect(last.json()).toMatchObject({ fromBlock: (LATEST - 5n).toString(), toBlock: LATEST.toString(), nextFromBlock: null });
    const newest = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events` });
    expect(newest.json().nextFromBlock).toBeNull();
  });

  it("a start and an end too far apart are refused as before, and the node is not asked", async () => {
    const res = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?fromBlock=100&toBlock=40000` });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "block_range_too_large", smallest_from_block: "30001" });
    expect(STAND_IN_facade.calls).toEqual([]);
  });

  it("refuses a malformed end block and an end before the start, by name", async () => {
    const bad = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?toBlock=TEST_block` });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: "invalid_block_range" });
    const crossed = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events?fromBlock=45000&toBlock=44000` });
    expect(crossed.statusCode).toBe(400);
    expect(crossed.json()).toMatchObject({ error: "invalid_block_range" });
    expect(STAND_IN_facade.calls).toEqual([]);
  });
});
