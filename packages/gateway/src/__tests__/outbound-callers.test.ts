/**
 * The kernel-marketplace smoke test and the aggregator's tool invoke fetch addresses that somebody
 * else named. Both are checked when stored and sent through the outbound guard, follow no redirect
 * and return no error text of the address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { DigitalCaptureClass, TrustTier, type DigitalKernelManifest, type IndexedTool } from "@pcc/spec";
import { kernelMarketplaceRoutes, _clearKernelRegistry, _setSmokeTestFetch } from "../routes/kernel-marketplace.js";
import { aggregatorRoutes, getAggregatorRegistry, _resetAggregatorRegistryForTests } from "../routes/aggregator/index.js";
import { _setOutboundDepsForTests, createPinnedLookup, nodeTransport } from "../services/outbound-url-guard.js";
import { closeStore, initStore } from "../db.js";

const SHA = `sha256:${"a".repeat(64)}` as const;
let stub: http.Server;
let stubHits = 0;
let stubOrigin = "";
let transportCalls = 0;
let app: FastifyInstance;

/** A resolver answer for a public host name; the transport stand-ins never dial it. */
const STAND_IN_PUBLIC_ADDRESS = "93.184.216.34";
const STAND_IN_TRANSPORT = async () => {
  transportCalls++;
  return { status: 200, headers: {}, bytesRead: 0, truncated: false };
};

function manifest(kernelId: string, endpointURL: string): DigitalKernelManifest {
  return {
    manifestVersion: "1.0.0",
    kernelId,
    name: "TEST kernel",
    description: "TEST kernel for outbound checks.",
    builder: { agentId: "eip155:31337:0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", contactURI: "mailto:TEST_builder@example.invalid" },
    capabilityType: "TEST_capability",
    workflowSteps: [{ stepId: "s", stepType: "transform", description: "TEST step", dependsOn: [] }],
    pricing: { currency: "USDC", baseUSD: 0.01 },
    maxAssuranceTier: 1,
    endpointURL,
    sessionKeyPolicy: { maxTTLSeconds: 600, allowedActions: ["evidence_submit"] },
    status: "pending",
  } as DigitalKernelManifest;
}

function tool(id: string, upstreamUrl: string): IndexedTool {
  return {
    id, cid: SHA, version: "1.0.0",
    source: { type: "mcp-directory", url: "https://TEST_directory.example", fetchedAt: "2026-05-23T00:00:00.000Z" },
    ingestedAt: "2026-05-23T00:00:00.000Z", ingestionMethod: "mcp-list", upstreamUrl,
    skills: ["data.echo"], domains: ["test"], features: [], inputSchema: { type: "object" },
    description: "TEST tool", actionClass: "read", assuranceCeiling: DigitalCaptureClass.DCC1,
    trustTier: TrustTier.AUTO_INDEXED, knownVulns: [], lastFetchedAt: "2026-05-23T00:00:00.000Z",
    invocationCount: 0, driftAlerts: [], schemaHashHistory: [SHA], hostingPeers: [],
  };
}

beforeEach(async () => {
  stubHits = 0;
  transportCalls = 0;
  stub = http.createServer((_req, res) => {
    stubHits++;
    res.writeHead(200, { "content-type": "application/json" }).end('{"TEST_internal":"answer"}');
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stubOrigin = `127.0.0.1:${(stub.address() as AddressInfo).port}`;
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  initStore({ seed: false });
  _clearKernelRegistry();
  _setSmokeTestFetch(null);
  _resetAggregatorRegistryForTests();
  app = Fastify({ logger: false });
  await app.register(kernelMarketplaceRoutes);
  await app.register(aggregatorRoutes);
  await app.ready();
});

afterEach(async () => {
  _setOutboundDepsForTests(null);
  _setSmokeTestFetch(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await app.close();
  closeStore();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

describe("kernel-marketplace smoke test", () => {
  it("refuses to store a loopback endpoint", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/kernels/register",
      payload: { manifest: manifest("TEST_k_loopback", `https://${stubOrigin}/run`) },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain("endpointURL is not an allowed destination");
  });

  it("refuses at send time a name that resolves to a private address", async () => {
    _setOutboundDepsForTests({ resolve: async () => [{ address: "127.0.0.1", family: 4 }], transport: STAND_IN_TRANSPORT });
    const registered = await app.inject({
      method: "POST", url: "/api/kernels/register",
      payload: { manifest: manifest("TEST_k_private", "https://TEST_kernel.example/run") },
    });
    expect(registered.statusCode).toBe(201);
    vi.stubEnv("PCC_ADMIN_KEY", "TEST_marketplace_admin_key");
    const res = await app.inject({ method: "POST", url: "/api/kernels/TEST_k_private/verify", headers: { "x-admin-key": "TEST_marketplace_admin_key" } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: "smoke_test_failed", detail: "smoke_test_destination_not_allowed" });
    expect(transportCalls).toBe(0);
  });

  it("does not return an error text of the endpoint", async () => {
    _setOutboundDepsForTests({
      resolve: async () => { throw new Error("TEST_internal_detail ECONNREFUSED"); },
      transport: STAND_IN_TRANSPORT,
    });
    await app.inject({
      method: "POST", url: "/api/kernels/register",
      payload: { manifest: manifest("TEST_k_error", "https://TEST_kernel.example/run") },
    });
    vi.stubEnv("PCC_ADMIN_KEY", "TEST_marketplace_admin_key");
    const res = await app.inject({ method: "POST", url: "/api/kernels/TEST_k_error/verify", headers: { "x-admin-key": "TEST_marketplace_admin_key" } });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain("TEST_internal_detail");
    expect(res.json().detail).toBe("smoke_test_error");
  });
});

describe("aggregator tool store and invoke", () => {
  it("refuses to store a tool whose address is loopback", () => {
    expect(() => getAggregatorRegistry().upsert(tool("TEST_tool_loopback", `http://${stubOrigin}/echo`))).toThrow(
      "tool TEST_tool_loopback: upstreamUrl is not an allowed destination (blocked_address)",
    );
    expect(getAggregatorRegistry().get("TEST_tool_loopback")).toBeUndefined();
  });

  it("refuses at send time a name that resolves to a private address", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    _setOutboundDepsForTests({ resolve: async () => [{ address: "169.254.169.254", family: 4 }], transport: STAND_IN_TRANSPORT });
    getAggregatorRegistry().upsert(tool("TEST_tool_private", "https://TEST_tool.example/latest/meta-data/"));
    const res = await app.inject({ method: "POST", url: "/api/aggregator/invoke/TEST_tool_private", payload: { args: {} } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "upstream_not_allowed", message: "tool TEST_tool_private: blocked_destination" });
    expect(transportCalls).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("follows no redirect and returns neither its target nor a body", async () => {
    _setOutboundDepsForTests({
      resolve: async () => [{ address: STAND_IN_PUBLIC_ADDRESS, family: 4 }],
      transport: async () => {
        transportCalls++;
        return { status: 302, headers: { location: "http://TEST_internal.invalid/" }, bytesRead: 0, truncated: false };
      },
    });
    getAggregatorRegistry().upsert(tool("TEST_tool_redirect", "https://TEST_tool.example/echo"));
    const res = await app.inject({ method: "POST", url: "/api/aggregator/invoke/TEST_tool_redirect", payload: { args: {} } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "upstream_unreachable", message: "tool TEST_tool_redirect did not answer" });
    expect(res.body).not.toContain("TEST_internal");
    expect(transportCalls).toBe(1);
  });

  it("returns no error text of the upstream", async () => {
    _setOutboundDepsForTests({
      resolve: async () => { throw new Error("TEST_internal_detail ECONNREFUSED"); },
      transport: STAND_IN_TRANSPORT,
    });
    getAggregatorRegistry().upsert(tool("TEST_tool_down", "https://TEST_tool.example/echo"));
    const res = await app.inject({ method: "POST", url: "/api/aggregator/invoke/TEST_tool_down", payload: { args: {} } });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain("TEST_internal_detail");
    expect(res.json()).toEqual({ error: "upstream_unreachable", message: "tool TEST_tool_down did not answer" });
  });

  it("returns the answer of the guarded exchange and withholds one cut short by the byte cap", async () => {
    const asked: boolean[] = [];
    let truncated = false;
    _setOutboundDepsForTests({
      resolve: async () => [{ address: STAND_IN_PUBLIC_ADDRESS, family: 4 }],
      transport: async (req) => {
        asked.push(req.keepBody === true);
        return { status: 200, headers: {}, bytesRead: 17, truncated, body: Buffer.from('{"TEST_answer":1}') };
      },
    });
    getAggregatorRegistry().upsert(tool("TEST_tool_ok", "https://TEST_tool.example/echo"));
    const ok = await app.inject({ method: "POST", url: "/api/aggregator/invoke/TEST_tool_ok", payload: { args: {} } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().result).toEqual({ TEST_answer: 1 });
    expect(asked).toEqual([true]);
    truncated = true;
    const cut = await app.inject({ method: "POST", url: "/api/aggregator/invoke/TEST_tool_ok", payload: { args: {} } });
    expect(cut.statusCode).toBe(200);
    expect(cut.json().result).toBeNull();
    expect(cut.json().resultWithheld).toBe("answer_too_large");
    expect(cut.body).not.toContain("TEST_answer");
  });
});

describe("the guard's transport keeps the bytes only when asked", () => {
  async function exchange(keepBody: boolean, maxResponseBytes: number) {
    return nodeTransport({
      url: new URL(`http://${stubOrigin}/order`), addresses: null, lookup: createPinnedLookup(null),
      method: "GET", headers: {}, timeoutMs: 5000, maxResponseBytes, keepBody,
      signal: new AbortController().signal,
    });
  }

  it("returns no bytes by default", async () => {
    const res = await exchange(false, 1024);
    expect(res.status).toBe(200);
    expect(res.body).toBeUndefined();
  });

  it("returns at most the byte cap when asked", async () => {
    expect((await exchange(true, 1024)).body?.toString("utf8")).toBe('{"TEST_internal":"answer"}');
    expect((await exchange(true, 4)).body?.length).toBeLessThanOrEqual(4);
  });
});
