import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { authorityOf } from "../auth/kernel-authority.js";
import { siweAuthPlugin } from "../auth/siwe-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { onboardRoutes } from "../routes/onboard.js";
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
const WALLET_A = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
const WALLET_B = "0xbBcCdDeEfFaA11223344556677889900bBcCdDeE";
const ZERO = "0x0000000000000000000000000000000000000000";
const operator = {
  walletAddress: WALLET_B,
  displayName: "Test Operator",
  certifications: [{
    id: "cert-test", name: "Machine safety", issuer: "Test issuer", status: "valid",
    issuedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z",
  }],
  trainingAcknowledgments: { safety: true, maintenance: false },
  insurance: { provider: "Test insurer", policyNumber: "test-policy", coverageAmount: "1000" },
};
type Headers = Record<string, string>;
type Key = ReturnType<typeof provisionApiKey>;
let app: FastifyInstance;
let keyPlain: Key, keyClaim: Key, keyOther: Key;
let auditLog: ReturnType<typeof vi.spyOn<typeof auditService, "log">>;
const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });
const keyHeaders = (key: Key) => bearer(key.rawKey);
const proof = (wallet = WALLET_A, key = keyPlain, extra: Headers = {}): Headers => ({
  ...keyHeaders(key), "x-test-proven-wallet": wallet, ...extra,
});

async function register(headers: Headers, includeOperator = true) {
  const res = await app.inject({
    method: "POST", url: "/api/onboard/register", headers,
    payload: {
      name: "Test Printer", category: "fdm", manufacturer: "Test Co", model: "TestBot",
      ...(includeOperator ? { operator } : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().status).toBe("ok");
  return res.json().registration;
}

function expectOperator(registration: { id: string; operator: unknown }, walletAddress: string, includeOperator = true) {
  const expected = includeOperator
    ? { ...operator, walletAddress }
    : { walletAddress, displayName: "Unknown", certifications: [], trainingAcknowledgments: {} };
  expect(registration.operator).toStrictEqual(expected);
  expect(getRepos().registrations.findById(registration.id)?.operator).toStrictEqual(expected);
}

async function makeSessionKey(wallet: string): Promise<Headers> {
  const token = `synthetic-registration-principal-session-${wallet.toLowerCase()}`;
  const now = new Date().toISOString();
  getRepos().sessions.insert({
    id: token, token, walletAddress: wallet.toLowerCase(), createdAt: now, lastActiveAt: now,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const minted = await app.inject({ method: "POST", url: "/api/auth/session-key", headers: bearer(token) });
  expect(minted.statusCode, minted.body).toBe(201);
  const headers = bearer(minted.json().api_key);
  const probe = await app.inject({ url: "/api/registration-principal-test/authority", headers });
  expect(probe.statusCode, probe.body).toBe(200);
  expect(probe.json()).toMatchObject({
    provenWallet: wallet.toLowerCase(), provenWalletVia: "siwe-session", provenWalletCarrier: "key",
  });
  expect(getRepos().apiKeys.findById(probe.json().apiKeyId)).toBeDefined();
  return headers;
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
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "synthetic-registration-principal-signed-cookie-secret" });
  app.addHook("onRequest", async req => {
    const proven = req.headers["x-test-proven-wallet"];
    if (typeof proven === "string") {
      req.provenWallet = proven;
      req.provenWalletVia = typeof req.headers["x-test-proven-wallet-via"] === "string"
        ? req.headers["x-test-proven-wallet-via"] : "self-link:agent";
      const carrier = req.headers["x-test-proven-wallet-carrier"];
      if (carrier === "none") delete req.provenWalletCarrier;
      else req.provenWalletCarrier = carrier === "key" || carrier === "bearer-session" || carrier === "cookie" ? carrier : "key";
    }
  });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(siweAuthPlugin);
  await app.register(onboardRoutes);
  app.get("/api/registration-principal-test/authority", async req => authorityOf(req));
  await app.ready();
  const key = (operatorId: string) => provisionApiKey({ operatorId, scopes: ["operator:basic"] });
  keyPlain = key("operator-registration-principal-plain");
  keyClaim = key(WALLET_B);
  keyOther = key("operator-registration-principal-other");
  auditLog = vi.spyOn(auditService, "log");
});

afterEach(async () => {
  await app?.close();
  closeStore();
  __resetScopeCacheForTests();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("registration operator principal", () => {
  it("a plain API key records zero, keeps operator metadata and audits the key's operatorId", async () => {
    const registration = await register(keyHeaders(keyPlain));
    expectOperator(registration, ZERO);
    expect(auditLog.mock.calls.filter(([event]) => event.eventType === "operator.registered")
      .map(([event]) => event.actor)).toStrictEqual([keyPlain.record!.operatorId]);
  });

  it("a key claiming the body wallet as operatorId still records zero", async () => {
    const registration = await register(keyHeaders(keyClaim));
    expectOperator(registration, ZERO);
  });

  it("a self-link agent proof records its own wallet and authorizes only that wallet to edit", async () => {
    const headers = proof();
    const registration = await register(headers);
    expectOperator(registration, WALLET_A);
    const edit = await app.inject({
      method: "PATCH", url: `/api/onboard/registrations/${registration.id}`, headers,
      payload: { description: "Owner edit" },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(getRepos().registrations.findById(registration.id)?.description).toBe("Owner edit");
    const other = await app.inject({
      method: "PATCH", url: `/api/onboard/registrations/${registration.id}`,
      headers: proof(WALLET_B, keyOther), payload: { description: "Other wallet edit" },
    });
    expect(other.statusCode, other.body).toBe(403);
    expect(other.json()).toStrictEqual({ error: "forbidden", message: "You can only edit your own registration" });
    expect(getRepos().registrations.findById(registration.id)?.description).toBe("Owner edit");
  });

  it("a wallet session key records the SIWE wallet in lowercase", async () => {
    const registration = await register(await makeSessionKey(WALLET_A));
    expectOperator(registration, WALLET_A.toLowerCase());
  });

  it.each(["self-link:device", "siwe"])("a proof from %s records zero", async via => {
    const registration = await register(proof(WALLET_A, keyPlain, { "x-test-proven-wallet-via": via }));
    expectOperator(registration, ZERO);
  });

  it("the admin secret beside a plain key cannot assign the body's wallet", async () => {
    const registration = await register({ ...keyHeaders(keyPlain), "x-admin-key": SECRET });
    expectOperator(registration, ZERO);
  });

  it.each([false, true])("with no operator, proven=%s keeps profile defaults and derives the wallet", async proven => {
    const registration = await register(proven ? proof() : keyHeaders(keyPlain), false);
    expectOperator(registration, proven ? WALLET_A : ZERO, false);
  });
});
