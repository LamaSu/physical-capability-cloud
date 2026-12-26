/**
 * The escrow list refuses a key that proves no wallet in words about escrows, without internal names.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { CLAIMED, OWNER, PROVEN, closeWalkApp, walkApp } from "./helpers/caller-walk.js";
import { escrowRoutes } from "../routes/escrow.js";

let app: FastifyInstance;
beforeEach(async () => { app = await walkApp(escrowRoutes); });
afterEach(async () => { await closeWalkApp(app); });

describe("GET /api/escrow with a key that proves no wallet", () => {
  it("is 403 identity_unverified whose words name escrows and no internal name", async () => {
    const res = await app.inject({ method: "GET", url: "/api/escrow", headers: CLAIMED(OWNER) });
    expect(res.statusCode, res.body).toBe(403);
    const body = res.json();
    expect(body.error).toBe("identity_unverified");
    expect(body.message).toMatch(/^Escrows are shown only to a proven identity/);
    expect(body.message).not.toContain("A job's records");
    expect(body.message).not.toContain("WP-A");
    expect(res.body).not.toContain(OWNER);
  });

  it("a proven wallet still reads the list", async () => {
    const res = await app.inject({ method: "GET", url: "/api/escrow", headers: PROVEN(OWNER) });
    expect(res.statusCode, res.body).toBe(200);
  });
});
