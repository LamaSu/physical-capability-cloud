/**
 * The right to settle, end to end: the real apiGate, scope checker, sign-in and provisioning on an
 * in-memory store. Escrow and money-ramp writes need the settlement scope or admin; only a key made by
 * POST /api/auth/provision for a wallet the call proved, and that stands on PCC_SETTLEMENT_OPERATORS,
 * holds settlement. The money and machine routes are STAND_IN_ handlers that record being reached.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { privateKeyToAccount } from "viem/accounts";
import { generateApiKey, PROVEN_AT_MINT } from "../auth/api-key-auth.js";
import { siweAuthPlugin } from "../auth/siwe-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker, SELF_SERVICE_KEY_SCOPES } from "../middleware/scope-checker.js";
import { provisionRoutes } from "../routes/provision.js";
import { publicOrigin } from "../services/public-origin.js";
import { SCOPE_COVERED_ROUTES } from "./helpers/scope-covered-routes.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: function STAND_IN_track() {} }));
vi.mock("../middleware/security-hardening.js", () => ({
  canProvision: function STAND_IN_canProvision() { return true; },
  canSiweVerify: function STAND_IN_canSiweVerify() { return true; },
}));

// Public test accounts of the local chain (31337).
const OWNER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const STRANGER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const SECOND = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

// Every escrow and money-ramp write the gateway registers, from the scope-covered table.
const MONEY_WRITES = SCOPE_COVERED_ROUTES.filter((route) =>
  route.class === "money-write" && /^\/api\/(escrow|fiat-ramp)\//.test(route.path));
const MONEY_MOVES = MONEY_WRITES.filter((route) => route.method !== "DELETE");
const MONEY_DELETES = MONEY_WRITES.filter((route) => route.method === "DELETE");
// What the owner's machines call with their keys: heartbeats, announcements, polls, claims and results.
const MACHINE_ROUTES = [
  { method: "POST", path: "/api/kernels/:kernelId/heartbeat", url: "/api/kernels/TEST_kernel/heartbeat" },
  { method: "POST", path: "/api/operator/heartbeat", url: "/api/operator/heartbeat" },
  { method: "POST", path: "/api/dht/announce", url: "/api/dht/announce" },
  { method: "GET", path: "/api/job-offers/:id", url: "/api/job-offers/TEST_offer" },
  { method: "POST", path: "/api/job-offers/:id/claim", url: "/api/job-offers/TEST_offer/claim" },
  { method: "POST", path: "/api/job-offers/:id/heartbeat", url: "/api/job-offers/TEST_offer/heartbeat" },
  { method: "POST", path: "/api/operator/evidence", url: "/api/operator/evidence" },
  { method: "POST", path: "/api/operator/job-status", url: "/api/operator/job-status" },
  { method: "POST", path: "/api/operator/jobs/:jobId/receipt", url: "/api/operator/jobs/TEST_job/receipt" },
  { method: "PUT", path: "/api/jobs/:jobId/complete", url: "/api/jobs/TEST_job/complete" },
] as const;
const OPERATOR_ONLY = { method: "POST", path: "/api/kernels/register", url: "/api/kernels/register" } as const;
const MONEY_READ = { method: "GET", path: "/api/escrow", url: "/api/escrow" } as const;
// What a self-service key uses to set up a shop: kernel registration, a capability, a negotiation.
const SHOP_ROUTES = [
  OPERATOR_ONLY,
  { method: "POST", path: "/api/capabilities", url: "/api/capabilities" },
  { method: "POST", path: "/api/negotiate/session", url: "/api/negotiate/session" },
] as const;

// Every way a key's scopes are stored today, old keys included. A key holding settlement is made for a
// proven wallet on PCC_SETTLEMENT_OPERATORS (proven), as provisioning makes it.
const KEY_KINDS: ReadonlyArray<{ label: string; stored: string; settles: boolean; deletes: boolean; proven?: true }> = [
  { label: "[\"*\"]", stored: JSON.stringify(["*"]), settles: false, deletes: false },
  { label: "\"*\" as plain text", stored: "*", settles: false, deletes: false },
  { label: "\"operator,*\" as plain text", stored: "operator,*", settles: false, deletes: false },
  { label: "[\"*\",\"operator\"]", stored: JSON.stringify(["*", "operator"]), settles: false, deletes: false },
  { label: "[] (before scopes)", stored: JSON.stringify([]), settles: false, deletes: false },
  { label: "malformed", stored: '{"scopes":true}', settles: false, deletes: false },
  { label: "[\"operator\"]", stored: JSON.stringify(["operator"]), settles: false, deletes: false },
  { label: "[\"operator\",\"requestor\",\"agent\"]", stored: JSON.stringify(["operator", "requestor", "agent"]), settles: false, deletes: false },
  { label: "[\"operator:basic\"]", stored: JSON.stringify([...SELF_SERVICE_KEY_SCOPES]), settles: false, deletes: false },
  { label: "[\"requestor\"]", stored: JSON.stringify(["requestor"]), settles: false, deletes: false },
  { label: "[\"agent\"]", stored: JSON.stringify(["agent"]), settles: false, deletes: false },
  { label: "[\"verifier\"]", stored: JSON.stringify(["verifier"]), settles: false, deletes: false },
  { label: "[\"template_author\"]", stored: JSON.stringify(["template_author"]), settles: false, deletes: false },
  { label: "[\"auditor\"]", stored: JSON.stringify(["auditor"]), settles: false, deletes: false },
  { label: "contributor", stored: JSON.stringify(["contributor:read", "contributor:write", "schedule:read", "schedule:publish"]), settles: false, deletes: false },
  { label: "[\"wallet-session\"]", stored: JSON.stringify(["wallet-session"]), settles: false, deletes: false },
  { label: "[\"settlement\"]", stored: JSON.stringify(["settlement"]), settles: true, deletes: false, proven: true },
  { label: "[\"operator:basic\",\"settlement\"]", stored: JSON.stringify([...SELF_SERVICE_KEY_SCOPES, "settlement"]), settles: true, deletes: false, proven: true },
  { label: "[\"*\",\"settlement\"]", stored: JSON.stringify(["*", "settlement"]), settles: true, deletes: false, proven: true },
  { label: "[\"admin\"]", stored: JSON.stringify(["admin"]), settles: true, deletes: true },
  { label: "[\"operator\",\"admin\"]", stored: JSON.stringify(["operator", "admin"]), settles: true, deletes: true },
];

let app: FastifyInstance;
const reached: string[] = [];

function storedKey(stored: string, operatorId = `TEST_operator_${randomUUID()}`, metadata: string | null = null): string {
  const key = generateApiKey();
  getRepos().apiKeys.insert({
    id: randomUUID(), keyHash: key.keyHash, keyPrefix: key.keyPrefix, operatorId, name: "TEST_key", description: null,
    scopes: stored, rateLimit: "1000/hour", usageCount: "0", createdAt: new Date().toISOString(), expiresAt: null,
    metadata, publicKey: null,
  });
  return key.rawKey;
}

/** A key as provisioning makes it for OWNER after a wallet sign-in. */
function provenOwnerKey(stored: string): string {
  return storedKey(stored, OWNER.address.toLowerCase(), JSON.stringify({ identityProof: PROVEN_AT_MINT }));
}

async function signIn(account = OWNER): Promise<string> {
  const { host, origin } = publicOrigin();
  const nonce = await app.inject({ method: "GET", url: "/api/auth/nonce" });
  expect(nonce.statusCode, nonce.body).toBe(200);
  const message = [
    `${host} wants you to sign in with your Ethereum account:`, account.address, "", "Sign in to PCC.", "",
    `URI: ${origin}`, "Version: 1", "Chain ID: 31337", `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  const verified = await app.inject({
    method: "POST", url: "/api/auth/verify", payload: { message, signature: await account.signMessage({ message }) },
  });
  expect(verified.statusCode, verified.body).toBe(200);
  return verified.json<{ token: string }>().token;
}

async function provision(payload: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "POST", url: "/api/auth/provision", headers, payload });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ api_key: string; key_id: string; scopes: string[]; settlement: { granted: boolean; reason?: string } }>();
}

async function call(route: { method: string; url: string }, headers: Record<string, string>) {
  return app.inject({ method: route.method as "POST", url: route.url, headers, payload: {} });
}

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_PUBLIC_URL", "https://capability.network");
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_ADMIN_KEY", "PCC_GATEWAY_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY",
    "PCC_WILDCARD_KEY_MIGRATION", "PCC_SETTLEMENT_OPERATORS"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "TEST_cookie_secret_for_settlement_scope" });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(siweAuthPlugin);
  await app.register(provisionRoutes);
  for (const route of [...MONEY_WRITES, ...MACHINE_ROUTES, ...SHOP_ROUTES, MONEY_READ]) {
    const id = `${route.method} ${route.path}`;
    app.route({ method: route.method, url: route.path, handler: async function STAND_IN_reached() { reached.push(id); return { reached: true }; } });
  }
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  closeStore();
  __resetScopeCacheForTests();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  reached.length = 0;
  delete process.env.PCC_SETTLEMENT_OPERATORS;
  // Each test mints its own keys; an operator may hold five live keys at once.
  for (const account of [OWNER, STRANGER, SECOND]) {
    for (const id of [account.address, account.address.toLowerCase()]) {
      for (const key of getRepos().apiKeys.findByOperator(id)) if (!key.revokedAt) getRepos().apiKeys.revoke(key.id);
    }
  }
});
afterEach(() => { delete process.env.PCC_SETTLEMENT_OPERATORS; });

describe("escrow and money-ramp writes need the settlement scope or the administrator", () => {
  it("covers every escrow and money-ramp write in the scope-covered table", () => {
    expect(MONEY_MOVES.length).toBe(20);
    expect(MONEY_DELETES.map((route) => route.path)).toEqual(["/api/fiat-ramp/cdp/spend-permission/:id"]);
  });

  it.each(KEY_KINDS)("a key stored as $label: money writes, deletes, machine routes and the money read", async (kind) => {
    if (kind.proven) process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const headers = bearer(kind.proven ? provenOwnerKey(kind.stored) : storedKey(kind.stored));
    for (const route of MONEY_MOVES) {
      const res = await call(route, headers);
      expect({ route: route.path, status: res.statusCode }).toEqual({ route: route.path, status: kind.settles ? 200 : 403 });
      if (!kind.settles) {
        expect(res.json()).toMatchObject({ error: "insufficient_scope" });
        expect(res.json().reached).toBeUndefined();
      }
    }
    for (const route of MONEY_DELETES) {
      const res = await call(route, headers);
      expect({ route: route.path, status: res.statusCode }).toEqual({ route: route.path, status: kind.deletes ? 200 : 403 });
    }
    if (kind.stored.includes("*")) {
      // A machine's old key keeps every route that moves no money.
      for (const route of [...MACHINE_ROUTES, OPERATOR_ONLY, MONEY_READ]) {
        const res = await call(route, headers);
        expect({ route: route.path, status: res.statusCode }).toEqual({ route: route.path, status: 200 });
      }
    }
  });

  it("a \"*\" key is refused at a money write by name, and told what it lacks", async () => {
    const res = await call(MONEY_MOVES[0]!, bearer(storedKey(JSON.stringify(["*"]))));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: "insufficient_scope", reason: "wildcard_not_settlement", required_scopes: ["settlement", "admin"], caller_scopes: ["*"],
    });
  });

  it("settlement opens no operator route and no machine route", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const headers = bearer(provenOwnerKey(JSON.stringify(["settlement"])));
    expect((await call(MONEY_MOVES[0]!, headers)).statusCode).toBe(200);
    for (const route of [OPERATOR_ONLY, ...MACHINE_ROUTES]) {
      const res = await call(route, headers);
      expect({ route: route.path, status: res.statusCode }).toEqual({ route: route.path, status: 403 });
    }
  });
});

describe("only a key made for a proven wallet on PCC_SETTLEMENT_OPERATORS receives settlement", () => {
  it("without the setting nobody receives it, a proven wallet included", async () => {
    const minted = await provision({ walletAddress: OWNER.address }, bearer(await signIn(OWNER)));
    expect(minted.scopes).toEqual([...SELF_SERVICE_KEY_SCOPES]);
    expect(minted.settlement).toEqual({ granted: false, reason: "setting_unset" });
    expect((await call(MONEY_MOVES[0]!, bearer(minted.api_key))).statusCode).toBe(403);
  });

  it("an empty setting, or one of separators only, grants nothing", async () => {
    for (const value of ["", " , ,"]) {
      process.env.PCC_SETTLEMENT_OPERATORS = value;
      const minted = await provision({ walletAddress: OWNER.address }, bearer(await signIn(OWNER)));
      expect({ value, scopes: minted.scopes, settlement: minted.settlement })
        .toEqual({ value, scopes: [...SELF_SERVICE_KEY_SCOPES], settlement: { granted: false, reason: "setting_unset" } });
    }
  });

  it("a proven wallet on the list receives settlement, matched without regard to letter case or spaces", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = ` ${SECOND.address} , ${OWNER.address.toLowerCase()} `;
    const minted = await provision({ walletAddress: OWNER.address }, bearer(await signIn(OWNER)));
    expect(minted.scopes).toEqual([...SELF_SERVICE_KEY_SCOPES, "settlement"]);
    expect(minted.settlement).toEqual({ granted: true });
    for (const route of MONEY_MOVES) {
      expect({ route: route.path, status: (await call(route, bearer(minted.api_key))).statusCode }).toEqual({ route: route.path, status: 200 });
    }
    expect((await call(MONEY_DELETES[0]!, bearer(minted.api_key))).statusCode).toBe(403);
    expect(getRepos().apiKeys.findById(minted.key_id)!.scopes).toBe(JSON.stringify([...SELF_SERVICE_KEY_SCOPES, "settlement"]));
  });

  it("a session key of a listed wallet holds the self-service scope only", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const sessionKey = await app.inject({ method: "POST", url: "/api/auth/session-key", headers: bearer(await signIn(OWNER)) });
    expect(sessionKey.statusCode, sessionKey.body).toBe(201);
    expect(sessionKey.json().scopes).toEqual([...SELF_SERVICE_KEY_SCOPES]);
    expect((await call(MONEY_MOVES[0]!, bearer(sessionKey.json().api_key))).statusCode).toBe(403);
  });

  it("a proven wallet that is not on the list does not receive it", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const minted = await provision({ walletAddress: STRANGER.address }, bearer(await signIn(STRANGER)));
    expect(minted.scopes).toEqual([...SELF_SERVICE_KEY_SCOPES]);
    expect(minted.settlement).toEqual({ granted: false, reason: "wallet_not_listed" });
  });

  it("a setting with an entry that is not an address grants nobody settlement", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = `${OWNER.address},TEST_not_an_address`;
    const minted = await provision({ walletAddress: OWNER.address }, bearer(await signIn(OWNER)));
    expect(minted.scopes).toEqual([...SELF_SERVICE_KEY_SCOPES]);
    expect(minted.settlement).toEqual({ granted: false, reason: "setting_malformed" });
  });

  it("a listed wallet that is only named, by nobody or by a stranger's session, never receives it", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const named = await provision({ walletAddress: OWNER.address });
    const strangerNamed = await provision({ walletAddress: OWNER.address }, bearer(await signIn(STRANGER)));
    for (const minted of [named, strangerNamed]) {
      expect(minted.scopes).toEqual([...SELF_SERVICE_KEY_SCOPES]);
      expect(minted.settlement).toEqual({ granted: false, reason: "wallet_not_proven" });
      expect((await call(MONEY_MOVES[0]!, bearer(minted.api_key))).statusCode).toBe(403);
    }
  });

  it("an e-mail key and a proven wallet's key without settlement set up a shop, and are refused at money writes", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = SECOND.address;
    const emailKey = await provision({ email: "TEST_shop@example.com" });
    const walletKey = await provision({ walletAddress: OWNER.address }, bearer(await signIn(OWNER)));
    for (const [who, minted] of [["e-mail key", emailKey], ["proven wallet key", walletKey]] as const) {
      expect({ who, scopes: minted.scopes }).toEqual({ who, scopes: [...SELF_SERVICE_KEY_SCOPES] });
      for (const route of SHOP_ROUTES) {
        const res = await call(route, bearer(minted.api_key));
        expect({ who, route: route.path, status: res.statusCode }).toEqual({ who, route: route.path, status: 200 });
      }
      for (const route of MONEY_MOVES) {
        const res = await call(route, bearer(minted.api_key));
        expect({ who, route: route.path, status: res.statusCode }).toEqual({ who, route: route.path, status: 403 });
      }
    }
  });

  it("an e-mail sign-up never receives it, whatever the setting lists", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const minted = await provision({ email: "TEST_signup@example.com" }, bearer(await signIn(OWNER)));
    expect(minted.scopes).toEqual([...SELF_SERVICE_KEY_SCOPES]);
    expect(minted.settlement).toEqual({ granted: false, reason: "wallet_not_proven" });
  });

  it("a listed wallet's session alone carries no scope and is refused at every money write", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const headers = bearer(await signIn(OWNER));
    for (const route of MONEY_WRITES) {
      const res = await call(route, headers);
      expect({ route: route.path, status: res.statusCode }).toEqual({ route: route.path, status: 403 });
    }
    expect(reached).toEqual([]);
  });
});

describe("the right to settle holds only while the key's proven wallet stands on PCC_SETTLEMENT_OPERATORS", () => {
  it("a key that received settlement is refused at money writes once its wallet leaves the list or the setting is cleared", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const minted = await provision({ walletAddress: OWNER.address }, bearer(await signIn(OWNER)));
    expect(minted.settlement).toEqual({ granted: true });
    const headers = bearer(minted.api_key);
    expect((await call(MONEY_MOVES[0]!, headers)).statusCode).toBe(200);
    for (const value of [SECOND.address, "", `${OWNER.address},TEST_not_an_address`]) {
      process.env.PCC_SETTLEMENT_OPERATORS = value;
      for (const route of MONEY_MOVES) {
        const res = await call(route, headers);
        expect({ value, route: route.path, status: res.statusCode }).toEqual({ value, route: route.path, status: 403 });
        expect(res.json()).toMatchObject({ error: "insufficient_scope", required_scopes: ["settlement", "admin"] });
      }
    }
    delete process.env.PCC_SETTLEMENT_OPERATORS;
    expect((await call(MONEY_MOVES[0]!, headers)).statusCode).toBe(403);
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    expect((await call(MONEY_MOVES[0]!, headers)).statusCode).toBe(200);
  });

  it("a stored settlement scope on a key whose wallet was only named, or that names no wallet, opens no money write", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    for (const operatorId of [OWNER.address, OWNER.address.toLowerCase(), "TEST_operator_named"]) {
      const res = await call(MONEY_MOVES[0]!, bearer(storedKey(JSON.stringify([...SELF_SERVICE_KEY_SCOPES, "settlement"]), operatorId)));
      expect({ operatorId, status: res.statusCode }).toEqual({ operatorId, status: 403 });
    }
    expect(reached).toEqual([]);
  });
});

describe("every escrow and money-ramp write, walked with a stranger's wallet and with nobody signed in", () => {
  it("a stranger's session and a stranger's own key are refused; nobody signed in gets 401; nothing is reached", async () => {
    process.env.PCC_SETTLEMENT_OPERATORS = OWNER.address;
    const strangerSession = bearer(await signIn(STRANGER));
    const strangerKey = bearer((await provision({ walletAddress: STRANGER.address }, strangerSession)).api_key);
    for (const route of MONEY_WRITES) {
      for (const [who, headers] of [["stranger session", strangerSession], ["stranger key", strangerKey]] as const) {
        const res = await call(route, headers);
        expect({ who, route: route.path, status: res.statusCode }).toEqual({ who, route: route.path, status: 403 });
      }
      const nobody = await call(route, {});
      expect({ route: route.path, status: nobody.statusCode }).toEqual({ route: route.path, status: 401 });
    }
    expect(reached).toEqual([]);
  });
});
