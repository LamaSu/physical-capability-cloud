/**
 * Each installation names itself: started with a made-up public address, no answer the server makes itself
 * names production's address. The walk takes every GET route the gateway registers whose path has no
 * parameter (the agent card, everything under /.well-known/, the capabilities, the generated packages, the
 * onboarding texts and the links in answers), as nobody and as the administrator. Streams are left out.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { ROUTE_TABLE } from "./route-table/route-table.js";
import { getStore } from "../db.js";
import { schema } from "@pcc/store";
import { provisionApiKey } from "../auth/api-key-auth.js";

const TEST_PUBLIC_URL = "http://127.0.0.2:4599";
const TEST_ADMIN = "TEST_walk_admin_key_long_enough";
const TEST_OPERATOR = "0xtest-walk-operator";
const TEST_KERNEL = "kernel-test-walk";
const TEST_CAPABILITY = "cap-test-walk";
const PRODUCTION_HOST = "capability.network";
/** Names that are not addresses of a server: the TD vocabulary and the stable identifiers of the AEO document. */
const NOT_ADDRESSES = [/https:\/\/capability\.network\/ns\/td#/g, /urn:ai:capability\.network[^"\s]*/g];

/**
 * Answers left out of the walk, each with its reason: the guides under /docs are fixed files and may name
 * production; the MCP app view pins its data plane on purpose (mcp/mcp-app-view.ts) and is not changed here.
 */
const LEFT_OUT = new Set(["/docs/whitepaper", "/mcp-apps/ui/dashboard"]);

let app: FastifyInstance;
let routes: Array<{ method: string | string[]; url: string }>;
let adminKey: string;

function namesProduction(body: string): string[] {
  let text = body;
  for (const re of NOT_ADDRESSES) text = text.replace(re, "");
  const found = new Set<string>();
  let at = text.indexOf(PRODUCTION_HOST);
  while (at !== -1) {
    found.add(text.slice(Math.max(0, at - 40), at + PRODUCTION_HOST.length + 20));
    at = text.indexOf(PRODUCTION_HOST, at + 1);
  }
  return [...found];
}

beforeAll(async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("SERVE_DASHBOARD", "false");
  vi.stubEnv("PCC_ADMIN_KEY", TEST_ADMIN);
  vi.stubEnv("PCC_PUBLIC_URL", TEST_PUBLIC_URL);
  const server = await import("../server.js");
  const gateway = await server.createGateway(0);
  app = gateway.app as unknown as FastifyInstance;
  routes = gateway.routes as typeof routes;
  await app.ready();
  const { db } = getStore();
  const now = new Date().toISOString();
  db.insert(schema.shopKernels).values({
    id: TEST_KERNEL, name: "TEST kernel", operatorAddress: TEST_OPERATOR, location: { lat: 0, lng: 0 },
    physicalAddress: "test", maxAssuranceTier: 2, publicKey: "TEST_key", reputation: 0, totalJobsCompleted: 0,
    status: "online", registeredAt: now, lastHeartbeat: now, version: "1.0.0",
  } as any).run();
  db.insert(schema.capabilities).values({
    id: TEST_CAPABILITY, kernelId: TEST_KERNEL, type: "fdm", name: "TEST FDM", description: "TEST capability",
    materials: ["PLA"], assuranceTiers: [0, 1], pricing: { currency: "USDC", baseCost: "10", minimum: "5" },
    location: { lat: 0, lng: 0 }, queueDepth: 0, availability: {}, sla: null,
  } as any).run();
  adminKey = provisionApiKey({ operatorId: TEST_OPERATOR, name: "TEST walk key", scopes: ["admin"] } as any).rawKey;
}, 180_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe("answers of an installation with its own address", () => {
  it("no parameter-free GET answer names production's address", async () => {
    const paths = new Set<string>();
    for (const r of routes) {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      if (!methods.includes("GET") || r.url.includes(":") || r.url.includes("*")) continue;
      if (ROUTE_TABLE[`GET ${r.url}`]?.nobody === 0) continue; // a stream
      if (/stream|\/sse|\/ws|\/events$/.test(r.url)) continue;
      if (LEFT_OUT.has(r.url)) continue;
      paths.add(r.url);
    }
    expect(paths.size).toBeGreaterThan(100);
    for (const must of ["/.well-known/agent-card.json", "/snippet.md", "/agent-context-pack.json"]) expect(paths.has(must), must).toBe(true);
    const offenders: Record<string, string[]> = {};
    // Each request from its own loopback address, so that the per-address rate limit answers none of them.
    let n = 0;
    const from = () => { n++; return `127.1.${Math.floor(n / 250)}.${(n % 250) + 1}`; };
    for (const url of [...paths].sort()) {
      for (const headers of [{}, { "x-admin-key": TEST_ADMIN }]) {
        const res = await app.inject({ method: "GET", url, headers, remoteAddress: from() });
        expect(res.statusCode, url).not.toBe(429);
        const hits = namesProduction(res.body);
        if (hits.length > 0) offenders[url] = hits;
      }
    }
    expect(offenders).toEqual({});
    // The walk reads real answers: the onboarding text and the agent card answer and name this installation.
    for (const url of ["/snippet.md", "/.well-known/agent-card.json", "/.well-known/mcp/server-card.json"]) {
      const res = await app.inject({ method: "GET", url, remoteAddress: from() });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain(TEST_PUBLIC_URL);
    }
  }, 300_000);

  it("a capability's, a kernel's and an operator's answers and the generated packages name this installation only", async () => {
    let n = 0;
    const from = () => { n++; return `127.2.${Math.floor(n / 250)}.${(n % 250) + 1}`; };
    const urls = [
      `/api/capabilities/${TEST_CAPABILITY}`,
      `/api/capabilities/${TEST_CAPABILITY}/td`,
      `/api/capabilities/${TEST_CAPABILITY}/button?format=json`,
      "/api/capabilities/by-type/fdm",
      `/api/kernels/${TEST_KERNEL}/agent-card.json`,
      `/api/kernels/${TEST_KERNEL}/agent-package`,
      `/api/kernels/${TEST_KERNEL}/agent-package/suggest`,
      `/api/kernels/${TEST_KERNEL}/sdk/javascript`,
      `/api/kernels/${TEST_KERNEL}/sdk/curl`,
      `/api/kernels/${TEST_KERNEL}/sdk/python`,
      `/api/operators/${TEST_OPERATOR}/status`,
    ];
    const offenders: Record<string, string[]> = {};
    const named: string[] = [];
    for (const url of urls) {
      const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${adminKey}` }, remoteAddress: from() });
      expect(res.statusCode, url).toBe(200);
      const hits = namesProduction(res.body);
      if (hits.length > 0) offenders[url] = hits;
      if (res.body.includes(TEST_PUBLIC_URL)) named.push(url);
    }
    expect(offenders).toEqual({});
    expect(named.length).toBeGreaterThan(5);
  }, 120_000);

  it("the MCP initialize handshake names this installation's icon, not production's", async () => {
    const res = await app.inject({
      method: "POST", url: "/mcp",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "TEST_walk", version: "1.0.0" } } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().result.serverInfo.icons).toEqual([{ src: `${TEST_PUBLIC_URL}/pcc-icon.svg`, mimeType: "image/svg+xml" }]);
    expect(namesProduction(res.body)).toEqual([]);
  }, 60_000);
});
