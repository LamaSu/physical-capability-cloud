import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { DigitalCaptureClass, TrustTier, type IndexedTool } from "@pcc/spec";
import { aggregatorRoutes, getAggregatorRegistry, _resetAggregatorRegistryForTests } from "../routes/aggregator/index.js";
import { closeStore, initStore } from "../db.js";
import { restoreOutboundDeps, sendOutboundThroughFetch } from "./helpers/outbound-through-fetch.js";

const SHA = "sha256:" + "b".repeat(64);
const tool = (id: string): IndexedTool => ({
  id, cid: SHA, version: "1.0.0",
  source: { type: "mcp-directory", url: "https://TEST-directory.example.com/TEST", fetchedAt: "2026-01-01T00:00:00.000Z" },
  ingestedAt: "2026-01-01T00:00:00.000Z", ingestionMethod: "mcp-list", upstreamUrl: "https://TEST-tool.example.com/TEST",
  skills: ["TEST.echo"], domains: ["test"], features: [], inputSchema: { type: "object" }, description: "TEST",
  actionClass: "read", assuranceCeiling: DigitalCaptureClass.DCC5, trustTier: TrustTier.PCC_NATIVE,
  knownVulns: [], lastFetchedAt: "2026-01-01T00:00:00.000Z", invocationCount: 0, driftAlerts: [],
  schemaHashHistory: [SHA], hostingPeers: [],
} as IndexedTool);

describe("aggregator receipts name a proof only when it was checked", () => {
  // A tool's upstream is a public address; the mocked upstream is reached through the outbound guard.
  beforeEach(() => { _resetAggregatorRegistryForTests(); process.env.PCC_DB_PATH = ":memory:"; initStore({ seed: false }); sendOutboundThroughFetch(); });
  afterEach(() => { closeStore(); vi.restoreAllMocks(); restoreOutboundDeps(); });

  it("a made-up TEE quote, zk proof or signature raises no class and enters no receipt, for nobody and for a stranger", async () => {
    getAggregatorRegistry().upsert(tool("TEST_tool"));
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    const app = Fastify();
    await app.register(aggregatorRoutes);
    for (const headers of [{}, { authorization: "Bearer pcc_test_stranger_unknown" }]) {
      for (const [requested, artifacts] of [
        ["DCC2", { upstreamSignature: "TEST_sig", upstreamKeyId: "TEST_kid" }],
        ["DCC3", { upstreamSignature: "TEST_sig", sigstoreBundleRef: "TEST_bundle" }],
        ["DCC4", { teeQuote: "TEST_quote" }],
        ["DCC5", { zkProof: "TEST_proof" }],
      ] as const) {
        const res = await app.inject({ method: "POST", url: "/api/aggregator/invoke/TEST_tool", headers, payload: { requestedDccClass: requested, ...artifacts } });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().effectiveDccClass).toBe("DCC1");
        const receipt = await app.inject({ method: "GET", url: `/api/aggregator/receipts/${encodeURIComponent(res.json().receiptCID)}` });
        const body = receipt.json().receipt;
        for (const field of ["upstreamSignature", "upstreamKeyId", "sigstoreBundleRef", "teeQuote", "zkProof"]) {
          expect(body[field] ?? null, field).toBeNull();
        }
      }
    }
    await app.close();
  });
});
