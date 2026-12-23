/** N82: every registered finite GET and the hosted POST reads honor the job read gate. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { randomUUID } from "node:crypto";
import { schema } from "@pcc/store";
import { getStore } from "../db.js";
import { SEED_OPERATORS } from "./helpers/job-read-party.js";

const ROUTES = vi.hoisted(() => [] as Array<{ method: string | string[]; url: string }>);
vi.mock("fastify", async (original) => {
  const real = await original() as { default: (...args: unknown[]) => FastifyInstance };
  const make = (...args: unknown[]) => {
    const app = real.default({ ...(args[0] as object), logger: false });
    app.addHook("onRoute", route => { ROUTES.push({ method: route.method, url: route.url }); });
    return app;
  };
  Object.assign(make, real.default);
  return { ...real, default: make };
});

const A = "job-n82-sweep", SESSION = "sess-n82-sweep", BUNDLE_ID = "bundle-n82-sweep";
const HASH = `sha256:${"d".repeat(64)}`, ESCROW = `0x${"ed".repeat(20)}`;
const WA = `0x${"aa".repeat(20)}`, WB = `0x${"bb".repeat(20)}`;
const BUNDLE = randomUUID(), READING = randomUUID(), ADMIN = randomUUID();
const NEEDLES = [BUNDLE, READING];
const VALUES = [A, SESSION, BUNDLE_ID, HASH, ESCROW, "kernel-nyc", WA];
const OPEN_REPLIES = new Set([
  "/ws/dht",
  "/api/commentary/stream", "/api/relay/:kernelId/camera/stream", "/api/dht/events/stream",
  "/sse/demo/order/:id", "/sse/demo/operator/:slug", "/sse/demo/driver/:slug", "/sse/demo/firehose",
  "/api/telemetry/logs/stream", "/api/traces/stream", "/api/visualizer/events", "/sse/notifications",
  "/sse/stream/job/:jobId", "/sse/stream/kernel/:kernelId", "/sse/stream/device/:deviceId", "/sse/stream/batch/:batchId",
]);
// The content-addressed read is public by design for the oracle's re-hash; N333 tracks encrypted evidence.
const ALLOWLIST = [{ route: "/api/evidence/:jobId", value: HASH }];
const savedEnv = { ...process.env };
let app: FastifyInstance;
let sequence = 0;
const ip = () => `10.${82 + Math.floor(++sequence / 60_000)}.${Math.floor(sequence / 250) % 240}.${sequence % 250 + 1}`;
type Caller = { name: string; headers: Record<string, string>; admin?: boolean };
const callers: Caller[] = [];
const skipped: string[] = [], timeouts: string[] = [], called = new Set<string>();
let calls = 0, proxyCalls = 0, started = 0;
let jobTools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> = [];

async function provision(email: string) {
  const res = await app.inject({ method: "POST", url: "/api/auth/provision", headers: { "x-forwarded-for": ip() }, payload: { email, name: email } });
  expect(res.statusCode, res.body).toBe(201);
  return { authorization: `Bearer ${res.json().api_key}` };
}
function siwe(wallet: string) {
  const token = randomUUID(), now = new Date();
  getStore().repos.sessions.insert({ id: randomUUID(), walletAddress: wallet, token, createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), lastActiveAt: now.toISOString() });
  return { authorization: `Bearer ${token}` };
}
const MCP_HEADERS = { accept: "application/json, text/event-stream", "content-type": "application/json" };
async function mcpSession(headers: Record<string, string>) {
  const init = await call("setup", "/mcp", "POST", "/mcp", { ...MCP_HEADERS, ...headers }, {
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "n82-sweep", version: "1" } },
  });
  expect(init.status).toBe(200);
  const sessionId = String(init.headers["mcp-session-id"]);
  expect(sessionId).not.toBe("undefined");
  const protocolVersion = JSON.parse(init.body).result.protocolVersion as string;
  const sessionHeaders = { ...MCP_HEADERS, ...headers, "mcp-session-id": sessionId, "mcp-protocol-version": protocolVersion };
  await call("setup", "/mcp", "POST", "/mcp", sessionHeaders, { jsonrpc: "2.0", method: "notifications/initialized" });
  return sessionHeaders;
}

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:"; process.env.PCC_SEED_DATA = "true";
  process.env.PCC_ADMIN_KEY = ADMIN; process.env.MOCK_SETTLEMENT = "true";
  process.env.PCC_API_BASE_URL = "http://127.0.0.1:3200";
  delete process.env.PCC_A2A_AUTH_DISABLED; delete process.env.TENANT_ENFORCE;
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
  const store = getStore(), now = new Date().toISOString();
  store.repos.jobs.insert({ id: A, stepId: "step-n82-sweep", cwmId: "cwm-n82-sweep", kernelId: "kernel-nyc", capabilityId: "cap-nyc-fdm",
    status: "executing", assignedDevices: [], tenantId: "tenant-n82-t1" });
  store.db.insert(schema.negotiationSessions).values({ id: SESSION, jobId: A, userAgentId: WA, escrowAddress: ESCROW,
    status: "committed", kernelId: "kernel-nyc", capabilityType: "fdm", operatorConstraints: {}, createdAt: now, expiresAt: now }).run();
  store.repos.evidence.insert({ id: BUNDLE_ID, jobId: A, stepId: "step-n82-sweep", kernelId: "kernel-nyc", assuranceTier: 1,
    bundleHash: HASH, createdAt: now, kernelSignature: { signer: WA, algorithm: "ed25519", value: "signature" },
    sessionKeyAuthorization: { n82: BUNDLE } as never, tenantId: "tenant-n82-t1" });
  store.repos.evidence.insertEvent({ id: "event-n82-sweep", bundleId: BUNDLE_ID, type: "sensor_reading", timestamp: now,
    source: { deviceId: "device-n82", deviceType: "sensor", kernelId: "kernel-nyc" }, payload: { reading: READING }, hash: "hash-n82-event" });
  callers.push({ name: "none", headers: {} }, { name: "key", headers: await provision("n82-sweep-key@example.invalid") },
    { name: "WB", headers: siwe(WB) }, { name: "WO2", headers: siwe(SEED_OPERATORS["kernel-sf"]) },
    { name: "admin", headers: { ...await provision("n82-sweep-admin@example.invalid"), "x-admin-key": ADMIN }, admin: true });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "http://127.0.0.1:3200") throw new Error(`Unexpected upstream ${url.origin}`);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    headers["x-forwarded-for"] = ip();
    proxyCalls++;
    const response = await app.inject({ method: (init?.method ?? "GET") as InjectOptions["method"], url: url.pathname + url.search, headers,
      ...(init?.body ? { payload: String(init.body) } : {}) });
    return new Response(response.body, { status: response.statusCode, headers: { "content-type": String(response.headers["content-type"] ?? "application/json") } });
  });
  const headers = await mcpSession({});
  const listed = await call("setup", "/mcp tools/list", "POST", "/mcp", headers, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  expect(listed.status).toBe(200);
  jobTools = JSON.parse(listed.body).result.tools.filter((tool: { inputSchema?: { properties?: object } }) => tool.inputSchema?.properties && "jobId" in tool.inputSchema.properties);
  expect(jobTools.length).toBeGreaterThan(0);
  started = performance.now(); calls = 0;
}, 120_000);

afterAll(async () => {
  console.log("N82 SWEEP TOTAL", JSON.stringify({ registeredGetRoutes: getRoutes().length, routesCalled: called.size, calls, proxyCalls,
    runtimeMs: Math.round(performance.now() - started), timeouts, skips: skipped.length, jobTools: jobTools.map(t => t.name) }));
  for (const route of [...called].sort()) console.log("N82 CALLED", route);
  for (const skip of skipped) console.log("N82 SKIP", skip);
  vi.restoreAllMocks();
  await app?.close(); process.env = savedEnv;
});

function getRoutes() { return [...new Set(ROUTES.filter(r => (Array.isArray(r.method) ? r.method : [r.method]).includes("GET")).map(r => r.url))].sort(); }
function variants(route: string) {
  const fill = (fallback: string) => route.replace(/:(\w+)(\([^)]*\))?|\*/g, (_match, name: string | undefined) => {
    const value = /^(jobId)$/i.test(name ?? "") ? A
      : /sessionId/i.test(name ?? "") ? SESSION : /bundleId/i.test(name ?? "") ? BUNDLE_ID
      : /kernelId/i.test(name ?? "") ? "kernel-nyc" : /escrow(Id|Address)/i.test(name ?? "") ? ESCROW
      : /hash/i.test(name ?? "") ? HASH : /wallet|address/i.test(name ?? "") ? WA : fallback;
    return encodeURIComponent(value);
  });
  const out = new Set(VALUES.map(fill));
  if (route === "/api/evidence/:jobId") out.add(`/api/evidence/${encodeURIComponent(HASH)}`);
  return [...out];
}
function skipReason(route: string, caller: Caller) {
  if (OPEN_REPLIES.has(route)) return "open reply";
  // settlement-read.ts:271-273 refuses malformed ids, :281-282 refuses an absent reader;
  // the reader is unbound here (:170-172), before any store row is read.
  if (route.startsWith("/api/settlement/units/:unitId/")) return "settlement-read.ts:271-273,281-282; no reader";
  // The admin helpers send their refusal before store reads (the N68 double-send rule).
  if (route.startsWith("/api/admin/") && !caller.admin) return "admin helper refusal before store read";
  // feedback.ts:517 refuses before its store read; :175-181 requires a separate admin
  // token. X-Admin-Key alone takes that same double-send refusal, including for this admin.
  if (route === "/api/admin/feedback" && caller.admin) return "feedback.ts:175-181,517; separate token refusal before store read";
  return null;
}
async function call(caller: string, route: string, method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: object) {
  calls++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      app.inject({ method, url, headers: { ...headers, "x-forwarded-for": ip() }, ...(payload ? { payload } : {}) })
        .then(res => ({ status: res.statusCode, body: res.body, headers: res.headers })),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => {
        const timeout = `${caller} ${method} ${route} -> ${url}`;
        timeouts.push(timeout); console.log("N82 TIMEOUT", timeout); reject(new Error(`Timeout ${timeout}`));
      }, 4000); }),
    ]);
  } catch (error) {
    throw new Error(`${caller} ${method} ${route} -> ${url}: ${String(error)}`);
  } finally { if (timer) clearTimeout(timer); }
}

describe("N82 finite read sweep", () => {
  it("T-SWEEP open reply exclusions are exactly the registered paths", () => {
    expect(OPEN_REPLIES.size).toBe(16);
    for (const path of OPEN_REPLIES) expect(getRoutes(), path).toContain(path);
    for (const path of ["/mcp", "/mcp/apps", "/mcp/docs"]) expect(getRoutes()).toContain(path);
  });
  it("T-SWEEP allowlist contains only the public content-addressed evidence read", () => {
    expect(ALLOWLIST).toEqual([{ route: "/api/evidence/:jobId", value: HASH }]);
  });
  for (const name of ["none", "key", "WB", "WO2", "admin"]) it(`T-SWEEP ${name} cannot read stored job readings`, async () => {
    const caller = callers.find(c => c.name === name)!;
    if (caller.admin) process.env.TENANT_ENFORCE = "true"; else delete process.env.TENANT_ENFORCE;
    const hits: string[] = [];
    const start = performance.now(), before = calls;
    const inspect = (route: string, url: string, body: string) => {
      const hit = NEEDLES.filter(n => body.includes(n));
      const allowed = ALLOWLIST.some(entry => entry.route === route && url === `/api/evidence/${encodeURIComponent(entry.value)}`);
      if (hit.length && !allowed) { const message = `${name} ${route} -> ${url}: ${hit.map(n => n === BUNDLE ? "BUNDLE" : "READING").join(",")}`;
        hits.push(message); console.log("N82 HIT", message); }
    };
    for (const route of getRoutes()) {
      const reason = skipReason(route, caller);
      if (reason) { skipped.push(`${name} GET ${route} (${reason})`); continue; }
      called.add(`GET ${route}`);
      for (const url of variants(route)) {
        const response = await call(name, route, "GET", url, caller.headers);
        inspect(route, url, response.body);
      }
    }
    for (const [skill, params] of [["pcc-verify", { jobId: A }], ["pcc-settle", { escrowId: ESCROW, milestoneIndex: 0 }]] as const) {
      const route = `POST /a2a/tasks/send ${skill}`; called.add(route);
      const response = await call(name, route, "POST", "/a2a/tasks/send", caller.headers,
        { jsonrpc: "2.0", id: 3, method: "tasks/send", params: { skill, params } });
      inspect(route, "/a2a/tasks/send", response.body);
    }
    const headers = await mcpSession(caller.headers);
    for (const tool of jobTools) {
      const route = `POST /mcp tools/call ${tool.name}`; called.add(route);
      const response = await call(name, route, "POST", "/mcp", headers, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: tool.name, arguments: { jobId: A } } });
      inspect(route, "/mcp", response.body);
    }
    console.log("N82 SWEEP CALLER", JSON.stringify({ name, calls: calls - before, runtimeMs: Math.round(performance.now() - start), hits, timeouts: timeouts.filter(t => t.startsWith(name + " ")) }));
    expect(hits).toEqual([]); expect(timeouts).toEqual([]);
  }, 600_000);
});
