/**
 * Sessions for tools at /mcp: a full surface refuses the new session and ends
 * nobody's open one; one address holds a bounded number of sessions.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { httpMcpRoutes } from "../mcp/http-mcp-server.js";
import { __resetStreamSlots, __setStreamLifetimeForTest } from "../sse/stream-slots.js";

const HEADERS = { accept: "application/json, text/event-stream", "content-type": "application/json" };
let app: FastifyInstance;

beforeEach(async () => {
  app = Fastify({ logger: false });
  await app.register(httpMcpRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); __resetStreamSlots(); });

function initialize(ip: string) {
  return app.inject({
    method: "POST", url: "/mcp", remoteAddress: ip, headers: HEADERS,
    payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "TEST_client", version: "1.0.0" } } },
  });
}

async function openSession(ip: string): Promise<{ id: string; version: string }> {
  const res = await initialize(ip);
  expect(res.statusCode).toBe(200);
  const id = String(res.headers["mcp-session-id"]);
  const version = res.json().result.protocolVersion as string;
  const ack = await app.inject({ method: "POST", url: "/mcp", remoteAddress: ip, headers: { ...HEADERS, "mcp-session-id": id, "mcp-protocol-version": version }, payload: { jsonrpc: "2.0", method: "notifications/initialized" } });
  expect(ack.statusCode).toBe(202);
  return { id, version };
}

function listTools(ip: string, s: { id: string; version: string }) {
  return app.inject({ method: "POST", url: "/mcp", remoteAddress: ip, headers: { ...HEADERS, "mcp-session-id": s.id, "mcp-protocol-version": s.version }, payload: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
}

describe("MCP session places", () => {
  it("refuses new sessions when all places are taken, and the first client keeps its session", async () => {
    const first = await openSession("192.0.2.1");
    // 99 more places, from addresses that each stay under the per-address ceiling.
    for (let i = 0; i < 99; i++) expect((await initialize(`198.51.100.${Math.floor(i / 10)}`)).statusCode).toBe(200);
    const refused: number[] = [];
    for (let i = 0; i < 100; i++) refused.push((await initialize(`203.0.113.${i}`)).statusCode);
    expect(new Set(refused)).toEqual(new Set([503]));
    const last = await initialize("203.0.113.250");
    expect(last.json().error.message).toMatch(/All MCP sessions are in use/);
    expect(last.headers["retry-after"]).toBe("60");
    const tools = await listTools("192.0.2.1", first);
    expect(tools.statusCode).toBe(200);
    expect(tools.json().result.tools.length).toBeGreaterThan(0);
  });

  it("holds a limit of sessions per address", async () => {
    for (let i = 0; i < 20; i++) expect((await initialize("192.0.2.9")).statusCode).toBe(200);
    const over = await initialize("192.0.2.9");
    expect(over.statusCode).toBe(429);
    expect(over.json().error.message).toMatch(/already holds 20 MCP sessions/);
    expect((await initialize("192.0.2.10")).statusCode).toBe(200);
  });

  it("counts the addresses of one IPv6 /64 as one address", async () => {
    for (let i = 1; i <= 20; i++) expect((await initialize(`2001:db8:0:1::${i.toString(16)}`)).statusCode).toBe(200);
    const over = await initialize("2001:db8:0:1::ff");
    expect(over.statusCode).toBe(429);
    expect(over.json().error.message).toMatch(/already holds 20 MCP sessions/);
    expect((await initialize("2001:db8:0:2::1")).statusCode).toBe(200);
  });

  it("an address that ends a session gets its place back", async () => {
    const sessions: Array<{ id: string; version: string }> = [];
    for (let i = 0; i < 20; i++) sessions.push(await openSession("192.0.2.20"));
    expect((await initialize("192.0.2.20")).statusCode).toBe(429);
    const end = await app.inject({ method: "DELETE", url: "/mcp", remoteAddress: "192.0.2.20", headers: { ...HEADERS, "mcp-session-id": sessions[0].id, "mcp-protocol-version": sessions[0].version } });
    expect(end.statusCode).toBe(200);
    expect((await initialize("192.0.2.20")).statusCode).toBe(200);
  });

  it("a session's event stream ends after the stream lifetime", async () => {
    __setStreamLifetimeForTest(150);
    const s = await openSession("192.0.2.30");
    const stream = await app.inject({ method: "GET", url: "/mcp", remoteAddress: "192.0.2.30", headers: { accept: "text/event-stream", "mcp-session-id": s.id, "mcp-protocol-version": s.version } });
    expect(stream.statusCode).toBe(200);
    expect(stream.headers["content-type"]).toMatch(/text\/event-stream/);
  }, 5_000);
});
