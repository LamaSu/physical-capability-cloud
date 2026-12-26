/**
 * Money-path authorization tests for the scope-checker middleware.
 *
 * Context (coord #615): scope enforcement on the money path was ABSENT, not
 * weak. Three independent defects compounded:
 *
 *   1. `routes/provision.ts` mints every self-service key with scopes:["*"],
 *      and the wildcard short-circuits all rule matching.
 *   2. `scope-checker` had NO requirement covering /api/escrow/* or
 *      /api/fiat-ramp/*, and an unmatched route was ALLOWED — so any
 *      authenticated key could fund/release/dispute an escrow or trigger a
 *      fiat withdrawal/payout.
 *   3. `getCallerScopes` fell back to ["*"] when a key's scopes column was
 *      malformed — a security control failing OPEN to wildcard.
 *
 * This file covers (2) and (3), which live in this middleware, and the right to
 * settle: escrow and money-ramp writes need the settlement scope or admin, and
 * neither the operator scope nor "*" opens them.
 *
 * The load-bearing assertions are the negative ones: a caller without the
 * required scope must never reach the route handler.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

// ── Mock the repo layer the middleware reads ──────────────────────
let keyScopes: string;
// The stand-in key is made for a wallet proven at sign-in (local chain test account 0), which
// beforeEach puts on PCC_SETTLEMENT_OPERATORS: a stored settlement scope counts only for such a key.
const TEST_PROVEN_WALLET = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
// Governance rows; empty unless a test sets them. They add to DEFAULT_SCOPE_REQUIREMENTS.
let dbScopeRows: Array<{ method: string; routePattern: string; requiredScopes: string[] }> = [];

vi.mock("../db.js", () => ({
  getRepos: () => ({
    governance: { findAllEndpointScopes: () => dbScopeRows },
    apiKeys: {
      findById: () => ({
        id: "key-1", scopes: keyScopes, operatorId: TEST_PROVEN_WALLET, revokedAt: null, expiresAt: null,
        metadata: JSON.stringify({ identityProof: "siwe-session" }),
      }),
    },
  }),
}));

const { scopeChecker, __resetScopeCacheForTests } = await import("../middleware/scope-checker.js");
const FUND_URL = "/api/escrow/chain/0x1111111111111111111111111111111111111111/fund";

/** Build an app with the scope-checker mounted and a key pre-attached. */
async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  // Stand in for api-gate, which sets req.apiKeyId on authenticated requests.
  app.addHook("onRequest", async (req) => {
    (req as unknown as { apiKeyId?: string }).apiKeyId = "key-1";
  });
  await app.register(scopeChecker);

  const ok = async () => ({ reached: true });
  app.post("/api/escrow/chain/:address/fund", ok);
  app.post("/api/escrow/some-future-route", ok);
  app.post("/api/fiat-ramp/offramp/withdraw", ok);
  app.post("/api/fiat-ramp/payout", ok);
  app.get("/api/escrow", ok);
  app.get("/api/capabilities/types", ok);
  app.post("/api/contributors/schedule", ok);
  app.post("/api/kernels/register", ok);
  app.get("/api/admin/keys/wildcard-audit", ok);
  await app.ready();
  return app;
}

describe("scope-checker — money-path authorization", () => {
  beforeEach(() => {
    keyScopes = JSON.stringify(["contributor:read", "contributor:write"]);
    dbScopeRows = [];
    __resetScopeCacheForTests();
    vi.stubEnv("PCC_SETTLEMENT_OPERATORS", TEST_PROVEN_WALLET);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  describe("funds movement is gated", () => {
    it("DENIES escrow funding to a key without operator/admin scope", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/api/escrow/chain/0x1111111111111111111111111111111111111111/fund",
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("insufficient_scope");
      // Never reached the handler.
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });

    it("DENIES fiat off-ramp withdrawal to an under-scoped key", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/offramp/withdraw" });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });

    it("DENIES enterprise payout to an under-scoped key", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/payout" });
      expect(res.statusCode).toBe(403);
      await app.close();
    });

    // Replaces "ALLOWS escrow funding to an operator-scoped key": the operator scope runs a shop and
    // does not carry the right to settle.
    it("refuses escrow funding to an operator-scoped key and names the settlement scope", async () => {
      keyScopes = JSON.stringify(["operator"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: FUND_URL });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      expect(res.json().required_scopes).toEqual(["settlement", "admin"]);
      await app.close();
    });

    it("refuses a fiat payout to an operator-scoped key", async () => {
      keyScopes = JSON.stringify(["operator"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/payout" });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });

    it("allows escrow funding and a fiat payout to a settlement-scoped key", async () => {
      keyScopes = JSON.stringify(["operator:basic", "settlement"]);
      const app = await buildApp();
      for (const url of [FUND_URL, "/api/fiat-ramp/payout"]) {
        const res = await app.inject({ method: "POST", url });
        expect({ url, status: res.statusCode, body: res.json() }).toEqual({ url, status: 200, body: { reached: true } });
      }
      await app.close();
    });

    it("refuses a settlement-scoped key once its wallet is off PCC_SETTLEMENT_OPERATORS, and names the settlement scope", async () => {
      keyScopes = JSON.stringify(["operator:basic", "settlement"]);
      const app = await buildApp();
      for (const listed of ["0x70997970c51812dc3a010c7d01b50e0d17dc79c8", ""]) {
        vi.stubEnv("PCC_SETTLEMENT_OPERATORS", listed);
        const res = await app.inject({ method: "POST", url: FUND_URL });
        expect({ listed, status: res.statusCode, required: res.json().required_scopes, callerScopes: res.json().caller_scopes, reached: res.json().reached })
          .toEqual({ listed, status: 403, required: ["settlement", "admin"], callerScopes: ["operator:basic"], reached: undefined });
      }
      await app.close();
    });

    it("still allows the administrator at the money path", async () => {
      keyScopes = JSON.stringify(["admin"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: FUND_URL });
      expect(res.statusCode).toBe(200);
      await app.close();
    });

    it("the dashboard's sentence about moving money holds with and without named wallets: the administrator and a named wallet pass, any other key is refused", async () => {
      const { scopeErrorMessage, FUNDS_NOTICE } = await import("../../../../apps/dashboard/src/lib/scope-notice.js");
      const app = await buildApp();
      const fund = async (scopes: string[]) => {
        keyScopes = JSON.stringify(scopes);
        __resetScopeCacheForTests();
        return app.inject({ method: "POST", url: FUND_URL });
      };
      for (const listed of ["", TEST_PROVEN_WALLET]) {
        vi.stubEnv("PCC_SETTLEMENT_OPERATORS", listed);
        expect((await fund(["admin"])).statusCode, `administrator, named: ${listed}`).toBe(200);
        expect((await fund(["operator:basic", "settlement"])).statusCode, `named wallet's key, named: ${listed}`).toBe(listed ? 200 : 403);
        const refused = await fund(["*"]);
        expect(refused.statusCode).toBe(403);
        const shown = await scopeErrorMessage(new Response(refused.body, { status: 403 }), FUND_URL, "POST");
        expect(shown, `named: ${listed}`).toBe(FUNDS_NOTICE);
      }
      expect(FUNDS_NOTICE).toMatch(/administrator/);
      expect(FUNDS_NOTICE).toMatch(/wallets that it names/);
      expect(FUNDS_NOTICE).not.toMatch(/only/);
      await app.close();
    });

    it("settlement alone does not satisfy an operator-only route", async () => {
      keyScopes = JSON.stringify(["settlement"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/kernels/register" });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });
  });

  describe("a governance row cannot loosen a money write", () => {
    it("a row that grants escrow writes to operator leaves them closed to an operator key", async () => {
      dbScopeRows = [
        { method: "POST", routePattern: "/api/escrow/**", requiredScopes: ["operator", "admin"] },
        { method: "POST", routePattern: "/api/kernels/*", requiredScopes: ["operator", "admin"] },
      ];
      keyScopes = JSON.stringify(["operator"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: FUND_URL });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });

    it("a broad row on /api/** leaves escrow and fiat writes closed to an operator key", async () => {
      keyScopes = JSON.stringify(["operator"]);
      for (const method of ["POST", "*"]) {
        dbScopeRows = [{ method, routePattern: "/api/**", requiredScopes: ["operator"] }];
        __resetScopeCacheForTests();
        const app = await buildApp();
        for (const url of [FUND_URL, "/api/fiat-ramp/payout"]) {
          const res = await app.inject({ method: "POST", url });
          expect({ method, url, status: res.statusCode }).toEqual({ method, url, status: 403 });
        }
        await app.close();
      }
    });

    it("a row on a route that moves no money still applies, on top of the default rule", async () => {
      dbScopeRows = [{ method: "POST", routePattern: "/api/kernels/*", requiredScopes: ["template_author"] }];
      keyScopes = JSON.stringify(["operator"]);
      const app = await buildApp();
      expect((await app.inject({ method: "POST", url: "/api/kernels/register" })).statusCode).toBe(403);
      keyScopes = JSON.stringify(["operator", "template_author"]);
      expect((await app.inject({ method: "POST", url: "/api/kernels/register" })).statusCode).toBe(200);
      await app.close();
    });

    it("a settlement key still passes the money path when unrelated rows exist", async () => {
      dbScopeRows = [{ method: "POST", routePattern: "/api/kernels/*", requiredScopes: ["operator"] }];
      keyScopes = JSON.stringify(["settlement"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/payout" });
      expect(res.statusCode).toBe(200);
      await app.close();
    });
  });

  describe("the admin namespace is closed at every depth", () => {
    it("refuses a nested admin route to an operator key, even when governance rows exist", async () => {
      dbScopeRows = [{ method: "POST", routePattern: "/api/kernels/*", requiredScopes: ["operator"] }];
      keyScopes = JSON.stringify(["operator"]);
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/admin/keys/wildcard-audit" });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });

    it("allows a nested admin route to an admin key", async () => {
      keyScopes = JSON.stringify(["admin"]);
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/admin/keys/wildcard-audit" });
      expect(res.statusCode).toBe(200);
      await app.close();
    });
  });

  describe("money path is DEFAULT-DENY", () => {
    it("DENIES an unlisted money-path route rather than defaulting it open", async () => {
      keyScopes = JSON.stringify(["contributor:read"]);
      const app = await buildApp();
      // No requirement names this route specifically; under the old
      // open-by-default behaviour it was reachable by any authenticated key.
      const res = await app.inject({ method: "POST", url: "/api/escrow/some-future-route" });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });
  });

  describe("no regression outside the money path", () => {
    it("refuses a contributor-only key on a non-money route with no requirement, and allows a self-service key", async () => {
      keyScopes = JSON.stringify([
        "contributor:read",
        "contributor:write",
        "schedule:read",
        "schedule:publish",
      ]);
      const app = await buildApp();
      const refused = await app.inject({ method: "POST", url: "/api/contributors/schedule" });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ error: "insufficient_scope", reason: "no_scope_rule" });
      expect(refused.json().reached).toBeUndefined();
      keyScopes = JSON.stringify(["operator:basic"]);
      const res = await app.inject({ method: "POST", url: "/api/contributors/schedule" });
      expect(res.statusCode).toBe(200);
      expect(res.json().reached).toBe(true);
      await app.close();
    });

    it("still ALLOWS unrelated reads with no requirement to a self-service key", async () => {
      keyScopes = JSON.stringify(["operator:basic"]);
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/capabilities/types" });
      expect(res.statusCode).toBe(200);
      await app.close();
    });

    it("leaves money-path READS ungated for a self-service key (only movement is restricted)", async () => {
      keyScopes = JSON.stringify(["operator:basic"]);
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/escrow" });
      expect(res.statusCode).toBe(200);
      await app.close();
    });
  });

  describe("malformed scopes fail CLOSED, not open to wildcard", () => {
    it("DENIES the money path when the scopes column is unparseable", async () => {
      // Previously this returned ["*"] and granted everything.
      keyScopes = "{not json at all";
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/payout" });
      expect(res.statusCode).toBe(403);
      expect(res.json().reached).toBeUndefined();
      await app.close();
    });
  });

  describe("plugin encapsulation (the defect that made the whole layer inert)", () => {
    it("applies its hook to routes registered on the PARENT app", async () => {
      // scopeChecker must carry Symbol.for("skip-override"). Without it Fastify
      // isolates the onRequest hook to the plugin's own scope, and since no
      // routes are registered inside it the hook fires for NOTHING — every scope
      // rule in the table silently stops being enforced. Identical to the
      // apiGate defect fixed in T1.5 (see apigate-encapsulation.test.ts).
      expect(
        (scopeChecker as unknown as Record<symbol, unknown>)[Symbol.for("skip-override")],
      ).toBe(true);

      // Behavioural proof: the route below is on the parent app, not inside the
      // plugin. If the hook were encapsulated this would return 200.
      keyScopes = JSON.stringify(["contributor:read"]);
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/api/fiat-ramp/payout" });
      expect(res.statusCode).toBe(403);
      await app.close();
    });
  });

  // Replaces "wildcard keys STILL pass the money path": "*" does not carry the right to settle.
  describe("a \"*\" key and the money path", () => {
    it("refuses a \"*\" key at escrow and fiat writes, by name", async () => {
      keyScopes = JSON.stringify(["*"]);
      const app = await buildApp();
      for (const url of [FUND_URL, "/api/fiat-ramp/payout", "/api/fiat-ramp/offramp/withdraw"]) {
        const res = await app.inject({ method: "POST", url });
        expect({ url, status: res.statusCode, reason: res.json().reason, required: res.json().required_scopes, reached: res.json().reached })
          .toEqual({ url, status: 403, reason: "wildcard_not_settlement", required: ["settlement", "admin"], reached: undefined });
      }
      await app.close();
    });

    it("a \"*\" key still reaches every route that moves no money, money reads included", async () => {
      keyScopes = JSON.stringify(["*"]);
      const app = await buildApp();
      for (const [method, url] of [["POST", "/api/kernels/register"], ["GET", "/api/escrow"], ["POST", "/api/contributors/schedule"], ["GET", "/api/capabilities/types"]] as const) {
        const res = await app.inject({ method, url });
        expect({ url, status: res.statusCode }).toEqual({ url, status: 200 });
      }
      await app.close();
    });
  });
});
