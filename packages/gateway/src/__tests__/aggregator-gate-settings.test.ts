/**
 * The aggregator's payment gate and its settings, for a paid and a free tool:
 *   off (PCC_X402_ENABLED not "true")      → both tools are called, free;
 *   right chain and payee                  → the paid tool answers 402 with a price, the free tool is called;
 *   wrong chain, or an unusable payee      → the paid tool answers 503 payment_gate_misconfigured and is not
 *                                            called; the free tool is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { DigitalCaptureClass, TrustTier, type IndexedTool } from "@pcc/spec";
import { aggregatorRoutes, getAggregatorRegistry, _resetAggregatorRegistryForTests } from "../routes/aggregator/index.js";
import { _setOutboundDepsForTests, type OutboundTransportRequest } from "../services/outbound-url-guard.js";
import { closeStore, initStore } from "../db.js";
import { TEST_PAYMENT_RECIPIENT } from "./helpers/payment-recipient.js";

const SHA = `sha256:${"a".repeat(64)}` as const;
let app: FastifyInstance;
let calls: OutboundTransportRequest[];

function tool(id: string, paid: boolean): IndexedTool {
  return {
    id, cid: SHA, version: "1.0.0",
    source: { type: "mcp-directory", url: "https://TEST-directory.example.com", fetchedAt: "2026-05-23T00:00:00.000Z" },
    ingestedAt: "2026-05-23T00:00:00.000Z", ingestionMethod: "mcp-list", upstreamUrl: `https://TEST-tool.example.com/${id}`,
    skills: [], domains: [], features: [], inputSchema: { type: "object" },
    description: "TEST tool", actionClass: "read", assuranceCeiling: DigitalCaptureClass.DCC1,
    trustTier: TrustTier.AUTO_INDEXED, knownVulns: [], lastFetchedAt: "2026-05-23T00:00:00.000Z",
    invocationCount: 0, driftAlerts: [], schemaHashHistory: [SHA], hostingPeers: [],
    ...(paid ? { pricing: { perCallUsdc: "0.01" } } : {}),
  };
}

async function start(env: Record<string, string>): Promise<void> {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  initStore({ seed: false });
  _resetAggregatorRegistryForTests();
  getAggregatorRegistry().upsert(tool("TEST_paid", true));
  getAggregatorRegistry().upsert(tool("TEST_free", false));
  app = Fastify({ logger: false });
  await app.register(aggregatorRoutes);
  await app.ready();
}

const invoke = (toolId: string) => app.inject({ method: "POST", url: `/api/aggregator/invoke/${toolId}`, payload: { args: {} } });

beforeEach(() => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_X402_HMAC_KEY", "0123456789abcdef".repeat(4));
  calls = [];
  _setOutboundDepsForTests({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => { calls.push(req); return { status: 200, headers: {}, bytesRead: 2, truncated: false, body: Buffer.from("{}") }; },
  });
});

afterEach(async () => {
  await app?.close();
  closeStore();
  _setOutboundDepsForTests(null);
  vi.unstubAllEnvs();
});

const RIGHT = { PCC_X402_ENABLED: "true", PCC_X402_CHAIN: "base-sepolia", PCC_AGGREGATOR_TREASURY: TEST_PAYMENT_RECIPIENT };

describe("the aggregator's payment gate settings", () => {
  it("off: both tools are called", async () => {
    await start({ PCC_X402_ENABLED: "false" });
    expect((await invoke("TEST_paid")).statusCode).toBe(200);
    expect((await invoke("TEST_free")).statusCode).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("right: the paid tool asks for payment, the free tool is called", async () => {
    await start(RIGHT);
    const paid = await invoke("TEST_paid");
    expect(paid.statusCode, paid.body).toBe(402);
    expect((await invoke("TEST_free")).statusCode).toBe(200);
    expect(calls.map((c) => c.url.pathname)).toEqual(["/TEST_free"]);
  });

  for (const [label, env] of [
    ["an unknown chain", { ...RIGHT, PCC_X402_CHAIN: "TEST_chain" }],
    ["an empty chain", { ...RIGHT, PCC_X402_CHAIN: "" }],
    ["no payee", { ...RIGHT, PCC_AGGREGATOR_TREASURY: "" }],
    ["a payee of repeated digits", { ...RIGHT, PCC_AGGREGATOR_TREASURY: "0x1111111111111111111111111111111111111111" }],
    ["a public test account as payee", { ...RIGHT, PCC_AGGREGATOR_TREASURY: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }],
  ] as const) {
    it(`wrong (${label}): the paid tool is refused by name and not called, the free tool is called`, async () => {
      await start(env);
      const paid = await invoke("TEST_paid");
      expect(paid.statusCode, paid.body).toBe(503);
      expect(paid.json().error).toBe("payment_gate_misconfigured");
      expect(paid.body).not.toContain(env.PCC_AGGREGATOR_TREASURY || "TEST_none");
      expect((await invoke("TEST_free")).statusCode).toBe(200);
      expect(calls.map((c) => c.url.pathname)).toEqual(["/TEST_free"]);
    });
  }
});
