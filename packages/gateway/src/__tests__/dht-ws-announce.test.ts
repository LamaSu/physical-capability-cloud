import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import { schema } from "@pcc/store";
import { generateSigningKeyPair, a2aRelayRoutes } from "@pcc/a2a";
import { createAnnouncement } from "@pcc/dht";
import { closeStore, getStore, initStore } from "../db.js";
import { hashApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { dhtWebSocketRoutes } from "../routes/dht-ws.js";
import { relayNameOwner, relayPrincipal } from "../auth/ws-principal.js";

vi.setConfig({ testTimeout: 30000, hookTimeout: 60000 });

const OWNER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const STRANGER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const TEST_OWNER_KEY = "pcc_test_dht_owner_key";
const TEST_STRANGER_KEY = "pcc_test_dht_stranger_key";
const KERNEL = "TEST_kernel_dht";
const OTHER_KERNEL = "TEST_kernel_dht_unsigned";
const pair = generateSigningKeyPair();
const otherPair = generateSigningKeyPair();

let app: FastifyInstance;
let wsBase: string;

function insertKey(id: string, token: string, operatorId: string) {
  getStore().repos.apiKeys.insert({ id, keyHash: hashApiKey(token), keyPrefix: token.slice(0, 12), operatorId,
    name: null, description: null, scopes: "[]", rateLimit: "1000/hour", usageCount: "0",
    createdAt: new Date().toISOString(), expiresAt: null, metadata: null, publicKey: null } as any);
}

function insertKernel(id: string, operatorAddress: string, ed25519Public: string | null) {
  getStore().db.insert(schema.shopKernels).values({
    id, name: id, operatorAddress, location: { lat: 0, lng: 0 }, physicalAddress: "TEST_address",
    maxAssuranceTier: 1, publicKey: "TEST_legacy", reputation: 0, totalJobsCompleted: 0, status: "online",
    registeredAt: new Date().toISOString(), lastHeartbeat: new Date().toISOString(), version: "1",
    signingKeyAlgorithm: ed25519Public ? "ed25519" : null,
    signingKeyPublicKey: ed25519Public ? `0x${ed25519Public}` : null,
  } as any).run();
}

const announcement = (kernelId: string, secretKey: string, over: Record<string, unknown> = {}) => ({
  ...createAnnouncement({
    kernelDid: `did:pcc:${kernelId}`, kernelId, secretKey, ttlSeconds: 300,
    capabilities: [{ type: "fdm_print", materials: ["PLA"] }],
    endpoints: [{ transport: "websocket-direct", url: "ws://127.0.0.1:1/TEST", priority: 1 }],
  }),
  ...over,
});

// Node's own WebSocket client (the gateway has no client library of its own).
function openSocket(url: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const ws = new WebSocket(url);
  // A socket still open after 20 s answers -1, so an assertion on its close code fails instead of hanging.
  const closed = new Promise<number>((r) => {
    ws.addEventListener("close", (e) => r(e.code));
    setTimeout(() => r(-1), 20_000).unref();
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve({ ws, closed }));
    ws.addEventListener("error", () => closed.then(() => resolve({ ws, closed })), { once: true });
    void reject;
  });
}

function peer(key?: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  return openSocket(`${wsBase}/ws/dht${key ? `?apiKey=${key}` : ""}`);
}

const sendAnnounce = (ws: WebSocket, a: unknown, ttl = 1) =>
  ws.send(JSON.stringify({ protocol: "/pcc/cap-gossip/1.0.0", payload: { type: "announce", announcement: a, ttl } }));

async function query(path = "/api/dht/query") {
  const r = await app.inject({ method: "GET", url: path });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { results: Array<{ kernelId: string; endpoints: Array<{ url: string }> }>; count: number };
}

const settle = () => new Promise((r) => setTimeout(r, 250));

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", "");
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  insertKey("TEST_owner_key", TEST_OWNER_KEY, OWNER);
  insertKey("TEST_stranger_key", TEST_STRANGER_KEY, STRANGER);
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "TEST_dht_cookie_secret" });
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(a2aRelayRoutes, { resolvePrincipal: relayPrincipal, nameOwner: relayNameOwner });
  await app.register(dhtWebSocketRoutes);
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  wsBase = base.replace("http", "ws");
});

afterAll(async () => {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
});

describe("/ws/dht announcements and /api/dht reads", () => {
  it("a server without announcements answers with an empty list", async () => {
    expect(await query()).toEqual({ results: [], count: 0 });
    expect(await query("/api/dht/query?type=fdm_print")).toEqual({ results: [], count: 0 });
  });

  it("walks the routes as nobody, a stranger and the operator", async () => {
    insertKernel(KERNEL, OWNER, pair.publicKey);
    insertKernel(OTHER_KERNEL, OWNER, null);

    // Nobody, and a key that only looks like one: the socket is closed 4001.
    expect(await (await peer()).closed).toBe(4001);
    expect(await (await peer("pcc_fake")).closed).toBe(4001);
    // The event stream refuses nobody.
    const stream = await app.inject({ method: "GET", url: "/api/dht/events/stream" });
    expect(stream.statusCode).toBe(401);

    // A stranger with a real key: a correctly signed announcement of somebody else's kernel is not stored.
    const stranger = await peer(TEST_STRANGER_KEY);
    sendAnnounce(stranger.ws, announcement(KERNEL, pair.secretKey));
    // The stranger's own unsigned or wrongly signed copy is not stored either.
    sendAnnounce(stranger.ws, announcement(KERNEL, otherPair.secretKey, { timestamp: "2026-01-01T00:00:00.000Z" }));
    await settle();
    expect((await query()).count).toBe(0);

    // The operator: unsigned, signed by another key, a kernel without a registered key, a DID of
    // another kernel and a wrong form are all refused; a malformed entry never breaks a search.
    const owner = await peer(TEST_OWNER_KEY);
    sendAnnounce(owner.ws, { ...announcement(KERNEL, pair.secretKey), signature: "" });
    sendAnnounce(owner.ws, announcement(KERNEL, otherPair.secretKey));
    sendAnnounce(owner.ws, announcement(OTHER_KERNEL, otherPair.secretKey));
    sendAnnounce(owner.ws, announcement(KERNEL, pair.secretKey, { kernelDid: "did:pcc:TEST_elsewhere" }));
    sendAnnounce(owner.ws, { ...announcement(KERNEL, pair.secretKey), capabilities: [{ type: 1 }] });
    sendAnnounce(owner.ws, { kernelDid: `did:pcc:${KERNEL}` });
    await settle();
    expect((await query("/api/dht/query?type=fdm_print")).count).toBe(0);

    // The operator's own signed announcement is stored; its endpoints are the ones it signed.
    sendAnnounce(owner.ws, announcement(KERNEL, pair.secretKey, {}), 99);
    await settle();
    const found = await query("/api/dht/query?type=fdm_print");
    expect(found.results.map((r) => r.kernelId)).toEqual([KERNEL]);
    expect(found.results[0].endpoints[0].url).toBe("ws://127.0.0.1:1/TEST");

    // A frame above the bound closes the connection.
    sendAnnounce(stranger.ws, { pad: "x".repeat(1024 * 1024 + 16) });
    expect(await stranger.closed).toBe(1009);
    owner.ws.close();
  });

  it("keeps an announcement no longer than the bound, whatever TTL it names", async () => {
    const { getGatewayDHTRegistryForTests } = await import("../routes/dht-ws.js");
    const stored = getGatewayDHTRegistryForTests()?.get(`did:pcc:${KERNEL}`);
    expect(stored).toBeDefined();
    const owner = await peer(TEST_OWNER_KEY);
    sendAnnounce(owner.ws, announcement(KERNEL, pair.secretKey, {}));
    await settle();
    const long = createAnnouncement({
      kernelDid: `did:pcc:${KERNEL}`, kernelId: KERNEL, secretKey: pair.secretKey, ttlSeconds: 1e12,
      capabilities: [{ type: "fdm_print" }], endpoints: [],
    });
    sendAnnounce(owner.ws, long);
    await settle();
    const entry = getGatewayDHTRegistryForTests()!.get(`did:pcc:${KERNEL}`)!;
    expect(entry.announcement.ttlSeconds).toBe(1e12);
    expect(entry.expiresAt - entry.receivedAt).toBeLessThanOrEqual(3600 * 1000);
    owner.ws.close();
  });
});

describe("agent relay in the gateway: keys and sessions are looked up", () => {
  it("closes a made-up key, and refuses a stranger the operator's name and conversations", async () => {
    const open = (agentId: string, key?: string) =>
      openSocket(`${wsBase}/ws/a2a?agentId=${agentId}${key ? `&apiKey=${key}` : ""}`);
    expect(await (await open("TEST_agent_owner", "pcc_fake")).closed).toBe(4001);
    expect(await (await open("TEST_agent_owner")).closed).toBe(4001);
    const owner = await open("TEST_agent_owner", TEST_OWNER_KEY);
    await settle();
    expect(await (await open("TEST_agent_owner", TEST_STRANGER_KEY)).closed).toBe(4003);

    const msg = { id: "TEST_m1", conversationId: "TEST_conv", from: "TEST_agent_owner", to: "TEST_agent_peer",
      intent: { type: "text_message", text: "TEST" }, timestamp: new Date().toISOString() };
    const auth = (k: string) => ({ authorization: `Bearer ${k}` });
    expect((await app.inject({ method: "POST", url: "/api/a2a/send", payload: msg })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_STRANGER_KEY), payload: msg })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_OWNER_KEY), payload: msg })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/a2a/conversations/TEST_agent_owner" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/a2a/conversations/TEST_agent_owner", headers: auth(TEST_STRANGER_KEY) })).json()).toEqual({ conversations: [] });
    expect((await app.inject({ method: "GET", url: "/api/a2a/conversations/TEST_agent_owner", headers: auth(TEST_OWNER_KEY) })).json().conversations).toHaveLength(1);
    expect((await app.inject({ method: "GET", url: "/api/a2a/agents" })).statusCode).toBe(401);
    owner.ws.close();
  });

  it("a registered kernel's id and a wallet address are names only their owners hold", async () => {
    insertKernel("TEST_kernel_relay", OWNER, null);
    const open = (agentId: string, key: string) => openSocket(`${wsBase}/ws/a2a?agentId=${agentId}&apiKey=${key}`);
    // Nobody holds the kernel's name yet; a stranger still can't take it.
    expect(await (await open("TEST_kernel_relay", TEST_STRANGER_KEY)).closed).toBe(4003);
    // The operator's key, made long ago with the operator named, runs its kernel as before.
    const kernel = await open("TEST_kernel_relay", TEST_OWNER_KEY);
    await settle();
    const msg = { id: "TEST_m2", conversationId: "TEST_conv_kernel", from: "TEST_kernel_relay", to: "TEST_agent_peer",
      intent: { type: "text_message", text: "TEST" }, timestamp: new Date().toISOString() };
    const auth = (k: string) => ({ authorization: `Bearer ${k}` });
    expect((await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_STRANGER_KEY), payload: msg })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_OWNER_KEY), payload: msg })).statusCode).toBe(200);
    // A wallet address as a name needs that wallet proven; a key that only names it is refused.
    expect(await (await open(OWNER, TEST_STRANGER_KEY)).closed).toBe(4003);
    expect(await (await open(OWNER, TEST_OWNER_KEY)).closed).toBe(4003);
    kernel.ws.close();
  });
});
