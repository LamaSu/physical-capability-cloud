/**
 * GET /api/admin/keys/wildcard-audit lists the unrevoked keys that hold "*" for the administrator,
 * by id, without the key, its hash or its prefix. Everybody else is refused.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { generateApiKey } from "../auth/api-key-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { adminKeyAuditRoutes } from "../routes/admin-key-audit.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: function STAND_IN_track() {} }));

const URL = "/api/admin/keys/wildcard-audit";
let app: FastifyInstance;
const secrets: string[] = [];
const ids: Record<string, string> = {};

function key(label: string, scopes: string, extra: { metadata?: string; expiresAt?: string; revoked?: boolean } = {}): string {
  const k = generateApiKey();
  const id = `TEST_${label}_${randomUUID()}`;
  getRepos().apiKeys.insert({
    id, keyHash: k.keyHash, keyPrefix: k.keyPrefix, operatorId: `TEST_operator_${label}`, name: `TEST_${label}`, description: null,
    scopes, rateLimit: "1000/hour", usageCount: "0", createdAt: new Date().toISOString(), expiresAt: extra.expiresAt ?? null,
    metadata: extra.metadata ?? null, publicKey: null,
  });
  if (extra.revoked) getRepos().apiKeys.revoke(id);
  secrets.push(k.rawKey, k.keyHash, k.keyPrefix);
  ids[label] = id;
  return k.rawKey;
}

function session(wallet: string): string {
  const token = randomUUID();
  const now = new Date().toISOString();
  getRepos().sessions.insert({
    id: randomUUID(), walletAddress: wallet, token, createdAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastActiveAt: now,
  });
  return token;
}

let adminKey: string;
const callers: Record<string, Record<string, string>> = {};

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_ADMIN_KEY", "PCC_WILDCARD_KEY_MIGRATION"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  key("self_service_wildcard", JSON.stringify(["*"]), { metadata: JSON.stringify({ source: "landing-page" }) });
  key("machine_wildcard", JSON.stringify(["*"]));
  key("text_wildcard", "operator,*");
  key("expired_wildcard", JSON.stringify(["*"]), { expiresAt: "2020-01-01T00:00:00.000Z" });
  key("revoked_wildcard", JSON.stringify(["*"]), { revoked: true });
  key("basic", JSON.stringify(["operator:basic"]));
  vi.stubEnv("PCC_WILDCARD_KEY_KEEP_IDS", ids.machine_wildcard!);
  adminKey = key("admin", JSON.stringify(["admin"]));
  callers["a stranger's wallet session"] = { authorization: `Bearer ${session("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")}` };
  callers["a stranger's self-service key"] = { authorization: `Bearer ${key("stranger_basic", JSON.stringify(["operator:basic"]))}` };
  callers["an operator key"] = { authorization: `Bearer ${key("operator", JSON.stringify(["operator"]))}` };
  callers["a settlement key"] = { authorization: `Bearer ${key("settlement", JSON.stringify(["operator:basic", "settlement"]))}` };
  callers["a \"*\" key"] = { authorization: `Bearer ${key("caller_wildcard", JSON.stringify(["*"]))}` };
  callers["a \"*\" key that also names admin"] = { authorization: `Bearer ${key("wildcard_admin", JSON.stringify(["*", "admin"]))}` };
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(adminKeyAuditRoutes);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  closeStore();
  __resetScopeCacheForTests();
  vi.unstubAllEnvs();
});

describe("the administrator's list of keys that hold \"*\"", () => {
  it("lists every unrevoked \"*\" key by id, marks expired, self-service and kept ones, and carries no key", async () => {
    const res = await app.inject({ method: "GET", url: URL, headers: { authorization: `Bearer ${adminKey}` } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    const byId = new Map<string, Record<string, unknown>>(body.wildcard_keys.map((k: { key_id: string }) => [k.key_id, k]));
    const expected = ["self_service_wildcard", "machine_wildcard", "text_wildcard", "expired_wildcard", "caller_wildcard", "wildcard_admin"];
    expect([...byId.keys()].sort()).toEqual(expected.map((label) => ids[label]).sort());
    expect(body.wildcard_count).toBe(expected.length);
    expect(byId.get(ids.self_service_wildcard!)).toMatchObject({ self_service: true, kept_by_setting: false, expired: false, operator_id: "TEST_operator_self_service_wildcard" });
    expect(byId.get(ids.machine_wildcard!)).toMatchObject({ self_service: false, kept_by_setting: true, expired: false });
    expect(byId.get(ids.expired_wildcard!)).toMatchObject({ expired: true, expires_at: "2020-01-01T00:00:00.000Z" });
    for (const entry of byId.values()) {
      expect(Object.keys(entry).sort()).toEqual(["created_at", "expired", "expires_at", "kept_by_setting", "key_id", "last_used_at", "name", "operator_id", "self_service"]);
    }
    for (const secret of secrets) expect(res.body.includes(secret)).toBe(false);
  });
});

describe("the list, walked with a stranger's wallet, other keys and nobody signed in", () => {
  it("refuses everybody but the administrator and lists nothing to them", async () => {
    for (const [who, headers] of Object.entries(callers)) {
      const res = await app.inject({ method: "GET", url: URL, headers });
      expect({ who, status: res.statusCode }).toEqual({ who, status: 403 });
      expect(res.body.includes("wildcard_keys")).toBe(false);
    }
    const nobody = await app.inject({ method: "GET", url: URL });
    expect(nobody.statusCode).toBe(401);
    expect(nobody.body.includes("wildcard_keys")).toBe(false);
  });

  it("a \"*\" key that also names admin passes the scope checker and is refused by the route", async () => {
    const res = await app.inject({ method: "GET", url: URL, headers: callers["a \"*\" key that also names admin"] });
    expect(res.json()).toEqual({ error: "admin_required", message: "Only the administrator may list the keys that hold \"*\"." });
  });
});
