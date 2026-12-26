/**
 * The routes of routes/onboard.ts (the analysis aside), walked with a stranger's proven wallet
 * and with nobody signed in; the invite check puts only a checked code into the invite
 * service's address; two registrations at once get two ids; a registration that was not
 * stored is not answered as stored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedRegistration, walkApp } from "./helpers/caller-walk.js";
import { onboardRoutes } from "../routes/onboard.js";
import { getRepos } from "../db.js";

const REG = "reg-TEST-owner";
let app: FastifyInstance;
const fetched: string[] = [];
const STAND_IN_fetch = vi.fn(async (url: unknown) => {
  fetched.push(String(url));
  return new Response(JSON.stringify({ TEST_event: true }), { status: 200, headers: { "content-type": "application/json" } });
});

beforeEach(async () => {
  fetched.length = 0;
  vi.stubGlobal("fetch", STAND_IN_fetch);
  app = await walkApp(onboardRoutes);
  seedRegistration(REG, OWNER);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await closeWalkApp(app);
});

describe("onboard routes", () => {
  it("the invite check sends only a code of letters, digits, - and _ to the invite service", async () => {
    for (const code of ["..%2F..%2Fapi%2Fv2%2Fproxy%2Fcredentials", "a%3Fb", "a%23b", "TEST%20code"]) {
      const res = await app.inject({ method: "GET", url: `/api/onboard/check/${code}`, headers: NOBODY });
      expect(res.statusCode, code).toBe(404);
      expect(res.json()).toEqual({ valid: false });
    }
    expect(fetched).toEqual([]);
    const ok = await app.inject({ method: "GET", url: "/api/onboard/check/TEST-code_1", headers: NOBODY });
    expect(ok.statusCode).toBe(200);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.endsWith("/v1/hackathon/invite/TEST-code_1")).toBe(true);
  });

  it("two registrations in the same millisecond get two ids", async () => {
    const STAND_IN_now = () => 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(STAND_IN_now);
    const payload = { name: "TEST_ printer", category: "fdm" };
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/api/onboard/register", headers: PROVEN(STRANGER), payload }),
      app.inject({ method: "POST", url: "/api/onboard/register", headers: PROVEN(STRANGER), payload }),
    ]);
    vi.restoreAllMocks();
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(a.json().registration.id).not.toBe(b.json().registration.id);
    expect(getRepos().registrations.findById(a.json().registration.id)).toBeTruthy();
    expect(getRepos().registrations.findById(b.json().registration.id)).toBeTruthy();
  });

  it("a registration that could not be stored answers 503, never ok", async () => {
    const STAND_IN_failingInsert = (): never => { throw new Error("TEST_ disk full"); };
    vi.spyOn(getRepos().registrations, "insert").mockImplementation(STAND_IN_failingInsert);
    const res = await app.inject({ method: "POST", url: "/api/onboard/register", headers: PROVEN(STRANGER), payload: { name: "TEST_" } });
    vi.restoreAllMocks();
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("registration_not_stored");
  });

  it("a stranger and nobody change nothing on another operator's registration", async () => {
    const writes = [
      { method: "POST" as const, url: `/api/onboard/registrations/${REG}/approve`, payload: {} },
      { method: "POST" as const, url: `/api/onboard/registrations/${REG}/reject`, payload: { reason: "TEST_" } },
      { method: "PATCH" as const, url: `/api/onboard/registrations/${REG}`, payload: { name: "TEST_ renamed" } },
      { method: "DELETE" as const, url: `/api/onboard/registrations/${REG}` },
      { method: "POST" as const, url: `/api/onboard/registrations/${REG}/activate`, payload: {} },
      { method: "POST" as const, url: `/api/onboard/registrations/${REG}/prove`, payload: {} },
    ];
    for (const headers of [NOBODY, PROVEN(STRANGER)]) {
      for (const r of writes) {
        const res = await app.inject({ ...r, headers });
        expect(res.statusCode, `${r.method} ${r.url}`).toBeGreaterThanOrEqual(400);
      }
      for (const url of ["/api/onboard/registrations", `/api/onboard/registrations/${REG}`]) {
        const res = await app.inject({ method: "GET", url, headers });
        expect(res.statusCode, url).toBeLessThan(500);
      }
    }
    const row = getRepos().registrations.findById(REG);
    expect(row?.name).toBe("TEST_ machine");
    expect(row?.status).toBe("submitted");
    const status = await app.inject({ method: "GET", url: "/api/onboard/status", headers: NOBODY });
    expect(status.statusCode).toBe(401);
  });
});
