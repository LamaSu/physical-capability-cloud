/**
 * The onboarding's model calls: a description longer than the onboarding text limit is refused
 * before the model; a conversation ends at its token limit; a provider's error text stays in the
 * log. The last block walks every route of the chat, the analysis and device identification
 * with a stranger's wallet and with nobody signed in.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { sql } from "@pcc/store";
import { actAsJobParty } from "./helpers/job-read-party.js";

const STAND_IN_MODEL = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class STAND_IN_Anthropic {
    messages = { create: STAND_IN_MODEL.create };
  },
}));
vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const OWNER = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x9999999999999999999999999999999999999999";
const now = "2026-12-01T00:00:00.000Z";

let app: FastifyInstance;
let logs: string[] = [];
let getStore: typeof import("../db.js").getStore;
let budget: typeof import("../services/paid-call-budget.js");
let chat: typeof import("../routes/onboard-chat.js");
let analysis: typeof import("../routes/onboard-analysis.js");

const analysisReply = () => ({
  content: [{
    type: "tool_use",
    name: "record_capability_analysis",
    id: "TEST_tool_1",
    input: { suggestedCapabilities: [{ type: "manufacturing.fdm", name: "TEST printing", confidence: 0.9 }] },
  }],
});
const endTurn = () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "TEST ready." }] });

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  const db = await import("../db.js");
  db.initStore({ seed: true });
  getStore = db.getStore;
  getStore().db.run(sql`CREATE TABLE IF NOT EXISTS feature_switches (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT)`);
  for (const name of ["onboard_chat", "device_identify", "onboard_analysis"]) {
    getStore().db.run(sql`INSERT OR REPLACE INTO feature_switches VALUES (${name}, 1, ${now}, NULL)`);
  }
  budget = await import("../services/paid-call-budget.js");
  chat = await import("../routes/onboard-chat.js");
  analysis = await import("../routes/onboard-analysis.js");
  const { onboardRoutes } = await import("../routes/onboard.js");
  const { identifyDeviceRoutes } = await import("../routes/identify-device.js");
  app = Fastify({ logger: { level: "error", stream: { write: (line: string) => { logs.push(line); } } } });
  actAsJobParty(app, null);
  await app.register(onboardRoutes);
  await app.register(chat.onboardChatRoutes);
  await app.register(identifyDeviceRoutes);
  await app.ready();
});

beforeEach(async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "TEST_anthropic_key");
  budget.__resetPaidCallBudgetForTest();
  const { __resetOnboardChatForTest } = await import("../middleware/security-hardening.js");
  __resetOnboardChatForTest();
  chat._resetAnthropicCache();
  analysis._resetAnalysisSdkCache();
  STAND_IN_MODEL.create.mockReset();
  logs = [];
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { await app?.close(); });

const as = (wallet: string) => ({ "x-test-principal": wallet });

describe("the analysis of a description", () => {
  it("refuses a text longer than the onboarding text limit before the model", async () => {
    expect(analysis.ONBOARD_TEXT_MAX_CHARS).toBe(8_000);
    const res = await app.inject({ method: "POST", url: "/api/onboard/analyze", headers: as(OWNER), payload: { text: "x".repeat(100_000) } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "text_too_long", message: "Keep the description under 8000 characters.", max_chars: 8000 });
    const joined = await app.inject({ method: "POST", url: "/api/onboard/analyze", headers: as(OWNER), payload: { documents: ["y".repeat(5_000), "z".repeat(5_000)] } });
    expect(joined.statusCode).toBe(400);
    expect(STAND_IN_MODEL.create).not.toHaveBeenCalled();
  });

  it("a text at the limit reaches the model once, counted in the budget", async () => {
    STAND_IN_MODEL.create.mockResolvedValue(analysisReply());
    const res = await app.inject({ method: "POST", url: "/api/onboard/analyze", headers: as(OWNER), payload: { text: `3D printer ${"p".repeat(7_989)}` } });
    expect(res.statusCode, res.body).toBe(200);
    expect(STAND_IN_MODEL.create).toHaveBeenCalledTimes(1);
    for (let i = 1; i < budget.paidCallCallerLimit("onboard_analysis"); i++) {
      expect((await app.inject({ method: "POST", url: "/api/onboard/analyze", headers: as(OWNER), payload: { text: "3D printer" } })).statusCode).toBe(200);
    }
    const refused = await app.inject({ method: "POST", url: "/api/onboard/analyze", headers: as(OWNER), payload: { text: "3D printer" } });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "paid_call_budget", scope: "onboard_analysis", retry_after_seconds: expect.any(Number) });
    expect(STAND_IN_MODEL.create).toHaveBeenCalledTimes(budget.paidCallCallerLimit("onboard_analysis"));
  });
});

describe("the onboarding chat", () => {
  it("ends a conversation at its token limit, before any model call", async () => {
    expect(chat.ONBOARD_CHAT_CONVERSATION_TOKENS).toBe(200_000);
    const id = `cnv_${"c".repeat(32)}`;
    const long = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "w".repeat(7_900) }));
    getStore().db.run(sql`INSERT INTO onboard_chat_conversations (id, messages, created_at, updated_at) VALUES (${id}, ${JSON.stringify(long)}, ${now}, ${now})`);
    STAND_IN_MODEL.create.mockResolvedValue(endTurn());
    const res = await app.inject({ method: "POST", url: "/api/onboard/chat", payload: { conversationId: id, message: "TEST more" }, remoteAddress: "198.51.100.61" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "conversation_too_long", message: "Start a new conversation — this one has reached its token limit." });
    expect(STAND_IN_MODEL.create).not.toHaveBeenCalled();
    const fresh = await app.inject({ method: "POST", url: "/api/onboard/chat", payload: { message: "TEST start" }, remoteAddress: "198.51.100.62" });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(STAND_IN_MODEL.create).toHaveBeenCalledTimes(1);
  });

  it("counts what a stored conversation spent from its history", () => {
    const messages = [
      { role: "user" as const, content: "a".repeat(400) },
      { role: "assistant" as const, content: "b".repeat(400) },
      { role: "user" as const, content: "c".repeat(400) },
      { role: "assistant" as const, content: "d".repeat(400) },
    ];
    // As JSON a user message here is 428 characters (107 tokens), an assistant one 433 (109); base 1000.
    expect(chat.conversationTokensSpent(messages, 1_000)).toBe((1_000 + 107 + 109) + (1_000 + 107 + 109 + 107 + 109));
  });

  it("counts each character outside ASCII as at least one token", () => {
    const messages = [
      { role: "user" as const, content: "\u6f22".repeat(1_000) },
      { role: "assistant" as const, content: "ok" },
    ];
    // The assistant call's input holds the user message: at least one token for each of its 1,000 characters.
    expect(chat.conversationTokensSpent(messages, 0)).toBeGreaterThanOrEqual(1_000);
  });

  it("answers one message of a conversation at a time, so no call's spending leaves its history", async () => {
    const id = `cnv_${"d".repeat(32)}`;
    getStore().db.run(sql`INSERT INTO onboard_chat_conversations (id, messages, created_at, updated_at) VALUES (${id}, ${"[]"}, ${now}, ${now})`);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    STAND_IN_MODEL.create.mockImplementationOnce(async () => { await held; return endTurn(); }).mockResolvedValue(endTurn());
    const first = app.inject({ method: "POST", url: "/api/onboard/chat", payload: { conversationId: id, message: "TEST one" }, remoteAddress: "198.51.100.64" });
    await vi.waitFor(() => expect(STAND_IN_MODEL.create).toHaveBeenCalledTimes(1));
    const second = await app.inject({ method: "POST", url: "/api/onboard/chat", payload: { conversationId: id, message: "TEST two" }, remoteAddress: "198.51.100.65" });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "conversation_busy", message: "This conversation is still answering its last message. Send again when it is done." });
    release();
    expect((await first).statusCode).toBe(200);
    const third = await app.inject({ method: "POST", url: "/api/onboard/chat", payload: { conversationId: id, message: "TEST three" }, remoteAddress: "198.51.100.65" });
    expect(third.statusCode, third.body).toBe(200);
    const row = getStore().db.get(sql`SELECT messages FROM onboard_chat_conversations WHERE id = ${id}`) as { messages: string };
    expect(JSON.parse(row.messages).filter((m: { role: string }) => m.role === "user").map((m: { content: string }) => m.content)).toEqual(["TEST one", "TEST three"]);
    expect(STAND_IN_MODEL.create).toHaveBeenCalledTimes(2);
  });

  it("keeps the provider's error text in the log, out of the reply and the stored history", async () => {
    STAND_IN_MODEL.create.mockRejectedValue(new Error("TEST_provider_detail quota for org TEST_org"));
    const res = await app.inject({ method: "POST", url: "/api/onboard/chat", payload: { message: "TEST help" }, remoteAddress: "198.51.100.63" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "anthropic_call_failed", message: "The model call failed. Try again shortly.", conversationId: expect.any(String) });
    const row = getStore().db.get(sql`SELECT messages FROM onboard_chat_conversations WHERE id = ${res.json().conversationId}`) as { messages: string };
    expect(row.messages).not.toContain("TEST_provider_detail");
    expect(logs.join("\n")).toContain("TEST_provider_detail");
  });
});

describe("a stranger and nobody signed in on the onboarding's paid routes", () => {
  it("walks every route of the chat, the analysis and device identification", async () => {
    STAND_IN_MODEL.create.mockImplementation(async (args: { tools?: unknown[] }) => (args.tools ? endTurn() : analysisReply()));
    const owned = await app.inject({ method: "POST", url: "/api/onboard/chat", headers: as(OWNER), payload: { message: "TEST mine" }, remoteAddress: "198.51.100.70" });
    expect(owned.statusCode, owned.body).toBe(200);
    const ownedId = owned.json().conversationId;
    const missing = `cnv_${"e".repeat(32)}`;
    for (const who of [as(STRANGER), {}]) {
      // Reading a conversation: the same answer for another's and for a missing one.
      const other = await app.inject({ method: "GET", url: `/api/onboard/chat/${ownedId}`, headers: who });
      const none = await app.inject({ method: "GET", url: `/api/onboard/chat/${missing}`, headers: who });
      expect([other.statusCode, other.json()]).toEqual([404, { error: "not_found" }]);
      expect([none.statusCode, none.json()]).toEqual([other.statusCode, other.json()]);
      expect((await app.inject({ method: "GET", url: "/api/onboard/chat/health", headers: who })).statusCode).toBe(200);
      // Posting into another's conversation needs its unguessable id; a new one is the caller's own.
      const mine = await app.inject({ method: "POST", url: "/api/onboard/chat", headers: who, payload: { message: "TEST hello" }, remoteAddress: "198.51.100.71" });
      expect(mine.statusCode, mine.body).toBe(200);
      expect(mine.json().conversationId).not.toBe(ownedId);
      // Identification is public; its model calls count for whoever asks.
      const identified = await app.inject({ method: "POST", url: "/api/onboard/identify-device", headers: who, payload: { text: "TEST Prusa printer" }, remoteAddress: "198.51.100.72" });
      expect(identified.statusCode).not.toBe(500);
    }
    // The analysis: the route takes any caller the gate let through; its call counts for that caller.
    const analyzed = await app.inject({ method: "POST", url: "/api/onboard/analyze", headers: as(STRANGER), payload: { text: "TEST a CNC router" } });
    expect(analyzed.statusCode, analyzed.body).toBe(200);
  });
});
