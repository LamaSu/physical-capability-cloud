/**
 * A gateway app with apiGate and the scope checker in front of the given routes, and three
 * test keys: a wallet proven by sign-in, a stranger's proven wallet, and a key that proves
 * no wallet. Route tests walk their routes as each of them and as nobody.
 */
import { vi } from "vitest";
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import cookie from "@fastify/cookie";
import { closeStore, getStore, initStore } from "../db.js";
import { hashApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker, SELF_SERVICE_KEY_SCOPES } from "../middleware/scope-checker.js";

export const TEST_WALLET = "0x14dc79964da2c08b23698b3d3cc7ca32193d9955";
export const TEST_STRANGER_WALLET = "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f";
export const TEST_WALLET_KEY = "pcc_test_caller_wallet";
export const TEST_STRANGER_KEY = "pcc_test_caller_stranger";
export const TEST_PLAIN_KEY = "pcc_test_caller_plain";
export const TEST_CALLER_ADMIN = "TEST_caller_admin_key";
export const bearer = (k: string) => ({ authorization: `Bearer ${k}` });

function insertKey(id: string, token: string, operatorId: string, metadata: string | null) {
  getStore().repos.apiKeys.insert({ id, keyHash: hashApiKey(token), keyPrefix: token.slice(0, 12), operatorId,
    name: null, description: null, scopes: JSON.stringify(SELF_SERVICE_KEY_SCOPES), rateLimit: "1000/hour", usageCount: "0",
    createdAt: new Date().toISOString(), expiresAt: null, metadata, publicKey: null } as any);
}

export async function buildCallerApp(...routes: FastifyPluginAsync[]): Promise<FastifyInstance> {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", TEST_CALLER_ADMIN);
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  insertKey("TEST_caller_wallet", TEST_WALLET_KEY, TEST_WALLET, JSON.stringify({ source: "siwe-session", sessionId: "TEST_a" }));
  insertKey("TEST_caller_stranger", TEST_STRANGER_KEY, TEST_STRANGER_WALLET, JSON.stringify({ source: "siwe-session", sessionId: "TEST_b" }));
  // Claims the first wallet as its operator id, but proves no wallet.
  insertKey("TEST_caller_plain", TEST_PLAIN_KEY, TEST_WALLET, null);
  const app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "TEST_caller_cookie_secret" });
  await app.register(apiGate);
  await app.register(scopeChecker);
  for (const r of routes) await app.register(r);
  await app.ready();
  return app;
}

export async function closeCallerApp(app: FastifyInstance | undefined): Promise<void> {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
}
