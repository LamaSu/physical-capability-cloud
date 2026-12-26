import { describe, expect, it } from "vitest";
import { MAX_EVENT_PIECES, readEscrowHistory } from "../tools/escrow-events.js";

const SPAN = 10_000;

/** A stand-in gateway: pieces of SPAN blocks, both ends included, ending at toBlock, down to `beginning`. */
function STAND_IN_gateway(latest: number, beginning: number, eventEvery = 5_000) {
  const asked: Array<{ toBlock?: string }> = [];
  const fetchPiece = async (query: { fromBlock?: string; toBlock?: string }) => {
    asked.push({ toBlock: query.toBlock });
    const to = query.toBlock === undefined ? latest : Math.min(Number(query.toBlock), latest);
    const from = Math.max(beginning, to - SPAN + 1);
    const events = [];
    for (let b = Math.ceil(from / eventEvery) * eventEvery; b <= to; b += eventEvery) events.push({ eventName: "TEST_event", blockNumber: b });
    const complete = from <= beginning;
    return { events, fromBlock: String(from), toBlock: String(to), complete, earlierMayExist: !complete, nextToBlock: complete ? null : String(from - 1), nextFromBlock: to >= latest ? null : String(to + 1) };
  };
  return { asked, fetchPiece };
}

describe("escrow event history pages back by itself", () => {
  it("reads back to the beginning, each piece ending where the last said, events oldest first", async () => {
    const gw = STAND_IN_gateway(35_000, 0);
    const history = await readEscrowHistory(gw.fetchPiece);
    expect(history.complete).toBe(true);
    expect(history.nextToBlock).toBeNull();
    expect(history.pieces).toBe(4);
    expect(gw.asked.map((q) => q.toBlock)).toEqual([undefined, "25000", "15000", "5000"]);
    const blocks = history.events.map((e) => (e as { blockNumber: number }).blockNumber);
    expect(blocks).toEqual([...blocks].sort((a, b) => a - b));
    expect(new Set(blocks).size).toBe(blocks.length);
    expect(blocks[0]).toBe(0);
  });

  it(`stops after ${MAX_EVENT_PIECES} pieces and says it stopped before the beginning`, async () => {
    const gw = STAND_IN_gateway(1_000_000, 0);
    const history = await readEscrowHistory(gw.fetchPiece);
    expect(gw.asked).toHaveLength(MAX_EVENT_PIECES);
    expect(history.complete).toBe(false);
    expect(history.nextToBlock).not.toBeNull();
    expect(history.note).toMatch(/earlier events may exist/);
  });

  it("names where to read on forwards: past an earlier toBlock, and nowhere once the newest block was read", async () => {
    const gw = STAND_IN_gateway(35_000, 0);
    const earlier = await readEscrowHistory(gw.fetchPiece, { toBlock: "20000" });
    expect(earlier.nextFromBlock).toBe("20001");
    const later = await readEscrowHistory(gw.fetchPiece, { fromBlock: earlier.nextFromBlock! });
    expect(later.nextFromBlock).toBeNull();
    const blocks = later.events.map((e) => (e as { blockNumber: number }).blockNumber);
    expect(blocks).toEqual([25_000, 30_000, 35_000]);
  });

  it("stops at the fromBlock asked for and drops what lies before it", async () => {
    const gw = STAND_IN_gateway(50_000, 0);
    const history = await readEscrowHistory(gw.fetchPiece, { fromBlock: "32000" });
    expect(history.complete).toBe(true);
    expect(gw.asked).toHaveLength(2);
    expect(history.events.every((e) => (e as { blockNumber: number }).blockNumber >= 32_000)).toBe(true);
  });

  it("refuses a malformed fromBlock by name, before asking the gateway", async () => {
    const gw = STAND_IN_gateway(35_000, 0);
    await expect(readEscrowHistory(gw.fetchPiece, { fromBlock: "TEST_block" })).rejects.toThrow(/fromBlock must be a whole block number/);
    expect(gw.asked).toHaveLength(0);
  });

  it("a refusal after the first piece keeps the pieces already read and says where to continue", async () => {
    const gw = STAND_IN_gateway(35_000, 0);
    let calls = 0;
    const STAND_IN_busyGateway = async (query: { fromBlock?: string; toBlock?: string }) => {
      if (++calls === 3) throw new Error("TEST_chain_reads_busy");
      return gw.fetchPiece(query);
    };
    const history = await readEscrowHistory(STAND_IN_busyGateway);
    expect(history.pieces).toBe(2);
    expect(history.complete).toBe(false);
    expect(history.nextToBlock).toBe("15000");
    expect(history.note).toMatch(/TEST_chain_reads_busy/);
    expect(history.note).toMatch(/toBlock=15000/);
  });

  it("a refusal of the first piece is passed on", async () => {
    await expect(readEscrowHistory(async () => { throw new Error("TEST_chain_reads_busy"); })).rejects.toThrow("TEST_chain_reads_busy");
  });

  it("refuses an answer that does not name its blocks, instead of calling it the whole history", async () => {
    await expect(readEscrowHistory(async () => ({ events: [] }))).rejects.toThrow(/cannot be paged/);
  });
});
