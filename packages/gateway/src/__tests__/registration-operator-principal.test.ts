import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import type { MachineRegistration, WizardCompletionResult } from "@pcc/spec";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { siweAuthPlugin } from "../auth/siwe-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { onboardRoutes } from "../routes/onboard.js";
import { _clearSessionsForTesting, wizardRoutes } from "../routes/wizard.js";
import { auditService } from "../services/audit-service.js";

vi.mock("../services/posthog-service.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/posthog-service.js")>(),
  trackServerEvent: vi.fn(),
  initPostHog: vi.fn(),
}));
vi.mock("../telemetry.js", () => ({
  pipelineTelemetry: {
    emit: vi.fn(),
    getTimeline: vi.fn().mockReturnValue([]),
    getStats: vi.fn().mockReturnValue({}),
  },
}));

const SECRET = "synthetic-registration-principal-admin-secret";
const WALLET_A = `0x${"Aa".repeat(20)}`;
const WALLET_B = `0x${"Bb".repeat(20)}`;
const ZERO = "0x0000000000000000000000000000000000000000";
const claimedOperator = {
  walletAddress: WALLET_B,
  displayName: "Synthetic operator",
  certifications: [{
    id: "synthetic-certification",
    name: "Synthetic training",
    issuer: "Synthetic issuer",
    issuedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    status: "valid",
  }],
  trainingAcknowledgments: { syntheticSafety: true },
  insurance: { provider: "Synthetic insurer", policyNumber: "synthetic-policy", coverageAmount: "1000" },
};
type Headers = Record<string, string>;
type Key = ReturnType<typeof provisionApiKey>;
let app: FastifyInstance;
let keyPlain: Key;
let keyOther: Key;
let keyClaimingB: Key;
const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });
const keyHeaders = (key: Key): Headers => bearer(key.rawKey);
const proof = (wallet = WALLET_A, key = keyPlain, via = "self-link:agent"): Headers => ({
  ...keyHeaders(key),
  "x-test-proven-wallet": wallet,
  "x-test-proven-wallet-via": via,
  "x-test-proven-wallet-carrier": "key",
});
const stored = (id: string) => getRepos().registrations.findById(id)!;

async function register(headers: Headers = keyHeaders(keyPlain), payload: Record<string, unknown> = { operator: claimedOperator }) {
  const response = await app.inject({
    method: "POST", url: "/api/onboard/register", headers,
    payload: { name: "Synthetic registration", ...payload },
  });
  expect(response.statusCode, response.body).toBe(200);
  const registration = response.json<{ registration: MachineRegistration }>().registration;
  expect(stored(registration.id)).toBeDefined();
  return registration;
}

async function mintWalletSessionKey(wallet: string): Promise<Headers> {
  const token = "synthetic-registration-principal-session";
  const now = new Date().toISOString();
  getRepos().sessions.insert({
    id: token, token, walletAddress: wallet.toLowerCase(),
    createdAt: now, lastActiveAt: now,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const response = await app.inject({
    method: "POST", url: "/api/auth/session-key", headers: bearer(token),
  });
  expect(response.statusCode, response.body).toBe(201);
  return bearer(response.json().api_key);
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("PCC_ADMIN_KEY", SECRET);
  vi.stubEnv("TENANT_ENFORCE", "");
  delete process.env.TENANT_ENFORCE;
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  _clearSessionsForTesting();
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "synthetic-registration-principal-cookie-secret" });
  app.addHook("onRequest", async req => {
    const wallet = req.headers["x-test-proven-wallet"];
    if (typeof wallet === "string") {
      req.provenWallet = wallet;
      req.provenWalletVia = typeof req.headers["x-test-proven-wallet-via"] === "string"
        ? req.headers["x-test-proven-wallet-via"] : "self-link:agent";
      const carrier = req.headers["x-test-proven-wallet-carrier"];
      if (carrier === "key" || carrier === "bearer-session" || carrier === "cookie") {
        req.provenWalletCarrier = carrier;
      }
    }
  });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(siweAuthPlugin);
  await app.register(onboardRoutes);
  await app.register(wizardRoutes);
  await app.ready();
  keyPlain = provisionApiKey({ operatorId: "synthetic-registration-plain", scopes: ["operator:basic"] });
  keyOther = provisionApiKey({ operatorId: "synthetic-registration-other", scopes: ["operator:basic"] });
  keyClaimingB = provisionApiKey({ operatorId: WALLET_B, scopes: ["operator:basic"] });
});

afterEach(async () => {
  await app?.close();
  _clearSessionsForTesting();
  closeStore();
  __resetScopeCacheForTests();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("machine registration records the proven operator principal", () => {
  it("a plain key records zero, preserves the claimed profile, and audits the key's operatorId", async () => {
    const registration = await register();
    const expected = { ...claimedOperator, walletAddress: ZERO };
    expect(registration.operator).toStrictEqual(expected);
    expect(stored(registration.id).operator).toStrictEqual(expected);
    expect(stored(registration.id).createdByKeyId).toBe(keyPlain.record!.id);
    expect(auditService.query({ eventType: "operator.registered", resourceId: registration.id }))
      .toEqual([expect.objectContaining({ actor: keyPlain.record!.operatorId, action: "create" })]);
  });

  it("a key claiming the body's wallet as operatorId still records zero", async () => {
    const registration = await register(keyHeaders(keyClaimingB));
    expect(keyClaimingB.record!.operatorId).toBe(WALLET_B);
    expect(registration.operator.walletAddress).toBe(ZERO);
    expect(stored(registration.id).operator.walletAddress).toBe(ZERO);
  });

  it("a self-link:agent proof records A despite the body's wallet B", async () => {
    const registration = await register(proof());
    expect(registration.operator).toStrictEqual({ ...claimedOperator, walletAddress: WALLET_A });
    expect(stored(registration.id).operator.walletAddress).toBe(WALLET_A);
  });

  it("a different key proving A can edit, while the same key proving B cannot", async () => {
    const registration = await register(proof());
    const url = `/api/onboard/registrations/${registration.id}`;
    const allowed = await app.inject({
      method: "PATCH", url, headers: proof(WALLET_A, keyOther),
      payload: { description: "Owner A edited this machine" },
    });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(stored(registration.id).description).toBe("Owner A edited this machine");
    const before = structuredClone(stored(registration.id));
    const denied = await app.inject({
      method: "PATCH", url, headers: proof(WALLET_B, keyOther),
      payload: { description: "Wallet B must not edit this machine" },
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(stored(registration.id)).toStrictEqual(before);
  });

  it("a minted wallet session key for A records lowercase A", async () => {
    const registration = await register(await mintWalletSessionKey(WALLET_A));
    expect(registration.operator.walletAddress).toBe(WALLET_A.toLowerCase());
    expect(stored(registration.id).operator.walletAddress).toBe(WALLET_A.toLowerCase());
  });

  it.each(["self-link:device", "siwe"])("an unapproved %s proof records zero", async via => {
    const registration = await register(proof(WALLET_A, keyPlain, via));
    expect(registration.operator.walletAddress).toBe(ZERO);
    expect(stored(registration.id).operator.walletAddress).toBe(ZERO);
  });

  it("the admin secret cannot promote an unapproved siwe proof into the recorded operator", async () => {
    const registration = await register({
      ...proof(WALLET_A, keyPlain, "siwe"), "x-admin-key": SECRET,
    });
    expect(registration.operator.walletAddress).toBe(ZERO);
    expect(stored(registration.id).operator.walletAddress).toBe(ZERO);
  });

  it.each([true, false])("an omitted operator uses profile defaults (proven=%s)", async proven => {
    const registration = await register(proven ? proof() : keyHeaders(keyPlain), {});
    const expected = {
      walletAddress: proven ? WALLET_A : ZERO,
      displayName: "Unknown", certifications: [], trainingAcknowledgments: {},
    };
    expect(registration.operator).toStrictEqual(expected);
    expect(stored(registration.id).operator).toStrictEqual(expected);
  });

  it.each([
    { label: "null", operator: null },
    { label: "string", operator: "claimed operator" },
    { label: "array", operator: [claimedOperator] },
  ])("ignores a $label operator claim", async ({ operator }) => {
    const registration = await register(proof(), { operator });
    const expected = {
      walletAddress: WALLET_A,
      displayName: "Unknown", certifications: [], trainingAcknowledgments: {},
    };
    expect(registration.operator).toStrictEqual(expected);
    expect(stored(registration.id).operator).toStrictEqual(expected);
  });

  it.each([false, true])("the wizard records its completing caller's operator (proven=%s)", async proven => {
    const headers = keyHeaders(keyPlain);
    const created = await app.inject({
      method: "POST", url: "/api/wizard/sessions", headers,
      payload: { track: "machine-onboarding" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const sessionId = created.json().session.id;
    const stepData = [
      { name: "Synthetic wizard machine", category: "custom", manufacturer: "Synthetic", model: "Wiz" },
      { documents: [] },
      { capabilities: [] },
      { spaceRequirements: {} },
      { pricing: { baseCost: "1", minimum: "0", currency: "USDC" } },
      { operator: { walletAddress: WALLET_B, displayName: "Wiz" } },
      { reviewed: true },
    ];
    for (const [step, data] of stepData.entries()) {
      const saved = await app.inject({
        method: "PUT", url: `/api/wizard/sessions/${sessionId}/steps/${step}`, headers,
        payload: { data },
      });
      expect(saved.statusCode, saved.body).toBe(200);
    }
    const completed = await app.inject({
      method: "POST", url: `/api/wizard/sessions/${sessionId}/complete`,
      headers: proven ? proof() : headers,
    });
    expect(completed.statusCode, completed.body).toBe(200);
    const result = completed.json<{ result: WizardCompletionResult }>().result;
    expect(result.success).toBe(true);
    const build = result.executedSteps.find(step => step.name === "build-registration");
    expect(build?.status).toBe("success");
    const registrationId = build?.data?.registrationId;
    expect(typeof registrationId).toBe("string");
    expect(stored(registrationId as string).operator).toStrictEqual({
      walletAddress: proven ? WALLET_A : ZERO,
      displayName: "Wiz", certifications: [], trainingAcknowledgments: {},
    });
  });
});
