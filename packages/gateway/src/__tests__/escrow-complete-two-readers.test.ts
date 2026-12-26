/**
 * One bounded window of an escrow's history, read from the real route two ways: over HTTP the
 * piece is complete only at the beginning of the history and names nextToBlock; the tool reads on
 * itself and calls the same window complete. The served texts say each, and the HTTP way of
 * reading on that they give works against the route.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../facades/index.js", () => {
  const facade = {
    getChainEvents: async (_address: string, from: bigint, to: bigint) => ({ success: true, data: [{ eventName: "TEST_Funded", blockNumber: Number(to), from: String(from) }] }),
  };
  return { getSettlementFacade: () => facade };
});

import { escrowRoutes } from "../routes/escrow.js";
import { __setChainReadGuardForTest } from "../services/chain-read-guard.js";
import { readEscrowHistory } from "../../../mcp-server/src/tools/escrow-events.js";

const ESCROW = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const LATEST = 50_000n;
let app: FastifyInstance;

beforeEach(async () => {
  __setChainReadGuardForTest({ latestBlock: async () => LATEST, now: () => 1_000_000, creationBlock: () => undefined });
  app = Fastify();
  await app.register(escrowRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });
afterAll(() => __setChainReadGuardForTest());

const ask = async (query: { fromBlock?: string; toBlock?: string }) => {
  const res = await app.inject({ method: "GET", url: `/api/escrow/chain/${ESCROW}/events`, query });
  if (res.statusCode !== 200) throw new Error(res.json().message ?? `status ${res.statusCode}`);
  return res.json();
};
const repo = resolve(__dirname, "../../../..");
const restText = (JSON.parse(readFileSync(resolve(repo, "apps/dashboard/public/agent-package.json"), "utf8")) as { tools: Array<{ name: string; description: string }> })
  .tools.find((t) => t.name === "get_escrow_events")!.description;

describe("escrow history: blocks 45,000 to 50,000 over HTTP and through the tool", () => {
  it("over HTTP the window is not complete and names nextToBlock; reading on as the agent package says reaches the earlier piece", async () => {
    const piece = await ask({ fromBlock: "45000", toBlock: "50000" });
    expect(piece).toMatchObject({ fromBlock: "45000", toBlock: "50000", complete: false, nextToBlock: "44999" });
    expect(restText).toContain("answers `complete: false` with nextToBlock (fromBlock minus 1)");
    expect(restText).toContain("ask again without fromBlock and with toBlock=nextToBlock");
    const earlier = await ask({ toBlock: piece.nextToBlock });
    expect(earlier).toMatchObject({ toBlock: "44999", fromBlock: "35000", complete: false, nextToBlock: "34999" });
    expect(earlier.events).toEqual([expect.objectContaining({ blockNumber: 44_999 })]);
  });

  it("an empty look past the newest block is complete without reaching the creation block, and the agent package says so", async () => {
    __setChainReadGuardForTest({ latestBlock: async () => LATEST, now: () => 1_000_000, creationBlock: () => 40_000n });
    const piece = await ask({ fromBlock: "50001" });
    expect(piece).toMatchObject({ fromBlock: "50001", complete: true, nextToBlock: null, nextFromBlock: "50001", creationBlock: "40000" });
    expect(restText).toContain("or is an empty look (below), which is complete because it holds no blocks");
  });

  it("the tool reads the same window from the same route and calls it complete", async () => {
    const history = await readEscrowHistory(ask, { fromBlock: "45000", toBlock: "50000" });
    expect(history).toMatchObject({ fromBlock: "45000", toBlock: "50000", complete: true, nextToBlock: null, pieces: 1 });
    expect(restText).toContain("calls the same window complete once it reaches your fromBlock");
  });
});
