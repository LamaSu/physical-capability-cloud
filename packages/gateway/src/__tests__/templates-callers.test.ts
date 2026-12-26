import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { closeStore, getStore, initStore } from "../db.js";
import { hashApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker, SELF_SERVICE_KEY_SCOPES } from "../middleware/scope-checker.js";
import { templateRoutes } from "../routes/templates.js";

const AUTHOR_KEY = "pcc_test_tpl_author";
const STRANGER_KEY = "pcc_test_tpl_stranger";
const RATER_KEY = "pcc_test_tpl_rater";
const RATER = "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc";
let app: FastifyInstance;
const auth = (k: string) => ({ authorization: `Bearer ${k}` });

function insertKey(id: string, token: string, operatorId: string, metadata: string | null = null) {
  getStore().repos.apiKeys.insert({ id, keyHash: hashApiKey(token), keyPrefix: token.slice(0, 12), operatorId,
    name: null, description: null, scopes: JSON.stringify(SELF_SERVICE_KEY_SCOPES), rateLimit: "1000/hour", usageCount: "0",
    createdAt: new Date().toISOString(), expiresAt: null, metadata, publicKey: null } as any);
}

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", "");
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  insertKey("TEST_tpl_author", AUTHOR_KEY, "TEST_same_operator");
  // A stranger whose key claims the author's operator id: a claim is not authorship.
  insertKey("TEST_tpl_stranger", STRANGER_KEY, "TEST_same_operator");
  insertKey("TEST_tpl_rater", RATER_KEY, RATER, JSON.stringify({ source: "siwe-session", sessionId: "TEST_s" }));
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "TEST_tpl_cookie_secret" });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(templateRoutes);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
});

describe("templates: the author edits, one rating per wallet", () => {
  it("walks every write route as nobody, a stranger and the author", async () => {
    const created = await app.inject({ method: "POST", url: "/api/templates/capabilities", headers: auth(AUTHOR_KEY), payload: { capabilityType: "TEST_type", name: "TEST tpl" } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const machine = await app.inject({ method: "POST", url: "/api/templates/machines", headers: auth(AUTHOR_KEY), payload: { capabilityType: "TEST_type", machineName: "TEST machine" } });
    expect(machine.statusCode, machine.body).toBe(201);
    const mid = machine.json().id;

    const writes: Array<[string, string, Record<string, unknown>]> = [
      ["POST", "/api/templates/capabilities", { capabilityType: "TEST_type", name: "x" }],
      ["PUT", `/api/templates/capabilities/${id}`, { name: "TEST stranger edit" }],
      ["POST", `/api/templates/capabilities/${id}/publish`, {}],
      ["POST", `/api/templates/capabilities/${id}/fork`, {}],
      ["POST", `/api/templates/capabilities/${id}/rate`, { score: 5 }],
      ["POST", "/api/templates/machines", { capabilityType: "TEST_type", machineName: "x" }],
      ["PUT", `/api/templates/machines/${mid}`, { status: "retired" }],
      ["POST", "/api/templates/verification", { capabilityType: "TEST_type", name: "x" }],
    ];
    for (const [method, url, payload] of writes) {
      const r = await app.inject({ method: method as "POST", url, payload });
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
    // A stranger: another's template and profile answer as ones that don't exist.
    for (const [method, url, payload] of [writes[1], writes[2], writes[6]]) {
      const r = await app.inject({ method: method as "POST", url, payload, headers: auth(STRANGER_KEY) });
      const ghost = await app.inject({ method: method as "POST", url: url.replace(/[0-9a-f-]{36}/, "00000000-0000-0000-0000-000000000000"), payload, headers: auth(STRANGER_KEY) });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(r.body).toBe(ghost.body);
    }
    // A key without a proven wallet doesn't rate.
    expect((await app.inject({ method: "POST", url: writes[4][1], payload: { score: 1 }, headers: auth(STRANGER_KEY) })).statusCode).toBe(403);

    // The author edits a draft, publishes it, and then it is changed only by a fork.
    expect((await app.inject({ method: "PUT", url: writes[1][1], payload: { name: "TEST edited" }, headers: auth(AUTHOR_KEY) })).json().name).toBe("TEST edited");
    expect((await app.inject({ method: "PUT", url: writes[6][1], payload: { status: "active" }, headers: auth(AUTHOR_KEY) })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: writes[2][1], headers: auth(AUTHOR_KEY) })).statusCode).toBe(200);
    const locked = await app.inject({ method: "PUT", url: writes[1][1], payload: { name: "TEST later" }, headers: auth(AUTHOR_KEY) });
    expect(locked.statusCode).toBe(409);
    const fork = await app.inject({ method: "POST", url: writes[3][1], payload: {}, headers: auth(STRANGER_KEY) });
    expect(fork.statusCode).toBe(201);
    expect(fork.json().authorId).toBe("key:TEST_tpl_stranger");

    // One rating per wallet; a later one replaces the earlier.
    await app.inject({ method: "POST", url: writes[4][1], payload: { score: 5 }, headers: auth(RATER_KEY) });
    await app.inject({ method: "POST", url: writes[4][1], payload: { score: 5 }, headers: auth(RATER_KEY) });
    const last = await app.inject({ method: "POST", url: writes[4][1], payload: { score: 2 }, headers: auth(RATER_KEY) });
    expect(last.statusCode).toBe(200);
    expect(last.json().ratingCount).toBe(1);
    expect(last.json().rating).toBe(2);
  });

  it("an author doesn't rate its own template", async () => {
    const own = await app.inject({ method: "POST", url: "/api/templates/capabilities", headers: auth(RATER_KEY), payload: { capabilityType: "TEST_type", name: "TEST own" } });
    expect(own.statusCode).toBe(201);
    const r = await app.inject({ method: "POST", url: `/api/templates/capabilities/${own.json().id}/rate`, payload: { score: 5 }, headers: auth(RATER_KEY) });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("own_template");
    const after = await app.inject({ method: "GET", url: `/api/templates/capabilities/${own.json().id}`, headers: auth(RATER_KEY) });
    expect(after.json().ratingCount).toBe(0);
  });
});
