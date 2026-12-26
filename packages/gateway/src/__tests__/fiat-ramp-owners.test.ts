/**
 * routes/fiat-ramp.ts: a ramp session is listed to the caller who made it, and the administrator
 * sees all; a spending permission is given or taken back only for a wallet the caller proved or
 * made here. Every route of the file is then walked with a stranger's proven wallet and with
 * nobody signed in: none of them shows the owner's session or permission, or revokes it. The
 * provider clients keep sessions for the life of the process, so each test looks for its own ids.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, walkApp } from "./helpers/caller-walk.js";
import { fiatRampRoutes } from "../routes/fiat-ramp.js";

const SPENDER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
let app: FastifyInstance;
const routes: Array<{ method: string; url: string }> = [];

beforeEach(async () => {
  // Every provider in its mock mode; nothing leaves this process.
  for (const k of ["STRIPE_SECRET_KEY", "YELLOWCARD_API_KEY", "WISE_API_TOKEN", "CDP_API_KEY_ID", "COINBASE_APP_ID", "PCC_LEGACY_FIAT_WEBHOOKS"]) vi.stubEnv(k, "");
  vi.stubGlobal("fetch", () => Promise.reject(new Error("STAND_IN_fetch: offline")));
  routes.length = 0;
  app = await walkApp(async (a) => {
    a.addHook("onRoute", (r) => { for (const m of [r.method].flat()) if (m !== "HEAD") routes.push({ method: m, url: r.url }); });
    await a.register(fiatRampRoutes);
  });
});
afterEach(async () => {
  await closeWalkApp(app);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function ownerSession(): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/stripe/onramp", headers: PROVEN(OWNER), payload: { walletAddress: OWNER, sourceAmount: "TEST_10" } });
  expect(res.statusCode, res.body).toBe(200);
  return `stripe_${res.json().session.id}`;
}
async function madeWallet(headers: Record<string, string>): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/cdp/wallet", headers });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().walletAddress;
}
const issue = (walletAddress: string, headers: Record<string, string>) =>
  app.inject({ method: "POST", url: "/api/fiat-ramp/cdp/spend-permission", headers, payload: { walletAddress, spender: SPENDER, allowanceUSDC: 1 } });
const revoke = (id: string, headers: Record<string, string>) =>
  app.inject({ method: "DELETE", url: `/api/fiat-ramp/cdp/spend-permission/${id}`, headers });
const listed = async (headers: Record<string, string>) => {
  const res = await app.inject({ method: "GET", url: "/api/fiat-ramp/sessions", headers });
  return { status: res.statusCode, ids: res.statusCode === 200 ? res.json().sessions.map((s: { id: string }) => s.id) : [] };
};

describe("fiat-ramp sessions belong to the caller who made them", () => {
  it("the maker sees its session, a stranger's wallet and a key that only names the maker do not, and the admin sees it", async () => {
    const id = await ownerSession();
    expect((await listed(PROVEN(OWNER))).ids).toContain(id);
    expect((await listed(PROVEN(STRANGER))).ids).not.toContain(id);
    expect((await listed(CLAIMED(OWNER))).ids).not.toContain(id);
    expect((await listed(ADMIN)).ids).toContain(id);
  });

  it("the same proven wallet sees its sessions through another key; nobody signed in is 401", async () => {
    const id = await ownerSession();
    const otherKey = { ...PROVEN(OWNER), "x-test-api-key": "TEST_key_second" };
    expect((await listed(otherKey)).ids).toContain(id);
    expect((await listed(NOBODY)).status).toBe(401);
  });

  it("a session made by a key without a proven wallet is that key's, not the wallet it names", async () => {
    const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/stripe/onramp", headers: CLAIMED(OWNER), payload: { walletAddress: OWNER } });
    const id = `stripe_${res.json().session.id}`;
    expect((await listed(CLAIMED(OWNER))).ids).toContain(id);
    expect((await listed(PROVEN(OWNER))).ids).not.toContain(id);
  });

  it("a session made with nobody signed in has no maker and is listed to the admin alone", async () => {
    const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/stripe/onramp", headers: NOBODY, payload: { walletAddress: OWNER } });
    expect(res.statusCode, res.body).toBe(200);
    const id = `stripe_${res.json().session.id}`;
    for (const headers of [PROVEN(OWNER), PROVEN(STRANGER), CLAIMED(OWNER), CLAIMED(STRANGER)]) {
      expect((await listed(headers)).ids).not.toContain(id);
    }
    expect((await listed(ADMIN)).ids).toContain(id);
  });
});

describe("a spending permission is given or taken back only for a wallet the caller proved or made here", () => {
  it("the maker of a wallet issues and revokes; a stranger gets the answer of a wallet and a permission that do not exist", async () => {
    const wallet = await madeWallet(PROVEN(OWNER));
    const unknownWallet = await issue("0x90f79bf6eb2c4f870365e785982e1f101e93b906", PROVEN(STRANGER));
    expect(unknownWallet.statusCode).toBe(404);

    const foreign = await issue(wallet, PROVEN(STRANGER));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(unknownWallet.json());
    expect((await issue(wallet, CLAIMED(OWNER))).json()).toEqual(unknownWallet.json());

    const given = await issue(wallet, PROVEN(OWNER));
    expect(given.statusCode, given.body).toBe(200);
    const permissionId = given.json().permissionId;

    const missing = await revoke("TEST-permission-none", PROVEN(STRANGER));
    expect(missing.statusCode).toBe(404);
    const foreignRevoke = await revoke(permissionId, PROVEN(STRANGER));
    expect(foreignRevoke.statusCode).toBe(404);
    expect(foreignRevoke.json()).toEqual(missing.json());

    const taken = await revoke(permissionId, PROVEN(OWNER));
    expect(taken.statusCode).toBe(200);
    expect(taken.json()).toEqual({ permissionId, revoked: true });
  });

  it("a caller's own proven wallet is its own; the admin may act on any wallet; nobody is 401", async () => {
    const own = await issue(OWNER, PROVEN(OWNER));
    expect(own.statusCode, own.body).toBe(200);
    expect((await issue(STRANGER, PROVEN(OWNER))).statusCode).toBe(404);
    expect((await issue(STRANGER, ADMIN)).statusCode).toBe(200);
    expect((await issue(OWNER, NOBODY)).statusCode).toBe(401);
    expect((await revoke(own.json().permissionId, NOBODY)).statusCode).toBe(401);
  });

  it("a wallet made by nobody signed in is no one's: only the admin issues for it", async () => {
    const wallet = await madeWallet(NOBODY);
    expect((await issue(wallet, PROVEN(STRANGER))).statusCode).toBe(404);
    expect((await issue(wallet, ADMIN)).statusCode).toBe(200);
  });
});

describe("every fiat-ramp route, walked with a stranger's wallet and with nobody signed in", () => {
  it("shows neither the owner's session nor its permission, and revokes nothing", async () => {
    const sessionId = await ownerSession();
    const wallet = await madeWallet(PROVEN(OWNER));
    const permissionId = (await issue(wallet, PROVEN(OWNER))).json().permissionId as string;
    expect(routes.length).toBeGreaterThan(15);

    const fill = (url: string) => url.replace(":id", permissionId).replace(":address", wallet).replace(":userId", OWNER);
    const body = { walletAddress: wallet, spender: SPENDER, allowanceUSDC: 1, amountUsd: 1, address: wallet, amount: 1 };
    for (const headers of [PROVEN(STRANGER), NOBODY]) {
      for (const r of routes) {
        const res = await app.inject({ method: r.method as "GET", url: fill(r.url), headers, ...(r.method === "GET" || r.method === "DELETE" ? {} : { payload: body }) });
        expect(res.body, `${r.method} ${r.url}`).not.toContain(sessionId);
        expect(res.body, `${r.method} ${r.url}`).not.toContain(permissionId);
      }
    }
    // The owner's permission is still in force: its revoke answers for it now.
    expect((await revoke(permissionId, PROVEN(OWNER))).json()).toEqual({ permissionId, revoked: true });
    // And the owner still sees its session.
    expect((await listed(PROVEN(OWNER))).ids).toContain(sessionId);
  });
});
