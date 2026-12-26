import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import {
  CHAIN_READ_REPEAT_MS, CHAIN_READS_PER_MINUTE, MAX_CHAIN_LOG_BLOCKS,
  __setChainReadGuardForTest, eventLogStart, guardedChainRead, sendChainReadRefusal,
} from "../services/chain-read-guard.js";

let clock = 1_000_000;
const STAND_IN_now = () => clock;
const STAND_IN_latestBlock = async () => 50_000n;

afterEach(() => __setChainReadGuardForTest());

describe("event-log reads cover at most one query's blocks", () => {
  it("a node that cannot be reached is refused by name, with Retry-After, and is asked again on the next call", async () => {
    let up = false;
    const STAND_IN_unreachableNode = async () => { if (!up) throw new Error("TEST_connection_refused"); return 50_000n; };
    __setChainReadGuardForTest({ latestBlock: STAND_IN_unreachableNode, now: STAND_IN_now });
    const refused = await eventLogStart(undefined);
    expect(refused).toMatchObject({ ok: false, refusal: { status: 503, retryAfterSeconds: 5, body: { error: "chain_node_unavailable" } } });
    up = true;
    expect(await eventLogStart(undefined)).toEqual({ ok: true, fromBlock: 50_000n - MAX_CHAIN_LOG_BLOCKS + 1n });
  });

  it("a start at the smallest allowed block is read; one block earlier is refused and names that block", async () => {
    __setChainReadGuardForTest({ latestBlock: STAND_IN_latestBlock, now: STAND_IN_now });
    const smallest = 50_000n - MAX_CHAIN_LOG_BLOCKS + 1n;
    expect(await eventLogStart(smallest.toString())).toEqual({ ok: true, fromBlock: smallest });
    const refused = await eventLogStart((smallest - 1n).toString());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 400, body: { error: "block_range_too_large", smallest_from_block: smallest.toString() } } });
    expect(await eventLogStart("0")).toMatchObject({ ok: false, refusal: { body: { smallest_from_block: smallest.toString() } } });
  });

  it("no start means the smallest allowed start; a short chain starts at 0; a malformed start is refused by name", async () => {
    __setChainReadGuardForTest({ latestBlock: STAND_IN_latestBlock, now: STAND_IN_now });
    expect(await eventLogStart(undefined)).toEqual({ ok: true, fromBlock: 50_000n - MAX_CHAIN_LOG_BLOCKS + 1n });
    expect(await eventLogStart("TEST_block")).toMatchObject({ ok: false, refusal: { body: { error: "invalid_from_block" } } });
    __setChainReadGuardForTest({ latestBlock: async () => 12n, now: STAND_IN_now });
    expect(await eventLogStart("0")).toEqual({ ok: true, fromBlock: 0n });
  });
});

describe("a read that fails before it starts", () => {
  it("is not left running: the next caller of the same read makes a new read", async () => {
    __setChainReadGuardForTest({ latestBlock: STAND_IN_latestBlock, now: STAND_IN_now });
    const STAND_IN_throwsAtOnce = (): Promise<number> => { throw new Error("TEST_thrown_at_once"); };
    await expect(guardedChainRead("TEST_sync_throw", STAND_IN_throwsAtOnce)).rejects.toThrow("TEST_thrown_at_once");
    expect(await guardedChainRead("TEST_sync_throw", async () => 7)).toEqual({ ok: true, answer: 7 });
  });
});

describe("the same read within a few seconds gets the last answer", () => {
  it("one node call for repeats inside the window, a new one after it; a failed answer is not repeated", async () => {
    __setChainReadGuardForTest({ latestBlock: STAND_IN_latestBlock, now: STAND_IN_now });
    let calls = 0;
    const STAND_IN_read = async () => ({ success: true, n: ++calls });
    expect(await guardedChainRead("TEST_key", STAND_IN_read)).toEqual({ ok: true, answer: { success: true, n: 1 } });
    clock += CHAIN_READ_REPEAT_MS - 1;
    expect(await guardedChainRead("TEST_key", STAND_IN_read)).toEqual({ ok: true, answer: { success: true, n: 1 } });
    clock += 1;
    expect(await guardedChainRead("TEST_key", STAND_IN_read)).toEqual({ ok: true, answer: { success: true, n: 2 } });
    const STAND_IN_failing = async () => ({ success: false, n: ++calls });
    await guardedChainRead("TEST_fail", STAND_IN_failing, (r) => r.success);
    await guardedChainRead("TEST_fail", STAND_IN_failing, (r) => r.success);
    expect(calls).toBe(4);
  });
});

describe("all callers together have a limit per minute", () => {
  it("a clock set back before the window's start begins a new window", async () => {
    clock = 10_000_000;
    __setChainReadGuardForTest({ latestBlock: STAND_IN_latestBlock, now: STAND_IN_now });
    const STAND_IN_read = async () => ({ success: true });
    for (let i = 0; i < CHAIN_READS_PER_MINUTE; i++) expect((await guardedChainRead(`TEST_back_${i}`, STAND_IN_read)).ok).toBe(true);
    expect((await guardedChainRead("TEST_back_over", STAND_IN_read)).ok).toBe(false);
    clock -= 60 * 60 * 1000;
    try {
      expect((await guardedChainRead("TEST_back_after", STAND_IN_read)).ok).toBe(true);
    } finally {
      clock = 1_000_000;
    }
  });

  it("the last read of the minute is made, the next is refused with Retry-After, and the next minute has reads again", async () => {
    __setChainReadGuardForTest({ latestBlock: STAND_IN_latestBlock, now: STAND_IN_now });
    const STAND_IN_read = async () => ({ success: true });
    for (let i = 0; i < CHAIN_READS_PER_MINUTE; i++) {
      expect((await guardedChainRead(`TEST_key_${i}`, STAND_IN_read)).ok).toBe(true);
    }
    const refused = await guardedChainRead("TEST_key_over", STAND_IN_read);
    expect(refused).toMatchObject({ ok: false, refusal: { status: 503, retryAfterSeconds: 60, body: { error: "chain_reads_busy" } } });
    // A repeat of a read already answered still gets its answer.
    expect((await guardedChainRead("TEST_key_0", STAND_IN_read)).ok).toBe(true);

    const app = Fastify({ logger: false });
    app.get("/TEST_refusal", async (_req, reply) => {
      const r = await guardedChainRead("TEST_key_over", STAND_IN_read);
      if (!r.ok) return sendChainReadRefusal(reply, r.refusal);
      return { ok: true };
    });
    const res = await app.inject({ method: "GET", url: "/TEST_refusal" });
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("60");
    await app.close();

    clock += 60_000;
    expect((await guardedChainRead("TEST_key_over", STAND_IN_read)).ok).toBe(true);
  });
});
