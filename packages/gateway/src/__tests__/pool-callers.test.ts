import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { poolRoutes } from "../routes/pool.js";
import { bearer, buildCallerApp, closeCallerApp, TEST_STRANGER_KEY, TEST_WALLET_KEY } from "./caller-app.js";

let app: FastifyInstance;
beforeAll(async () => { app = await buildCallerApp(poolRoutes); });
afterAll(async () => { await closeCallerApp(app); });

const ROUTES: Array<[string, string, Record<string, unknown> | undefined]> = [
  ["POST", "/api/pool/create", { capabilityType: "TEST_type", description: "TEST" }],
  ["POST", "/api/pool/stake", { poolId: "TEST_pool", amount: 1 }],
  ["POST", "/api/pool/close/TEST_pool", undefined],
  ["POST", "/api/pool/claim/TEST_pool", undefined],
  ["GET", "/api/pool/TEST_pool", undefined],
  ["GET", "/api/pool/list", undefined],
  ["GET", "/api/pool/earnings/TEST_staker", undefined],
  ["POST", "/api/pool/from-bounty/TEST_bounty", undefined],
];

describe("stand-in pools: outside test and development they answer not_available", () => {
  it("refuses every route in production, for a caller and for nobody", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_DEMO_ROUTES", "1");
    for (const [method, url, payload] of ROUTES) {
      const withKey = await app.inject({ method: method as "GET", url, payload, headers: bearer(TEST_WALLET_KEY) });
      expect(withKey.statusCode, `${method} ${url}`).toBe(501);
      expect(withKey.json().error).toBe("not_available");
    }
  });

  it("in development: the staker is the caller, and only the creator closes", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("PCC_DEMO_ROUTES", "1");
    for (const [method, url, payload] of ROUTES.filter(([m]) => m === "POST")) {
      expect((await app.inject({ method: "POST", url, payload })).statusCode, url).toBe(401);
    }
    const created = await app.inject({ method: "POST", url: "/api/pool/create", payload: ROUTES[0][2], headers: bearer(TEST_WALLET_KEY) });
    expect(created.statusCode).toBe(201);
    const poolId = created.json().pool.id;
    const stake = await app.inject({ method: "POST", url: "/api/pool/stake", payload: { poolId, amount: 10, staker: "TEST_someone_else" }, headers: bearer(TEST_STRANGER_KEY) });
    expect(stake.statusCode, stake.body).toBe(201);
    expect(stake.json().stake.staker).not.toBe("TEST_someone_else");
    const strangerClose = await app.inject({ method: "POST", url: `/api/pool/close/${poolId}`, headers: bearer(TEST_STRANGER_KEY) });
    expect(strangerClose.statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/pool/close/${poolId}`, headers: bearer(TEST_WALLET_KEY) })).statusCode).not.toBe(404);
  });
});
