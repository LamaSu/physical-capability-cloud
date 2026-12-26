/**
 * A tool that changes something: when the gateway cannot tell whether the work was done (no answer
 * in time, a broken exchange, a redirect) it says so by name and settles no payment, and a repeat
 * with the same key does not call the tool again. An answer of success longer than the byte cap is
 * paid, and its body is withheld with a reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { DigitalCaptureClass, TrustTier, type IndexedTool, type X402PaymentPayload } from "@pcc/spec";
import { priceTagHmac, toAtomicUsdc } from "@pcc/aggregator";
import { aggregatorRoutes, getAggregatorRegistry, _resetAggregatorRegistryForTests } from "../routes/aggregator/index.js";
import { TOOL_CALL_TIMEOUT_MS, _clearUnknownOutcomesForTests } from "../routes/aggregator/invoke.js";
import {
  _setOutboundDepsForTests, DEFAULT_TIMEOUT_MS, OutboundError,
  type OutboundTransportRequest, type OutboundTransportResponse,
} from "../services/outbound-url-guard.js";
import { closeStore, initStore } from "../db.js";
import { TEST_PAYMENT_RECIPIENT } from "./helpers/payment-recipient.js";

const SHA = `sha256:${"a".repeat(64)}` as const;
const TEST_HMAC = "0123456789abcdef".repeat(4);
// An invented payee (the gate refuses a public test account as payee) and local chain 31337 public
// test account 2 as payer; nothing is sent to a chain.
const TEST_PAYEE = TEST_PAYMENT_RECIPIENT;
const TEST_PAYER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
// The facilitator is answered by a stand-in global fetch and never dialed.
const STAND_IN_FACILITATOR = "http://127.0.0.1:9";
const STAND_IN_PUBLIC_ADDRESS = "93.184.216.34";

let app: FastifyInstance;
let transportCalls: OutboundTransportRequest[];
let answer: (req: OutboundTransportRequest) => Promise<OutboundTransportResponse>;
let settleCalls: number;
let settleWorks: boolean;

function tool(id: string, opts: { paid?: boolean } = {}): IndexedTool {
  return {
    id, cid: SHA, version: "1.0.0",
    source: { type: "mcp-directory", url: "https://TEST_directory.example", fetchedAt: "2026-05-23T00:00:00.000Z" },
    ingestedAt: "2026-05-23T00:00:00.000Z", ingestionMethod: "mcp-list", upstreamUrl: "https://TEST_tool.example/act",
    skills: [], domains: [], features: [], inputSchema: { type: "object" },
    description: "TEST tool that changes something", actionClass: "write", assuranceCeiling: DigitalCaptureClass.DCC1,
    trustTier: TrustTier.AUTO_INDEXED, knownVulns: [], lastFetchedAt: "2026-05-23T00:00:00.000Z",
    invocationCount: 0, driftAlerts: [], schemaHashHistory: [SHA], hostingPeers: [],
    ...(opts.paid ? { pricing: { perCallUsdc: "0.01" } } : {}),
  };
}

function payment(toolId: string, nonce = "0x" + "fa".repeat(32)): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const validUntil = String(nowSec + 300);
  const amount = toAtomicUsdc("0.01");
  const network = "eip155:84532";
  const priceTag = priceTagHmac({ toolId, amount, network, payTo: TEST_PAYEE, validUntil }, TEST_HMAC);
  const payload: X402PaymentPayload = {
    x402Version: 2,
    accepted: {
      scheme: "exact", network, amount, asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", payTo: TEST_PAYEE,
      maxTimeoutSeconds: 300, extra: { priceTag, validUntil, toolId },
    },
    payload: {
      signature: "0x" + "ab".repeat(65),
      authorization: {
        from: TEST_PAYER, to: TEST_PAYEE, value: amount,
        validAfter: String(nowSec - 60), validBefore: String(nowSec + 240), nonce,
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

function invoke(toolId: string, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: `/api/aggregator/invoke/${toolId}`, headers, payload: { args: { TEST_arg: 1 } } });
}

const ok = (body: string, truncated = false): OutboundTransportResponse =>
  ({ status: 200, headers: {}, bytesRead: body.length, truncated, body: Buffer.from(body) });

beforeEach(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_X402_ENABLED", "true");
  vi.stubEnv("PCC_X402_CHAIN", "base-sepolia");
  vi.stubEnv("PCC_X402_FACILITATOR_URL", STAND_IN_FACILITATOR);
  vi.stubEnv("PCC_AGGREGATOR_TREASURY", TEST_PAYEE);
  vi.stubEnv("PCC_X402_HMAC_KEY", TEST_HMAC);
  initStore({ seed: false });
  _resetAggregatorRegistryForTests();
  _clearUnknownOutcomesForTests();
  transportCalls = [];
  settleCalls = 0;
  settleWorks = true;
  answer = async () => ok('{"TEST_done":true}');
  _setOutboundDepsForTests({
    resolve: async () => [{ address: STAND_IN_PUBLIC_ADDRESS, family: 4 }],
    transport: async (req) => { transportCalls.push(req); return answer(req); },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/verify")) return new Response(JSON.stringify({ isValid: true, payer: TEST_PAYER }), { status: 200 });
    if (url.endsWith("/settle")) {
      settleCalls++;
      if (!settleWorks) return new Response(JSON.stringify({ success: false, errorReason: "TEST_settle_failed" }), { status: 500 });
      return new Response(JSON.stringify({ success: true, transaction: "0x" + "cd".repeat(32), network: "eip155:84532", payer: TEST_PAYER }), { status: 200 });
    }
    throw new Error(`STAND_IN_FETCH: no answer for ${url}`);
  });
  app = Fastify({ logger: false });
  await app.register(aggregatorRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  _setOutboundDepsForTests(null);
  _clearUnknownOutcomesForTests();
  _resetAggregatorRegistryForTests();
  closeStore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("a tool that changes something", () => {
  it("waits for the tool as long as the named constant, longer than the guard's default", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_slow"));
    expect((await invoke("TEST_tool_slow")).statusCode).toBe(200);
    expect(TOOL_CALL_TIMEOUT_MS).toBeGreaterThan(DEFAULT_TIMEOUT_MS);
    expect(transportCalls[0]!.timeoutMs).toBeGreaterThan(TOOL_CALL_TIMEOUT_MS - 5_000);
  });

  it("names an unknown outcome and settles nothing when the answer comes too late", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_late", { paid: true }));
    answer = async () => { throw new OutboundError("timeout", "request timed out"); };
    const res = await invoke("TEST_tool_late", { "payment-signature": payment("TEST_tool_late") });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({
      error: "tool_outcome_unknown",
      message: "tool TEST_tool_late: the call was sent and its outcome is not known; it may have been carried out, and no payment was settled",
    });
    expect(settleCalls).toBe(0);
  });

  it("names an unknown outcome when the tool answers with a redirect", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_redirect"));
    answer = async () => ({ status: 303, headers: { location: "https://TEST_elsewhere.example/" }, bytesRead: 0, truncated: false });
    const res = await invoke("TEST_tool_redirect");
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("tool_outcome_unknown");
    expect(res.body).not.toContain("TEST_elsewhere");
  });

  it("pays an answer of success longer than the byte cap and withholds its body", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_long", { paid: true }));
    answer = async () => ok('{"TEST_partial":', true);
    const res = await invoke("TEST_tool_long", { "payment-signature": payment("TEST_tool_long") });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.result).toBeNull();
    expect(body.resultWithheld).toBe("answer_too_large");
    expect(body.payment.txHash).toBe("0x" + "cd".repeat(32));
    expect(settleCalls).toBe(1);
    expect(res.body).not.toContain("TEST_partial");
  });

  it("does not call the tool again for a repeat with the same Idempotency-Key after an unknown outcome", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_once"));
    answer = async () => { throw new OutboundError("timeout", "request timed out"); };
    expect((await invoke("TEST_tool_once", { "idempotency-key": "TEST_key_1" })).json().error).toBe("tool_outcome_unknown");
    answer = async () => ok('{"TEST_done":true}');
    const repeat = await invoke("TEST_tool_once", { "idempotency-key": "TEST_key_1" });
    expect(repeat.statusCode).toBe(409);
    expect(repeat.json()).toEqual({
      error: "tool_outcome_unknown",
      message: "tool TEST_tool_once: an earlier call with this key has no known outcome; the tool was not called again",
    });
    expect(transportCalls).toHaveLength(1);
    // Another key is another call.
    expect((await invoke("TEST_tool_once", { "idempotency-key": "TEST_key_2" })).statusCode).toBe(200);
    expect(transportCalls).toHaveLength(2);
  });

  it("does not call the tool a second time for the same payment while the first call runs", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_busy", { paid: true }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    answer = async () => { await held; return ok('{"TEST_done":true}'); };
    const sig = payment("TEST_tool_busy");
    const first = invoke("TEST_tool_busy", { "payment-signature": sig });
    await vi.waitFor(() => expect(transportCalls).toHaveLength(1));
    const second = await invoke("TEST_tool_busy", { "payment-signature": sig });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("tool_outcome_unknown");
    release();
    expect((await first).statusCode).toBe(200);
    expect(transportCalls).toHaveLength(1);
    expect(settleCalls).toBe(1);
  });

  it("calls the tool again with the same key once the earlier outcome is known", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_known"));
    expect((await invoke("TEST_tool_known", { "idempotency-key": "TEST_key_3" })).statusCode).toBe(200);
    expect((await invoke("TEST_tool_known", { "idempotency-key": "TEST_key_3" })).statusCode).toBe(200);
    expect(transportCalls).toHaveLength(2);
  });

  it("keeps the keys when the tool has answered and the settlement fails: a repeat is not sent, and says why", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_unsettled", { paid: true }));
    settleWorks = false;
    const first = await invoke("TEST_tool_unsettled", { "payment-signature": payment("TEST_tool_unsettled"), "idempotency-key": "TEST_key_4" });
    expect(first.statusCode).not.toBe(200);
    expect(settleCalls).toBe(1);
    settleWorks = true;
    const repeat = await invoke("TEST_tool_unsettled", { "payment-signature": payment("TEST_tool_unsettled", "0x" + "fb".repeat(32)), "idempotency-key": "TEST_key_4" });
    expect(repeat.statusCode).toBe(409);
    expect(repeat.json()).toEqual({
      error: "tool_outcome_unknown",
      message: "tool TEST_tool_unsettled: the tool answered an earlier call with this key, but its payment was not settled, so the answer was not passed on and the work may have been done; the tool was not called again",
    });
    const samePayment = await invoke("TEST_tool_unsettled", { "payment-signature": payment("TEST_tool_unsettled") });
    expect(samePayment.statusCode).toBe(409);
    expect(transportCalls).toHaveLength(1);
  });

  it("keeps the keys of a paid call whose tool answered with a server error, since its work may have been done", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_5xx", { paid: true }));
    answer = async () => ({ status: 500, headers: {}, body: Buffer.from("{}"), bytesRead: 2, truncated: false });
    expect((await invoke("TEST_tool_5xx", { "payment-signature": payment("TEST_tool_5xx"), "idempotency-key": "TEST_key_5" })).json().error).toBe("upstream_error");
    expect(settleCalls).toBe(0);
    const repeat = await invoke("TEST_tool_5xx", { "payment-signature": payment("TEST_tool_5xx", "0x" + "fc".repeat(32)), "idempotency-key": "TEST_key_5" });
    expect(repeat.statusCode).toBe(409);
    expect(transportCalls).toHaveLength(1);
  });

  it("gives the keys back once the payment is settled", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool_paid_known", { paid: true }));
    expect((await invoke("TEST_tool_paid_known", { "payment-signature": payment("TEST_tool_paid_known"), "idempotency-key": "TEST_key_6" })).statusCode).toBe(200);
    expect((await invoke("TEST_tool_paid_known", { "payment-signature": payment("TEST_tool_paid_known", "0x" + "fd".repeat(32)), "idempotency-key": "TEST_key_6" })).statusCode).toBe(200);
    expect(transportCalls).toHaveLength(2);
    expect(settleCalls).toBe(2);
  });
});
