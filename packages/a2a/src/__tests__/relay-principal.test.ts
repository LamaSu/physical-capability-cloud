import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import { WebSocket } from "ws";
import { a2aRelayRoutes, RelayState, MAX_MESSAGES_PER_CONVERSATION } from "../relay-routes.js";

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const TEST_OWNER_KEY = "pcc_test_owner_key";
const TEST_STRANGER_KEY = "pcc_test_stranger_key";
const STAND_IN_KEYS: Record<string, string> = {
  [TEST_OWNER_KEY]: "TEST_principal_owner",
  [TEST_STRANGER_KEY]: "TEST_principal_stranger",
};
const STAND_IN_resolvePrincipal = (req: FastifyRequest): string | null => {
  const h = req.headers.authorization ?? "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : (req.query as { apiKey?: string }).apiKey;
  return (token && STAND_IN_KEYS[token]) || null;
};

const msg = (over: Record<string, unknown> = {}) => ({
  id: `m_${Math.random().toString(36).slice(2)}`,
  conversationId: "conv_owner_private",
  from: "agent_owner",
  to: "agent_peer",
  intent: { type: "text_message", text: "TEST_hello" },
  timestamp: new Date().toISOString(),
  ...over,
});

function openSocket(base: string, agentId: string, key?: string): Promise<{ ws: WebSocket; code: Promise<number>; frames: string[] }> {
  const url = `${base.replace("http", "ws")}/ws/a2a?agentId=${agentId}${key ? `&apiKey=${key}` : ""}`;
  const ws = new WebSocket(url);
  const frames: string[] = [];
  ws.on("message", (d) => frames.push(d.toString()));
  // A socket still open after 5 s answers -1, so an assertion on its close code fails instead of hanging.
  const code = new Promise<number>((resolve) => {
    ws.on("close", (c) => resolve(c));
    setTimeout(() => resolve(-1), 5000).unref();
  });
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve({ ws, code, frames }));
    ws.on("error", reject);
  });
}

describe("agent relay: who may connect, send and read", () => {
  let app: FastifyInstance;
  let base: string;
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(websocket);
    await app.register(a2aRelayRoutes, { resolvePrincipal: STAND_IN_resolvePrincipal });
    base = await app.listen({ port: 0, host: "127.0.0.1" });
  });
  afterAll(async () => { await app.close(); });

  it("walks every route as nobody, a stranger and the holder", async () => {
    // Owner takes the name by connecting; a message for it is queued while offline later.
    const owner = await openSocket(base, "agent_owner", TEST_OWNER_KEY);
    const sent = await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_OWNER_KEY), payload: msg() });
    expect(sent.statusCode).toBe(200);

    // Nobody signed in: every REST route is 401; a key that only looks like one is closed 4001.
    for (const [method, url] of [["POST", "/api/a2a/send"], ["GET", "/api/a2a/agents"], ["GET", "/api/a2a/conversations/agent_owner"]] as const) {
      const r = await app.inject({ method, url, payload: method === "POST" ? msg() : undefined });
      expect(r.statusCode).toBe(401);
      const fake = await app.inject({ method, url, headers: auth("pcc_fake"), payload: method === "POST" ? msg() : undefined });
      expect(fake.statusCode).toBe(401);
    }
    const fake = await openSocket(base, "agent_owner", "pcc_fake");
    expect(await fake.code).toBe(4001);
    const none = await openSocket(base, "agent_owner");
    expect(await none.code).toBe(4001);

    // A stranger: can't take the name over, can't send under it, reads no conversation of it.
    const taken = await openSocket(base, "agent_owner", TEST_STRANGER_KEY);
    expect(await taken.code).toBe(4003);
    const stranger = await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_STRANGER_KEY), payload: msg() });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error).toBe("agent_name_held");
    const read = await app.inject({ method: "GET", url: "/api/a2a/conversations/agent_owner", headers: auth(TEST_STRANGER_KEY) });
    expect(read.json()).toEqual({ conversations: [] });
    const peerRead = await app.inject({ method: "GET", url: "/api/a2a/conversations/agent_peer", headers: auth(TEST_STRANGER_KEY) });
    expect(peerRead.json()).toEqual({ conversations: [] });
    const list = await app.inject({ method: "GET", url: "/api/a2a/agents", headers: auth(TEST_STRANGER_KEY) });
    expect(list.statusCode).toBe(200);

    // The holder reads its own conversation; its socket is still the one connected.
    const own = await app.inject({ method: "GET", url: "/api/a2a/conversations/agent_owner", headers: auth(TEST_OWNER_KEY) });
    expect(own.json().conversations.map((c: { id: string }) => c.id)).toContain("conv_owner_private");

    // A queue for the owner goes to the owner, never to the stranger.
    owner.ws.close();
    await owner.code;
    await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_STRANGER_KEY), payload: msg({ from: "agent_stranger", to: "agent_owner", conversationId: "conv_to_owner" }) });
    const again = await openSocket(base, "agent_owner", TEST_STRANGER_KEY);
    expect(await again.code).toBe(4003);
    expect(again.frames).toEqual([]);
    const back = await openSocket(base, "agent_owner", TEST_OWNER_KEY);
    await new Promise((r) => setTimeout(r, 200));
    expect(back.frames.some((f) => f.includes("conv_to_owner"))).toBe(true);
    back.ws.close();
  });

  it("a sender outside a conversation never joins it by naming its id", async () => {
    const first = await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_OWNER_KEY),
      payload: msg({ from: "agent_alice", to: "agent_bob", conversationId: "conv_alice_bob" }) });
    expect(first.statusCode).toBe(200);
    // A stranger holding a free name names the same conversation id.
    const join = await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_STRANGER_KEY),
      payload: msg({ from: "agent_mallory", to: "agent_bob", conversationId: "conv_alice_bob", intent: { type: "text_message", text: "TEST_join" } }) });
    expect(join.statusCode).toBe(200);
    expect(join.json().conversationId).not.toBe("conv_alice_bob");
    const read = await app.inject({ method: "GET", url: "/api/a2a/conversations/agent_mallory", headers: auth(TEST_STRANGER_KEY) });
    const convs = read.json().conversations as Array<{ id: string; messages: Array<{ intent: { text?: string } }> }>;
    expect(convs.map((c) => c.id)).not.toContain("conv_alice_bob");
    expect(JSON.stringify(convs)).not.toContain("TEST_hello");
    // The conversation of alice and bob holds only their messages.
    const own = await app.inject({ method: "GET", url: "/api/a2a/conversations/agent_alice", headers: auth(TEST_OWNER_KEY) });
    const ab = own.json().conversations.find((c: { id: string }) => c.id === "conv_alice_bob");
    expect(ab.participants).toEqual(["agent_alice", "agent_bob"]);
    expect(ab.messages).toHaveLength(1);
    // A participant goes on in the same conversation.
    const reply = await app.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_OWNER_KEY),
      payload: msg({ from: "agent_bob", to: "agent_alice", conversationId: "conv_alice_bob" }) });
    expect(reply.json().conversationId).toBe("conv_alice_bob");
  });

  it("a name with a recorded owner goes only to that owner", async () => {
    const recorded = Fastify({ logger: false });
    await recorded.register(websocket);
    // The stand-in record: agent_kernel belongs to the owner's principal.
    const STAND_IN_nameOwner = (agentId: string, req: FastifyRequest) =>
      agentId !== "agent_kernel" ? "unrecorded" as const : STAND_IN_resolvePrincipal(req) === "TEST_principal_owner" ? "owner" as const : "other" as const;
    await recorded.register(a2aRelayRoutes, { resolvePrincipal: STAND_IN_resolvePrincipal, nameOwner: STAND_IN_nameOwner });
    const url = await recorded.listen({ port: 0, host: "127.0.0.1" });
    try {
      const stranger = await openSocket(url, "agent_kernel", TEST_STRANGER_KEY);
      expect(await stranger.code).toBe(4003);
      const send = await recorded.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_STRANGER_KEY), payload: msg({ from: "agent_kernel" }) });
      expect(send.statusCode).toBe(403);
      const owner = await openSocket(url, "agent_kernel", TEST_OWNER_KEY);
      const own = await recorded.inject({ method: "POST", url: "/api/a2a/send", headers: auth(TEST_OWNER_KEY), payload: msg({ from: "agent_kernel", conversationId: "conv_kernel" }) });
      expect(own.statusCode).toBe(200);
      const read = await recorded.inject({ method: "GET", url: "/api/a2a/conversations/agent_kernel", headers: auth(TEST_OWNER_KEY) });
      expect(read.json().conversations.map((c: { id: string }) => c.id)).toContain("conv_kernel");
      owner.ws.close();
      await owner.code;
    } finally {
      await recorded.close();
    }
  });

  it("a socket opened under a name before its owner was recorded is closed when the owner connects", async () => {
    let recordedOwner: string | null = null;
    const STAND_IN_nameOwner = (agentId: string, req: FastifyRequest) =>
      agentId !== "agent_later" || recordedOwner === null ? "unrecorded" as const
        : STAND_IN_resolvePrincipal(req) === recordedOwner ? "owner" as const : "other" as const;
    const later = Fastify({ logger: false });
    await later.register(websocket);
    await later.register(a2aRelayRoutes, { resolvePrincipal: STAND_IN_resolvePrincipal, nameOwner: STAND_IN_nameOwner });
    const url = await later.listen({ port: 0, host: "127.0.0.1" });
    try {
      const early = await openSocket(url, "agent_later", TEST_STRANGER_KEY);
      recordedOwner = "TEST_principal_owner";
      const owner = await openSocket(url, "agent_later", TEST_OWNER_KEY);
      expect(await early.code).toBe(4003);
      owner.ws.close();
      await owner.code;
    } finally {
      await later.close();
    }
  });

  it("holds no more conversations, queued agents or bytes than its bounds", () => {
    const STAND_IN_socket = { readyState: 1, send: () => {} } as never;
    const state = new RelayState({ maxConversations: 5, maxQueuedAgents: 3, maxHeldBytes: 16 * 1024 });
    const big = "x".repeat(2048);
    for (let i = 0; i < 50; i++) {
      state.routeMessage(msg({ from: "agent_sender", to: `agent_offline_${i}`, conversationId: `conv_${i}`, intent: { type: "text_message", text: big } }) as never);
    }
    expect(state.conversations.size).toBeLessThanOrEqual(5);
    expect(state.offlineQueue.size).toBeLessThanOrEqual(3);
    expect(state.heldBytes).toBeLessThanOrEqual(16 * 1024);
    // One conversation keeps only its newest messages (the recipient is connected, so nothing queues).
    state.connections.set("agent_online", { agentId: "agent_online", socket: STAND_IN_socket, connectedAt: "TEST" });
    for (let i = 0; i < MAX_MESSAGES_PER_CONVERSATION + 20; i++) {
      state.routeMessage(msg({ from: "agent_a", to: "agent_online", conversationId: "conv_long", intent: { type: "text_message", text: `TEST_${i}` } }) as never);
    }
    const long = state.conversations.get("conv_long");
    expect(long?.messages.length).toBeLessThanOrEqual(MAX_MESSAGES_PER_CONVERSATION);
    expect(long?.messages.at(-1)?.intent).toEqual({ type: "text_message", text: `TEST_${MAX_MESSAGES_PER_CONVERSATION + 19}` });
    expect(state.heldBytes).toBeLessThanOrEqual(16 * 1024);
    // Delivering a queue gives its bytes back.
    const before = state.heldBytes;
    state.connections.set("agent_offline_0", { agentId: "agent_offline_0", socket: STAND_IN_socket, connectedAt: "TEST" });
    state.flushQueue("agent_offline_0");
    expect(state.heldBytes).toBeLessThan(before);
    expect(state.heldBytes).toBeGreaterThanOrEqual(0);
  });

  it("refuses everyone when the host gives no way to tell who calls", async () => {
    const bare = Fastify({ logger: false });
    await bare.register(websocket);
    await bare.register(a2aRelayRoutes);
    const url = await bare.listen({ port: 0, host: "127.0.0.1" });
    const r = await bare.inject({ method: "GET", url: "/api/a2a/agents", headers: auth(TEST_OWNER_KEY) });
    expect(r.statusCode).toBe(401);
    const s = await openSocket(url, "agent_owner", TEST_OWNER_KEY);
    expect(await s.code).toBe(4001);
    await bare.close();
  });
});
