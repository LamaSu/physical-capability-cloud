/**
 * A key the server proved a short while ago counts for itself (600 a minute, from any address);
 * everything else counts for its address (200 a minute). Seen through the real limiter and the
 * real API gate, registered in the server's order, with keys in an in-memory key table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { eq, schema } from "@pcc/store";
import { hashApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { provisionRoutes } from "../routes/provision.js";
import { __resetRateLimitState, rateLimiter } from "../middleware/rate-limiter.js";
import { __resetProvenKeys, __setProvenKeysCapForTest } from "../middleware/proven-keys.js";
import { runWildcardKeyMigration } from "../services/wildcard-key-migration.js";
import { resolveSSEAuth } from "../sse/sse-auth.js";
import { handleTypedOperation } from "../mcp/http-mcp-server.js";
import { siweAuthPlugin } from "../auth/siwe-auth.js";

const SHOP = "198.51.100.7";
const OTHER = "203.0.113.9";
const keyOf = (n: number | string) => `pcc_test_TEST_proven_${n}`;
const idOf = (n: number | string) => `TEST_proven_${n}`;

function insertKey(n: number | string): void {
  const token = keyOf(n);
  getStore().repos.apiKeys.insert({ id: idOf(n), keyHash: hashApiKey(token), keyPrefix: token.slice(0, 12),
    operatorId: `TEST_operator_${n}`, name: null, description: null, scopes: "[]", rateLimit: "1000/hour",
    usageCount: "0", createdAt: new Date().toISOString(), expiresAt: null, metadata: null, publicKey: null } as any);
}

async function gatedApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie);
  await app.register(rateLimiter);
  await app.register(siweAuthPlugin);
  await app.register(provisionRoutes);
  await app.register(apiGate);
  app.post("/api/test/keyed", async () => ({ ok: true }));
  await app.ready();
  return app;
}

let app: FastifyInstance;

beforeEach(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  closeStore();
  initStore({ seed: false });
  app = await gatedApp();
});

afterEach(async () => {
  await app.close();
  closeStore();
  __resetRateLimitState();
  __resetProvenKeys();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const call = (remoteAddress: string, key?: string) => app.inject({ method: "POST", url: "/api/test/keyed", payload: {}, remoteAddress,
  headers: key ? { authorization: `Bearer ${key}` } : {} });

describe("a proven key counts for itself, not for its address", () => {
  it("14 printers behind one address, each with its own proven key, make 210 calls in a minute and none is refused", async () => {
    for (let p = 0; p < 14; p++) insertKey(p);
    for (let p = 0; p < 14; p++) expect((await call(SHOP, keyOf(p))).statusCode).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 210; i++) {
      const res = await call(SHOP, keyOf(i % 14));
      statuses.push(res.statusCode);
      // Each call counted on its key's own 600, not on the address's 200.
      expect(res.headers["ratelimit-limit"]).toBe("600");
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(0);
    expect(statuses.every((s) => s === 200)).toBe(true);
    // The address's own count was not touched: a caller without a key there starts fresh.
    expect((await call(SHOP)).headers["ratelimit-remaining"]).toBe("199");
  });

  it("callers without a key from that same address are still refused at the 201st call", async () => {
    insertKey(0);
    await call(SHOP, keyOf(0));
    for (let i = 0; i < 200; i++) expect((await call(SHOP)).statusCode).not.toBe(429);
    const refused = await call(SHOP);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().message).toBe("Too many requests (200/min). Try again later.");
    // The proven key from that address goes on.
    expect((await call(SHOP, keyOf(0))).statusCode).toBe(200);
  });

  it("201 made-up keys from one address: the 201st is refused by the address before any key is looked up", async () => {
    const lookup = vi.spyOn(getRepos().apiKeys, "findActiveByHash");
    for (let i = 0; i < 200; i++) expect((await call(SHOP, keyOf(`unknown_${i}`))).statusCode).toBe(401);
    expect(lookup).toHaveBeenCalledTimes(200);
    const refused = await call(SHOP, keyOf("unknown_200"));
    expect(refused.statusCode).toBe(429);
    expect(refused.json().message).toBe("Too many requests (200/min). Try again later.");
    expect(lookup).toHaveBeenCalledTimes(200);
  });

  it("one key from two addresses shares one count of 600; the 601st gets 429 with Retry-After", async () => {
    insertKey("shared");
    await call(SHOP, keyOf("shared"));
    for (let i = 0; i < 600; i++) {
      const res = await call(i % 2 === 0 ? SHOP : OTHER, keyOf("shared"));
      expect(res.statusCode).toBe(200);
      expect(res.headers["ratelimit-limit"]).toBe("600");
    }
    const refused = await call(OTHER, keyOf("shared"));
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.headers["ratelimit-limit"]).toBe("600");
    expect(refused.headers["ratelimit-remaining"]).toBe("0");
    expect(refused.json()).toEqual({ error: "rate_limited", message: "Too many requests for this key (600/min). Try again later." });
    // Neither address paid for the key's calls.
    expect((await call(SHOP)).headers["ratelimit-remaining"]).toBe("199");
    expect((await call(OTHER)).headers["ratelimit-remaining"]).toBe("199");
  });

  it("a key proven by a stream's own authentication counts for itself on its next call", async () => {
    insertKey("stream");
    const streamReq = { query: {}, headers: { authorization: `Bearer ${keyOf("stream")}` } } as never;
    expect((await resolveSSEAuth(streamReq)).authenticated).toBe(true);
    expect((await call(SHOP, keyOf("stream"))).headers["ratelimit-limit"]).toBe("600");
  });

  it("a key proven by a typed operation on /mcp counts for itself on its next call", async () => {
    insertKey("mcp");
    await handleTypedOperation("pcc.op.capability.request_quote", { type: "fdm", selections: {} }, keyOf("mcp"));
    expect((await call(SHOP, keyOf("mcp"))).headers["ratelimit-limit"]).toBe("600");
  });

  it("the first call of a new key counts on its address and is given back once the gate proves the key", async () => {
    insertKey("new");
    const first = await call(SHOP, keyOf("new"));
    expect(first.statusCode).toBe(200);
    expect(first.headers["ratelimit-limit"]).toBe("200");
    expect(first.headers["ratelimit-remaining"]).toBe("199");
    // Given back: the address's next call is its first.
    expect((await call(SHOP)).headers["ratelimit-remaining"]).toBe("199");
    expect((await call(SHOP, keyOf("new"))).headers["ratelimit-limit"]).toBe("600");
  });
});

describe("the memory of proven keys stays small, forgets, and lets go of a revoked key at once", () => {
  it("a revoked key's next call counts on the address again", async () => {
    insertKey("revoked");
    await call(SHOP, keyOf("revoked"));
    const revoke = await app.inject({ method: "DELETE", url: `/api/auth/keys/${idOf("revoked")}`, remoteAddress: SHOP,
      headers: { authorization: `Bearer ${keyOf("revoked")}` } });
    expect(revoke.statusCode).toBe(200);
    const after = await call(SHOP, keyOf("revoked"));
    expect(after.statusCode).toBe(401);
    expect(after.headers["ratelimit-limit"]).toBe("200");
  });

  it("a key revoked by the key migration counts on the address from its next call", async () => {
    insertKey("migrated");
    await call(SHOP, keyOf("migrated"));
    expect(runWildcardKeyMigration(getStore(), ["operate"], [idOf("migrated")], () => new Date().toISOString()).revoked).toBe(1);
    const after = await call(SHOP, keyOf("migrated"));
    expect(after.statusCode).toBe(401);
    expect(after.headers["ratelimit-limit"]).toBe("200");
  });

  it("a session key revoked at sign-out counts on the address from its next call", async () => {
    const now = new Date().toISOString();
    const session = getRepos().sessions.insert({ id: "TEST_session_signout", walletAddress: "TEST_operator_signout",
      token: "TEST_session_token_signout", createdAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastActiveAt: now })!;
    insertKey("signout");
    getStore().db.update(schema.apiKeys).set({ metadata: JSON.stringify({ source: "siwe-session", sessionId: session.id }) })
      .where(eq(schema.apiKeys.id, idOf("signout"))).run();
    expect((await call(SHOP, keyOf("signout"))).statusCode).toBe(200);
    const logout = await app.inject({ method: "POST", url: "/api/auth/logout", remoteAddress: SHOP,
      headers: { authorization: `Bearer ${session.token}` } });
    expect(logout.statusCode).toBe(200);
    const after = await call(SHOP, keyOf("signout"));
    expect(after.statusCode).toBe(401);
    expect(after.headers["ratelimit-limit"]).toBe("200");
  });

  it("a session key replaced by a new one for its session counts on the address from its next call", async () => {
    const now = new Date().toISOString();
    const session = getRepos().sessions.insert({ id: "TEST_session_remint", walletAddress: "TEST_operator_remint",
      token: "TEST_session_token_remint", createdAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastActiveAt: now })!;
    const mint = () => app.inject({ method: "POST", url: "/api/auth/session-key", remoteAddress: OTHER,
      headers: { authorization: `Bearer ${session.token}` } });
    const first = await mint();
    expect(first.statusCode).toBe(201);
    const oldKey = first.json<{ api_key: string }>().api_key;
    expect((await call(SHOP, oldKey)).statusCode).not.toBe(401);
    expect((await mint()).statusCode).toBe(201);
    const after = await call(SHOP, oldKey);
    expect(after.statusCode).toBe(401);
    expect(after.headers["ratelimit-limit"]).toBe("200");
  });

  it("a key the gate refuses is forgotten at that call", async () => {
    insertKey("refused");
    await call(SHOP, keyOf("refused"));
    getRepos().apiKeys.revoke(idOf("refused"));
    const refusedCall = await call(SHOP, keyOf("refused"));
    expect(refusedCall.statusCode).toBe(401);
    expect((await call(SHOP, keyOf("refused"))).headers["ratelimit-limit"]).toBe("200");
  });

  it("a key not proven for 5 minutes counts on the address again; each proven call renews it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-01-01T00:00:00Z").getTime();
    vi.setSystemTime(t0);
    insertKey("idle");
    await call(SHOP, keyOf("idle"));
    vi.setSystemTime(t0 + 4 * 60_000);
    expect((await call(SHOP, keyOf("idle"))).headers["ratelimit-limit"]).toBe("600");
    vi.setSystemTime(t0 + 8 * 60_000);
    expect((await call(SHOP, keyOf("idle"))).headers["ratelimit-limit"]).toBe("600");
    vi.setSystemTime(t0 + 13 * 60_000 + 1_000);
    expect((await call(SHOP, keyOf("idle"))).headers["ratelimit-limit"]).toBe("200");
  });

  it("with an upper size of two, a third proven key pushes out the oldest", async () => {
    __setProvenKeysCapForTest(2);
    for (const n of ["a", "b", "c"]) insertKey(n);
    for (const n of ["a", "b", "c"]) await call(SHOP, keyOf(n));
    expect((await call(SHOP, keyOf("c"))).headers["ratelimit-limit"]).toBe("600");
    expect((await call(SHOP, keyOf("b"))).headers["ratelimit-limit"]).toBe("600");
    expect((await call(SHOP, keyOf("a"))).headers["ratelimit-limit"]).toBe("200");
  });
});
