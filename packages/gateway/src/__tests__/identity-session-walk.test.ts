/**
 * Every route of routes/identity-session.ts, walked with the issuing caller, a stranger's proven
 * wallet and nobody signed in. The routes are a stand-in and say so; production refuses them.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, walkApp } from "./helpers/caller-walk.js";
import { identitySessionRoutes } from "../routes/identity-session.js";

let app: FastifyInstance;
const savedNodeEnv = process.env.NODE_ENV;

beforeEach(async () => { app = await walkApp(identitySessionRoutes); });
afterEach(async () => {
  process.env.NODE_ENV = savedNodeEnv;
  await closeWalkApp(app);
});

const issue = (headers: Record<string, string>) =>
  app.inject({ method: "POST", url: "/api/identity/session", headers, payload: { principalAgentId: "TEST_agent" } });

describe("identity-session is a stand-in whose sessions only their issuer ends", () => {
  it("says it is a stand-in", async () => {
    const res = await issue(PROVEN(OWNER));
    expect(res.statusCode).toBe(200);
    expect(res.json().standIn).toBe(true);
    expect(res.json().notice).toMatch(/Stand-in/);
  });

  it("only the issuer revokes; a stranger gets the answer of a session never issued", async () => {
    const sessionId = (await issue(PROVEN(OWNER))).json().sessionKey.sessionId;
    const foreign = await app.inject({ method: "POST", url: "/api/identity/session/revoke", headers: PROVEN(STRANGER), payload: { sessionId } });
    const unknown = await app.inject({ method: "POST", url: "/api/identity/session/revoke", headers: PROVEN(STRANGER), payload: { sessionId: "TEST-none" } });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(unknown.json());
    const nobody = await app.inject({ method: "POST", url: "/api/identity/session/revoke", headers: NOBODY, payload: { sessionId } });
    expect(nobody.statusCode).toBe(401);
    const own = await app.inject({ method: "POST", url: "/api/identity/session/revoke", headers: PROVEN(OWNER), payload: { sessionId } });
    expect(own.json().revoked).toBe(true);
  });

  it("nobody signed in is issued nothing", async () => {
    expect((await issue(NOBODY)).statusCode).toBe(401);
  });

  it("every route answers 501 in production", async () => {
    process.env.NODE_ENV = "production";
    for (const r of [
      { url: "/api/identity/session", payload: { principalAgentId: "TEST_agent" } },
      { url: "/api/identity/session/verify", payload: { event: {}, action: "evidence_submit" } },
      { url: "/api/identity/session/revoke", payload: { sessionId: "TEST-none" } },
    ]) {
      for (const headers of [PROVEN(OWNER), PROVEN(STRANGER), NOBODY]) {
        const res = await app.inject({ method: "POST", ...r, headers });
        expect(res.statusCode, r.url).toBe(501);
      }
    }
  });
});
