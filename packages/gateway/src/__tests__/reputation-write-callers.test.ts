import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { closeStore, getStore, initStore } from "../db.js";
import { hashApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { reputationRoutes, recordStepOutcome, getOrInitReputation, _clearReputationForTests } from "../routes/reputation.js";

const TEST_ADMIN = "TEST_reputation_callers_admin";
const STRANGER_KEY = "pcc_test_reputation_stranger";
const WALLET_KEY = "pcc_test_reputation_wallet";
const WALLET = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const TARGET = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const COMP = "TEST_comp_callers";

let app: FastifyInstance;

function insertKey(id: string, token: string, operatorId: string, metadata: string | null) {
  getStore().repos.apiKeys.insert({ id, keyHash: hashApiKey(token), keyPrefix: token.slice(0, 12), operatorId,
    name: null, description: null, scopes: "[]", rateLimit: "1000/hour", usageCount: "0",
    createdAt: new Date().toISOString(), expiresAt: null, metadata, publicKey: null } as any);
}

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", TEST_ADMIN);
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  _clearReputationForTests();
  insertKey("TEST_stranger", STRANGER_KEY, TARGET, null);
  insertKey("TEST_wallet", WALLET_KEY, WALLET, JSON.stringify({ source: "siwe-session", sessionId: "TEST_session" }));
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "TEST_reputation_cookie_secret" });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(reputationRoutes);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
});

const outcome = { stepIndex: 0, agentId: TARGET, capabilityId: "TEST_cap", status: "success", startedAt: "2026-01-01T00:00:00.000Z" };

describe("reputation writes: the server's own work or the administrator", () => {
  it("walks every write route as nobody, a stranger, a proven wallet and the administrator", async () => {
    recordStepOutcome({ ...outcome, compositionId: COMP } as any);
    const before = getOrInitReputation(TARGET).score;
    const writes = [
      ["/api/compositions/TEST_comp_new/step-outcome", { ...outcome, compositionId: "TEST_comp_new" }],
      [`/api/compositions/${COMP}/finalize-reputation`, { finalizerId: "TEST_named" }],
      ["/api/disputes/TEST_unknown/resolve", { resolverId: "TEST_named", decision: "upheld", resolutionNote: "TEST" }],
      [`/api/compositions/${COMP}/disputes`, { disputerId: TARGET, stepIndex: 0, reason: "wrong_output", description: "TEST", evidence: {} }],
    ] as const;
    for (const [url, payload] of writes) {
      const nobody = await app.inject({ method: "POST", url, payload });
      expect(nobody.statusCode, url).toBe(401);
      const stranger = await app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${STRANGER_KEY}` } });
      expect(stranger.statusCode, url).toBe(403);
    }
    // A proven wallet still can't record, resolve or finalize.
    for (const [url, payload] of writes.slice(0, 3)) {
      const r = await app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${WALLET_KEY}` } });
      expect(r.statusCode, url).toBe(403);
      expect(r.json().reason).toBe("admin_required");
    }
    expect(getOrInitReputation(TARGET).score).toBe(before);

    // A proven wallet files a dispute under its own wallet, whatever the body names.
    const filed = await app.inject({ method: "POST", url: writes[3][0], payload: writes[3][1], headers: { authorization: `Bearer ${WALLET_KEY}` } });
    expect(filed.statusCode, filed.body).toBe(201);
    expect(filed.json().dispute.disputerId).toBe(WALLET);

    // The administrator resolves; with no name in the body the resolver is "admin".
    const resolved = await app.inject({
      method: "POST", url: `/api/disputes/${filed.json().dispute.disputeId}/resolve`,
      headers: { authorization: `Bearer ${WALLET_KEY}`, "x-admin-key": TEST_ADMIN },
      payload: { decision: "rejected", resolutionNote: "TEST" },
    });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect(resolved.json().dispute.resolverId).toBe("admin");
  });
});
