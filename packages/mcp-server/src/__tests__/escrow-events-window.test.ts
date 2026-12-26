import { describe, expect, it } from "vitest";
import { readEscrowHistory } from "../tools/escrow-events.js";

const LATEST = 50_000;

/** A stand-in gateway that decides reversed pairs the way the server's route does, and records every question. */
function STAND_IN_gateway() {
  const asked: Array<{ fromBlock?: string; toBlock?: string }> = [];
  const fetchPiece = async (q: { fromBlock?: string; toBlock?: string }) => {
    asked.push(q);
    const to = q.toBlock === undefined ? LATEST : Math.min(Number(q.toBlock), LATEST);
    if (q.fromBlock !== undefined && Number(q.fromBlock) > to) {
      const from = Number(q.fromBlock);
      if (from === to + 1 || (from > LATEST && (q.toBlock === undefined || Number(q.toBlock) >= LATEST))) {
        return { events: [], fromBlock: q.fromBlock, toBlock: String(to), complete: true, nextToBlock: null, nextFromBlock: q.fromBlock, chainId: 31337, latestBlock: String(LATEST) };
      }
      const endName = q.toBlock === undefined || Number(q.toBlock) > LATEST ? "the newest block" : "toBlock";
      throw new Error(`invalid_block_range: fromBlock ${from} is after ${endName} ${to}`);
    }
    const from = Math.max(0, to - 9_999);
    return { events: [{ eventName: "TEST_event", blockNumber: to }], fromBlock: String(from), toBlock: String(to), complete: from === 0, nextToBlock: from === 0 ? null : String(from - 1), nextFromBlock: to >= LATEST ? null : String(to + 1), chainId: 31337, latestBlock: String(LATEST) };
  };
  return { asked, fetchPiece };
}

describe("escrow history: the tool uses the gateway's decision on the window", () => {
  it("the follow-up at the tip is an empty, complete look that names where to ask next", async () => {
    const gw = STAND_IN_gateway();
    const h = await readEscrowHistory(gw.fetchPiece, { fromBlock: "50001" });
    expect(h).toMatchObject({ events: [], fromBlock: "50001", toBlock: "50000", complete: true, nextFromBlock: "50001", chainId: 31337, latestBlock: "50000" });
    expect(gw.asked.at(-1)).toEqual({ fromBlock: "50001" });
  });

  it("the tool passes the pair as asked, so the gateway's answer and words are the route's", async () => {
    const gw = STAND_IN_gateway();
    const h = await readEscrowHistory(gw.fetchPiece, { fromBlock: "50001", toBlock: "60000" });
    expect(h).toMatchObject({ events: [], fromBlock: "50001", toBlock: "50000", complete: true, nextFromBlock: "50001" });
    expect(gw.asked.at(-1)).toEqual({ fromBlock: "50001", toBlock: "60000" });
    expect(await readEscrowHistory(STAND_IN_gateway().fetchPiece, { fromBlock: "50005" })).toMatchObject({ events: [], fromBlock: "50005", toBlock: "50000", complete: true, nextFromBlock: "50005" });
  });

  it("a start one above the end asked for is passed to the gateway and answered with both bounds as asked", async () => {
    const gw = STAND_IN_gateway();
    const h = await readEscrowHistory(gw.fetchPiece, { fromBlock: "20001", toBlock: "20000" });
    expect(h).toMatchObject({ events: [], fromBlock: "20001", toBlock: "20000", complete: true, nextFromBlock: "20001" });
    expect(gw.asked).toEqual([{ fromBlock: "20001", toBlock: "20000" }]);
  });

  it("any other reversed pair is refused with the gateway's words", async () => {
    const gw = STAND_IN_gateway();
    await expect(readEscrowHistory(gw.fetchPiece, { fromBlock: "20005", toBlock: "20000" })).rejects.toThrow(/fromBlock 20005 is after toBlock 20000/);
  });

  it("an ordinary question is read and names the network and the newest block", async () => {
    const gw = STAND_IN_gateway();
    const h = await readEscrowHistory(gw.fetchPiece, { fromBlock: "45000" });
    expect(h).toMatchObject({ fromBlock: "45000", toBlock: "50000", complete: true, nextFromBlock: null, chainId: 31337, latestBlock: "50000" });
    expect(h.events).toHaveLength(1);
  });

  it("a window that ends in the past is complete and still names where later blocks are asked from", async () => {
    const gw = STAND_IN_gateway();
    const h = await readEscrowHistory(gw.fetchPiece, { fromBlock: "15000", toBlock: "20000" });
    expect(h).toMatchObject({ complete: true, nextFromBlock: "20001", latestBlock: "50000" });
  });
});

describe("escrow history: every served copy carries the same reading", () => {
  it("the tool says what complete means for it; the agent package, its pinned copy in the ADK, llms.txt and the guide say what it means over HTTP", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { ESCROW_EVENTS_DESCRIPTION, ESCROW_HISTORY_READING } = await import("../tools/escrow-events.js");
    const repo = resolve(__dirname, "../../../..");
    const pack = JSON.parse(readFileSync(resolve(repo, "apps/dashboard/public/agent-package.json"), "utf8")) as { tools: Array<{ name: string; description: string }> };
    const pin = await import("../../../adk/src/generated/agent-pin.js") as { AGENT_PACKAGE_DOCS: { tools: Record<string, { description: string }> } };
    const llms = readFileSync(resolve(repo, "apps/dashboard/public/llms.txt"), "utf8");
    const guideRow = readFileSync(resolve(repo, "docs/AGENT_INTEGRATION.md"), "utf8").split("\n").find((l) => l.includes("`/api/escrow/chain/:address/events`"))!;
    const copies = {
      tool: ESCROW_EVENTS_DESCRIPTION,
      pack: pack.tools.find((t) => t.name === "get_escrow_events")!.description,
      pin: pin.AGENT_PACKAGE_DOCS.tools.get_escrow_events.description,
      llms: llms.split("\n").find((l) => l.includes("Escrow history"))!,
      guide: guideRow.replace(/\\\|/g, "|"),
    };
    expect(copies.tool).toContain(ESCROW_HISTORY_READING);
    expect(ESCROW_HISTORY_READING).toContain("keep fromBlock (if you gave one) and pass nextToBlock as toBlock");
    // Over HTTP a window above the escrow's beginning is not complete; reading on drops fromBlock.
    const http = copies.pack.slice(copies.pack.indexOf("Over HTTP"), copies.pack.indexOf("`latestBlock` names"));
    expect(http).toContain("answers `complete: false` with nextToBlock (fromBlock minus 1)");
    expect(http).toContain("ask again without fromBlock and with toBlock=nextToBlock");
    for (const [where, text] of Object.entries(copies).filter(([w]) => w !== "tool")) {
      expect(text, where).toContain(http);
      expect(text, where).not.toContain("keep fromBlock (if you gave one)");
    }
  });
});
