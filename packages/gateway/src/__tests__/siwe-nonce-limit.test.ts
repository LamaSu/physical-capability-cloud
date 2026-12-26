/**
 * The first step of a sign-in, GET /api/auth/nonce, is open to anybody and has two limits: nonces per
 * network address per minute (60), and nonces live at once across all callers. A full store gives a newcomer
 * the place of the oldest nonce of the network that holds the most, and an honest sign-in, which takes one
 * nonce, does not notice the limits.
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
  it("a full store gives the newcomer the place of the oldest nonce of the network that holds the most", async () => {
    __resetNonceLimitsForTests({ liveCap: 4 });
    const issued: Array<{ address: string; nonce: string }> = [];
    for (const address of ["198.18.20.1", "198.18.20.1", "198.18.20.1", "198.18.20.2"]) {
      const res = await nonceFrom(address);
      expect(res.statusCode).toBe(200);
      issued.push({ address, nonce: res.json().nonce });
      vi.setSystemTime(Date.now() + 1_000);
    }
    const newcomer = await nonceFrom("198.18.20.4");
    expect(newcomer.statusCode).toBe(200);
    expect(__liveNonceCountForTests()).toBe(4);
    // The busiest network's oldest nonce is gone; every other one still signs in.
    expect((await signInWith(issued[0]!.nonce, "198.18.20.1")).statusCode).toBe(401);
    for (const { nonce, address } of issued.slice(1)) {
      const signedIn = await signInWith(nonce, address);
      expect(signedIn.statusCode, signedIn.body).toBe(200);
    }
    expect((await signInWith(newcomer.json().nonce, "198.18.20.4")).statusCode).toBe(200);
  });

  it("when the newcomer's network holds as many as any other, its own oldest nonce gives the place", async () => {
    __resetNonceLimitsForTests({ liveCap: 2 });
    const theirs = (await nonceFrom("198.18.21.1")).json().nonce;
    vi.setSystemTime(Date.now() + 1_000);
    const mine = (await nonceFrom("198.18.21.2")).json().nonce;
    vi.setSystemTime(Date.now() + 1_000);
    expect((await nonceFrom("198.18.21.2")).statusCode).toBe(200);
    expect(__liveNonceCountForTests()).toBe(2);
    expect((await signInWith(mine, "198.18.21.2")).statusCode).toBe(401);
    expect((await signInWith(theirs, "198.18.21.1")).statusCode).toBe(200);
  });

  it("frees the places of nonces that expired unused", async () => {
    __resetNonceLimitsForTests({ liveCap: 2 });
    await nonceFrom("198.18.22.1");
    await nonceFrom("198.18.22.2");
    vi.setSystemTime(START + 5 * 60_000 + 1);
    expect((await nonceFrom("198.18.22.3")).statusCode).toBe(200);
    expect(__liveNonceCountForTests()).toBe(1);
  });
});

describe("the clock set back", () => {
  it("a time before the window's start begins a new window", async () => {
    vi.setSystemTime(START + 60 * 60_000);
    for (let i = 0; i < 60; i++) await nonceFrom("198.18.23.1");
    expect((await nonceFrom("198.18.23.1")).statusCode).toBe(429);
    vi.setSystemTime(START);
    expect((await nonceFrom("198.18.23.1")).statusCode).toBe(200);
  });
});
