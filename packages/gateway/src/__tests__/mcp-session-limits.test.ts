/**
 * Sessions for tools at /mcp: a full surface, or a network at its ceiling, ends
 * the least recently used session of the network that holds the most (or the
 * newcomer's own) instead of refusing the newcomer.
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

type Session = { id: string; version: string; ip: string };

async function open(ip: string): Promise<Session> {
  return { ...(await openSession(ip)), ip };
}

/** The sessions that still answer; an ended one answers 404 as the protocol says. */
async function live(all: Session[]): Promise<Session[]> {
  const out: Session[] = [];
  for (const s of all) {
    const res = await listTools(s.ip, s);
    if (res.statusCode === 200) out.push(s);
    else expect(res.statusCode, res.body).toBe(404);
  }
  return out;
}

describe("MCP session places", () => {
  it("five networks hold all 100 places and a sixth gets in, at the cost of one of the five; the first client keeps its session", async () => {
    const all: Session[] = [];
    for (let n = 0; n < 5; n++) for (let i = 0; i < 20; i++) all.push(await open(`198.51.100.${n}`));
    // The first network's first session is used again, so it isn't the least recently used of its network.
    expect((await listTools(all[0].ip, all[0])).statusCode).toBe(200);
    const newcomer = await open("203.0.113.1");
    const still = await live(all);
    expect(still).toHaveLength(99);
    expect(still).toContainEqual(all[0]);
    const gone = all.filter((s) => !still.includes(s));
    expect(gone).toHaveLength(1);
    expect(gone[0].ip).not.toBe("203.0.113.1");
    expect((await listTools(newcomer.ip, newcomer)).statusCode).toBe(200);
  });

  it("a hundred networks with one session each, and a newcomer: the least recently used session ends", async () => {
    const all: Session[] = [];
    for (let i = 0; i < 100; i++) all.push(await open(`198.51.100.${i}`));
    expect((await listTools(all[0].ip, all[0])).statusCode).toBe(200);
    const newcomer = await open("203.0.113.9");
    const still = await live(all);
    expect(still).toHaveLength(99);
    expect(still).toContainEqual(all[0]);
    expect(still).not.toContainEqual(all[1]);
    expect((await listTools(newcomer.ip, newcomer)).statusCode).toBe(200);
  });

  it("when the newcomer's own network holds as many as any other, its own least recently used session ends", async () => {
    const all: Session[] = [];
    for (let n = 0; n < 5; n++) for (let i = 0; i < 20; i++) all.push(await open(`198.51.100.${n}`));
    const newcomer = await open("198.51.100.4");
    const still = await live(all);
    expect(still).toHaveLength(99);
    expect(still).not.toContainEqual(all[80]);
    expect((await listTools(newcomer.ip, newcomer)).statusCode).toBe(200);
  });

  it("a network at its 20 gets a new session; its own least recently used one ends, and nobody else's", async () => {
    const mine: Session[] = [];
    for (let i = 0; i < 20; i++) mine.push(await open("192.0.2.9"));
    const other = await open("192.0.2.10");
    const next = await open("192.0.2.9");
    const still = await live(mine);
    expect(still).toHaveLength(19);
    expect(still).not.toContainEqual(mine[0]);
    expect((await listTools(other.ip, other)).statusCode).toBe(200);
    expect((await listTools(next.ip, next)).statusCode).toBe(200);
  });

  it("a session whose open event stream is all that runs counts as busy, and another of its network ends first", async () => {
    __setStreamLifetimeForTest(3_000);
    const mine: Session[] = [];
    for (let i = 0; i < 20; i++) mine.push(await open("192.0.2.11"));
    const s = mine[0];
    const stream = app.inject({ method: "GET", url: "/mcp", remoteAddress: s.ip, headers: { accept: "text/event-stream", "mcp-session-id": s.id, "mcp-protocol-version": s.version } });
    await new Promise((r) => setTimeout(r, 100));
    // Every other session is used after the stream opened, so the stream's session is the least recently used.
    for (const other of mine.slice(1)) expect((await listTools(other.ip, other)).statusCode).toBe(200);
    await open("192.0.2.11");
    const still = await live(mine);
    expect(still).toContainEqual(s);
    expect(still).not.toContainEqual(mine[1]);
    expect((await stream).statusCode).toBe(200);
  }, 10_000);

  it("counts the addresses of one IPv6 /64 as one network", async () => {
    const mine: Session[] = [];
    for (let i = 1; i <= 20; i++) mine.push(await open(`2001:db8:0:1::${i.toString(16)}`));
    await open("2001:db8:0:1::ff");
    expect(await live(mine)).toHaveLength(19);
    const elsewhere: Session[] = [await open("2001:db8:0:2::1")];
    expect(await live([...mine, ...elsewhere])).toHaveLength(20);
  });

  it("two initializations at the same moment on a full surface both get in, and no count passes its limit", async () => {
    const all: Session[] = [];
    for (let n = 0; n < 5; n++) for (let i = 0; i < 20; i++) all.push(await open(`198.51.100.${n}`));
    const [a, b] = await Promise.all([initialize("203.0.113.1"), initialize("203.0.113.2")]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(await live(all)).toHaveLength(98);
    const [c, d] = await Promise.all([initialize("198.51.100.0"), initialize("198.51.100.0")]);
    expect([c.statusCode, d.statusCode]).toEqual([200, 200]);
    const still = await live(all);
    // 96 of the first and the 4 new ones: the surface holds 100, not more.
    expect(still).toHaveLength(96);
    expect(still.filter((s) => s.ip === "198.51.100.0").length).toBeLessThanOrEqual(18);
  });

  it("an address that ends a session gets its place back without ending another", async () => {
    const sessions: Session[] = [];
    for (let i = 0; i < 20; i++) sessions.push(await open("192.0.2.20"));
    const end = await app.inject({ method: "DELETE", url: "/mcp", remoteAddress: "192.0.2.20", headers: { ...HEADERS, "mcp-session-id": sessions[0].id, "mcp-protocol-version": sessions[0].version } });
    expect(end.statusCode).toBe(200);
    expect((await initialize("192.0.2.20")).statusCode).toBe(200);
    expect(await live(sessions.slice(1))).toHaveLength(19);
  });

  it("the next call of an ended session answers 404, and the client starts a new one", async () => {
    const mine: Session[] = [];
    for (let i = 0; i < 20; i++) mine.push(await open("192.0.2.40"));
    await open("192.0.2.40");
    const ended = await listTools(mine[0].ip, mine[0]);
    expect(ended.statusCode).toBe(404);
    expect(ended.json().error.message).toMatch(/Invalid MCP session ID/);
    const fresh = await open("192.0.2.40");
    expect((await listTools(fresh.ip, fresh)).statusCode).toBe(200);
  });

  it("a session's event stream ends after the stream lifetime", async () => {
    __setStreamLifetimeForTest(150);
    const s = await openSession("192.0.2.30");
    const stream = await app.inject({ method: "GET", url: "/mcp", remoteAddress: "192.0.2.30", headers: { accept: "text/event-stream", "mcp-session-id": s.id, "mcp-protocol-version": s.version } });
    expect(stream.statusCode).toBe(200);
    expect(stream.headers["content-type"]).toMatch(/text\/event-stream/);
  }, 5_000);
});
