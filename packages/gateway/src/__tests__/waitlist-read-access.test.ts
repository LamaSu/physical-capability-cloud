import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { generateApiKey } from "../auth/api-key-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import * as sc from "../middleware/scope-checker.js";

const ADMIN_TOKEN = "synthetic-waitlist-read-admin-token";
const WALLET = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
const ADMIN_READS = [
  { url: "/api/admin/waitlist", email: "reader@example.com" },
  { url: "/api/admin/beta-apply", email: "beta-reader@example.com" },
] as const;

let tmpDir: string;
let waitlistFile: string;
let waitlist: typeof import("../routes/waitlist.js");
let app: FastifyInstance;
let session: string;
let operatorKey: string;
let adminKey: string;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "waitlist-read-access-"));
  waitlistFile = join(tmpDir, "waitlist.jsonl");
  // The route captures its data directory at import time, before the auth DB uses :memory:.
  vi.stubEnv("PCC_DB_PATH", join(tmpDir, "pcc.sqlite"));
  waitlist = await import("../routes/waitlist.js");
});

function clearFiles() {
  for (const entry of readdirSync(tmpDir)) rmSync(join(tmpDir, entry), { recursive: true, force: true });
}

beforeEach(async () => {
  clearFiles();
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", ADMIN_TOKEN);
  initStore({ seed: true });
  sc.__resetScopeCacheForTests();
  waitlist.__resetBetaSignupLimits();
  session = issueSession();
  operatorKey = issueKey('["operator:basic"]');
  adminKey = issueKey('["admin"]');

  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "synthetic-waitlist-read-cookie-secret" });
  await app.register(apiGate);
  await app.register(sc.scopeChecker);
  await app.register(waitlist.waitlistRoutes);
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
  closeStore();
  sc.__resetScopeCacheForTests();
  waitlist.__resetBetaSignupLimits();
  clearFiles();
  vi.unstubAllEnvs();
});

afterAll(() => {
  closeStore();
  rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function issueSession() {
  const token = randomUUID();
  const createdAt = new Date().toISOString();
  getRepos().sessions.insert({
    id: randomUUID(), walletAddress: WALLET, token, createdAt,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastActiveAt: createdAt,
  });
  return token;
}

function issueKey(scopes: '["operator:basic"]' | '["admin"]') {
  const { rawKey, keyHash, keyPrefix } = generateApiKey();
  getRepos().apiKeys.insert({
    id: randomUUID(), keyHash, keyPrefix, operatorId: WALLET,
    name: "synthetic waitlist reader", description: null, scopes, rateLimit: "1000/hour",
    usageCount: "0", createdAt: new Date().toISOString(), expiresAt: null,
    metadata: null, publicKey: null,
  });
  return rawKey;
}

function controlHeaders() {
  return { authorization: `Bearer ${adminKey}`, "x-admin-token": ADMIN_TOKEN };
}

function expectNoEmail(body: string, email: string) {
  expect(body).not.toContain(email);
  expect(body).not.toContain("@example.com");
}

describe("waitlist admin reads behind the real API gate and scope checker", () => {
  beforeEach(async () => {
    const signup = await app.inject({
      method: "POST", url: "/api/waitlist",
      payload: { email: "reader@example.com", notifyConsent: true, contactConsent: true },
    });
    expect(signup.statusCode).toBe(200);
    const beta = await app.inject({
      method: "POST", url: "/api/beta-apply",
      payload: { name: "Synthetic Reader", email: "beta-reader@example.com", role: "buyer" },
    });
    expect(beta.statusCode).toBe(200);
  });

  it.each(ADMIN_READS)("GET $url refuses anonymous callers without leaking emails", async ({ url, email }) => {
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(401);
    expectNoEmail(response.body, email);
  });

  it.each(ADMIN_READS)("GET $url refuses an admin token without a key or session", async ({ url, email }) => {
    const response = await app.inject({ method: "GET", url, headers: { "x-admin-token": ADMIN_TOKEN } });
    expect(response.statusCode).toBe(401);
    expectNoEmail(response.body, email);
  });

  it.each(ADMIN_READS)("GET $url refuses a wallet session with insufficient_scope", async ({ url, email }) => {
    const response = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${session}` } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("insufficient_scope");
    expectNoEmail(response.body, email);
  });

  for (const withAdminToken of [false, true]) {
    it.each(ADMIN_READS)(`GET $url refuses an operator:basic key ${withAdminToken ? "with" : "without"} the admin token`, async ({ url, email }) => {
      const response = await app.inject({
        method: "GET", url,
        headers: {
          authorization: `Bearer ${operatorKey}`,
          ...(withAdminToken ? { "x-admin-token": ADMIN_TOKEN } : {}),
        },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe("insufficient_scope");
      expectNoEmail(response.body, email);
    });
  }

  for (const token of [undefined, "synthetic-wrong-admin-token"]) {
    it.each(ADMIN_READS)(`GET $url refuses an admin key with ${token === undefined ? "no" : "a wrong"} admin token`, async ({ url, email }) => {
      const response = await app.inject({
        method: "GET", url,
        headers: { authorization: `Bearer ${adminKey}`, ...(token === undefined ? {} : { "x-admin-token": token }) },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe("forbidden");
      expectNoEmail(response.body, email);
    });
  }

  it.each(ADMIN_READS)("GET $url returns the seeded row with both admin credentials", async ({ url, email }) => {
    const response = await app.inject({ method: "GET", url, headers: controlHeaders() });
    expect(response.statusCode).toBe(200);
    const { total, items } = response.json();
    expect(total).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0].email).toBe(email);
  });
});

describe("public waitlist signup and summit visits", () => {
  async function visitSummitTwice() {
    for (let visit = 0; visit < 2; visit++) {
      const response = await app.inject({ method: "GET", url: "/summit" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^text\/html(?:;|$)/);
    }
  }

  it("stores just one new row and triggers no fetches, invitations or completion", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected outbound fetch"));
    expect(readdirSync(tmpDir)).toEqual([]);
    const signup = await app.inject({
      method: "POST", url: "/api/waitlist", payload: { email: "quiet@example.com", notifyConsent: true },
    });
    expect(signup.statusCode).toBe(200);
    expect(signup.json().status).toBe("ok");
    await visitSummitTwice();

    const response = await app.inject({ method: "GET", url: "/api/admin/waitlist", headers: controlHeaders() });
    expect(response.statusCode).toBe(200);
    const { total, items } = response.json();
    expect(total).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ email: "quiet@example.com", status: "new", notifyConsent: true });
    for (const field of ["inviteCode", "invitedAt", "invitationId", "inviteSentAt", "completed", "completedAt"]) {
      expect(items[0][field] ?? null).toBeNull();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(0);
    expect(readdirSync(tmpDir)).toEqual(["waitlist.jsonl"]);
    const lines = readFileSync(waitlistFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ email: "quiet@example.com", status: "new", inviteCode: null, completed: null });
  });

  it("silently drops a filled honeypot and summit visits create nothing", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected outbound fetch"));
    expect(readdirSync(tmpDir)).toEqual([]);
    const signup = await app.inject({
      method: "POST", url: "/api/waitlist",
      payload: { email: "quiet@example.com", notifyConsent: true, website: "x" },
    });
    expect(signup.statusCode).toBe(200);
    expect(signup.json()).toEqual({ status: "ok" });
    await visitSummitTwice();
    const response = await app.inject({ method: "GET", url: "/api/admin/waitlist", headers: controlHeaders() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ total: 0, items: [] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(0);
    expect(existsSync(waitlistFile)).toBe(false);
    expect(readdirSync(tmpDir)).toEqual([]);
  });
});
