/**
 * The first step of a sign-in, GET /api/auth/nonce, is open to anybody and has two limits: nonces per
 * network address per minute (60), and nonces live at once across all callers. Each limit has its own
 * refusal, and an honest sign-in, which takes one nonce, does not notice them.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { privateKeyToAccount } from "viem/accounts";
import {
  __liveNonceCountForTests, __nonceWindowCountForTests, __nonceWindowSweepsForTests, __resetNonceLimitsForTests, siweAuthPlugin,
} from "../auth/siwe-auth.js";
import { closeStore, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { publicOrigin } from "../services/public-origin.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: function STAND_IN_track() {} }));

// A public test account of the local chain (31337).
const OWNER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const START = Date.parse("2026-01-01T00:00:00.000Z");
let app: FastifyInstance;

const nonceFrom = (remoteAddress: string) => app.inject({ method: "GET", url: "/api/auth/nonce", remoteAddress });

async function signInWith(nonce: string, remoteAddress: string) {
  const { host, origin } = publicOrigin();
  const message = [
    `${host} wants you to sign in with your Ethereum account:`, OWNER.address, "", "Sign in to PCC.", "",
    `URI: ${origin}`, "Version: 1", "Chain ID: 31337", `Nonce: ${nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  return app.inject({
    method: "POST", url: "/api/auth/verify", remoteAddress,
    payload: { message, signature: await OWNER.signMessage({ message }) },
  });
}

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_PUBLIC_URL", "https://capability.network");
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH"]) {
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
  await app.register(cookie, { secret: "TEST_cookie_secret_for_nonce_limits" });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(siweAuthPlugin);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  closeStore();
  __resetNonceLimitsForTests();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  __resetNonceLimitsForTests();
});
afterEach(() => { vi.useRealTimers(); });

describe("nonces per network address", () => {
  it("allows 60 a minute from one address, refuses the 61st by name, and leaves other addresses alone", async () => {
    for (let i = 0; i < 60; i++) {
      const res = await nonceFrom("198.18.10.1");
      expect({ i, status: res.statusCode }).toEqual({ i, status: 200 });
    }
    const refused = await nonceFrom("198.18.10.1");
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("60");
    expect(refused.json()).toEqual({
      error: "nonce_rate_limited",
      message: "Too many sign-in nonces were requested from this network address in the last minute. Try again in a minute.",
    });
    // A refused call issues no nonce.
    expect(__liveNonceCountForTests()).toBe(60);
    expect((await nonceFrom("198.18.10.2")).statusCode).toBe(200);
  });

  it("counts two addresses of one IPv6 /64 as one network, and two /64s apart", async () => {
    for (let i = 0; i < 60; i++) {
      const res = await nonceFrom(`2001:db8:10:1::${(i + 1).toString(16)}`);
      expect({ i, status: res.statusCode }).toEqual({ i, status: 200 });
    }
    const sameNetwork = await nonceFrom("2001:db8:10:1:ffff::99");
    expect(sameNetwork.statusCode).toBe(429);
    expect(sameNetwork.json().error).toBe("nonce_rate_limited");
    expect((await nonceFrom("2001:db8:10:2::1")).statusCode).toBe(200);
  });

  it("opens the address again once its minute has passed", async () => {
    for (let i = 0; i < 60; i++) await nonceFrom("198.18.11.1");
    expect((await nonceFrom("198.18.11.1")).statusCode).toBe(429);
    vi.setSystemTime(START + 60_001);
    expect((await nonceFrom("198.18.11.1")).statusCode).toBe(200);
  });
});

describe("nonces live at once", () => {
  it("refuses a new nonce by name while the cap is full, without dropping a live one", async () => {
    __resetNonceLimitsForTests({ liveCap: 3 });
    const issued: string[] = [];
    for (const address of ["198.18.20.1", "198.18.20.2", "198.18.20.3"]) {
      const res = await nonceFrom(address);
      expect(res.statusCode).toBe(200);
      issued.push(res.json().nonce);
    }
    const full = await nonceFrom("198.18.20.4");
    expect(full.statusCode).toBe(503);
    expect(full.headers["retry-after"]).toBe("5");
    expect(full.json()).toEqual({ error: "nonce_capacity", message: "Too many sign-ins are open at once. Try again in a few seconds." });
    expect(__liveNonceCountForTests()).toBe(3);
    // A live nonce still signs in, and using it frees a place.
    const signedIn = await signInWith(issued[0]!, "198.18.20.1");
    expect(signedIn.statusCode, signedIn.body).toBe(200);
    expect((await nonceFrom("198.18.20.4")).statusCode).toBe(200);
  });

  it("frees the places of nonces that expired unused", async () => {
    __resetNonceLimitsForTests({ liveCap: 2 });
    await nonceFrom("198.18.21.1");
    await nonceFrom("198.18.21.2");
    expect((await nonceFrom("198.18.21.3")).statusCode).toBe(503);
    vi.setSystemTime(START + 5 * 60_000 + 1);
    expect((await nonceFrom("198.18.21.3")).statusCode).toBe(200);
    expect(__liveNonceCountForTests()).toBe(1);
  });
});

describe("the per-address windows", () => {
  it("sweeps expired windows at most once a minute, however many new addresses arrive", async () => {
    __resetNonceLimitsForTests({ liveCap: 3 });
    for (const address of ["198.18.41.1", "198.18.41.2", "198.18.41.3"]) expect((await nonceFrom(address)).statusCode).toBe(200);
    for (let i = 10; i < 40; i++) expect((await nonceFrom(`198.18.41.${i}`)).statusCode).toBe(503);
    expect(__nonceWindowSweepsForTests()).toBe(1);
    // Once the nonces and the windows have expired, the next new address sweeps once more and drops them.
    vi.setSystemTime(START + 5 * 60_000 + 1);
    expect((await nonceFrom("198.18.41.50")).statusCode).toBe(200);
    expect(__nonceWindowSweepsForTests()).toBe(2);
    expect(__nonceWindowCountForTests()).toBe(1);
  });
});

describe("honest use", () => {
  it("a sign-in takes one nonce and succeeds, again and again from one address within the limit", async () => {
    for (let i = 0; i < 5; i++) {
      const nonce = await nonceFrom("198.18.30.1");
      expect(nonce.statusCode).toBe(200);
      const signedIn = await signInWith(nonce.json().nonce, "198.18.30.1");
      expect({ i, status: signedIn.statusCode }).toEqual({ i, status: 200 });
    }
    expect(__liveNonceCountForTests()).toBe(0);
  });

  it("nobody signed in and a signed-in wallet both reach the nonce route, under the same per-address limit", async () => {
    __resetNonceLimitsForTests({ perAddress: 3 });
    const nobody = await nonceFrom("198.18.31.1");
    expect(nobody.statusCode).toBe(200);
    expect(nobody.json().nonce).toMatch(/^[0-9a-f]{32}$/);
    const token = (await signInWith(nobody.json().nonce, "198.18.31.1")).json().token;
    const headers = { authorization: `Bearer ${token}` };
    const withSession = await app.inject({ method: "GET", url: "/api/auth/nonce", remoteAddress: "198.18.31.1", headers });
    expect(withSession.statusCode).toBe(200);
    expect((await nonceFrom("198.18.31.1")).statusCode).toBe(200);
    const refused = await app.inject({ method: "GET", url: "/api/auth/nonce", remoteAddress: "198.18.31.1", headers });
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("nonce_rate_limited");
  });
});
