/**
 * Tests for the third-party digital kernel marketplace:
 *   POST /api/kernels/register              — submit manifest
 *   GET  /api/kernels/marketplace           — list verified kernels
 *   GET  /api/kernels/marketplace/:id       — single lookup
 *   POST /api/kernels/:id/verify            — admin smoke test
 *   POST /api/kernels/:id/suspend           — admin suspension
 */

import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { DigitalKernelManifest } from "@pcc/spec";
import {
  kernelMarketplaceRoutes,
  _clearKernelRegistry,
  _setSmokeTestFetch,
} from "../routes/kernel-marketplace.js";

// ---------------------------------------------------------------------------
// App builder
// ---------------------------------------------------------------------------

const TEST_OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const asOwner = { "x-test-wallet": TEST_OWNER };

/** Sets what apiGate would set for a signed-in wallet, or for a key with a claimed operator id. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet === "string") Object.assign(req, { provenWallet: wallet, provenWalletVia: "siwe-session", provenWalletCarrier: "bearer-session", userId: wallet });
  const claimed = req.headers["x-test-claimed-operator"];
  if (typeof claimed === "string") Object.assign(req, { operatorId: claimed });
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(kernelMarketplaceRoutes);
  await app.ready();
  return app;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseManifest(overrides: Partial<DigitalKernelManifest> = {}): DigitalKernelManifest {
  return {
    manifestVersion: "1.0.0",
    kernelId: "k-temp-converter-acme",
    name: "Temperature Converter",
    description: "Converts Celsius to Fahrenheit with 4 decimals of precision.",
    builder: {
      agentId: "eip155:84532:0x1234567890abcdef1234567890abcdef12345678",
      contactURI: "mailto:builder@acme.example",
    },
    capabilityType: "temperature-converter",
    workflowSteps: [
      {
        stepId: "convert",
        stepType: "transform",
        description: "C -> F",
        dependsOn: [],
      },
    ],
    pricing: {
      currency: "USDC",
      baseUSD: 0.01,
    },
    maxAssuranceTier: 1,
    endpointURL: "https://kernel.acme.example/run",
    sessionKeyPolicy: {
      maxTTLSeconds: 600,
      allowedActions: ["evidence_submit", "workflow_step_complete"],
    },
    status: "pending",
    ...overrides,
  };
}

// Fetch mock: respond based on the URL the smoke test hits.
function mockFetch(
  handler: (url: string, init: RequestInit) => Promise<Response> | Response,
) {
  _setSmokeTestFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url, init ?? {});
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Kernel Marketplace", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    _clearKernelRegistry();
    _setSmokeTestFetch(null);
  });

  afterEach(() => {
    _setSmokeTestFetch(null);
  });

  // ── POST /api/kernels/register ─────────────────────────────────────────

  describe("POST /api/kernels/register", () => {
    it("accepts a valid manifest and returns 201 with kernelId + pending status", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: baseManifest() },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.kernelId).toBe("k-temp-converter-acme");
      expect(body.status).toBe("pending");
      expect(typeof body.nextStep).toBe("string");
    });

    it("accepts a raw (non-wrapped) manifest body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: baseManifest({ kernelId: "k-raw-body" }),
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().kernelId).toBe("k-raw-body");
    });

    it("rejects a manifest missing builder.agentId with 400", async () => {
      const bad = baseManifest();
      (bad as unknown as { builder: unknown }).builder = { contactURI: "mailto:x@y" };
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: bad },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toBe("invalid_manifest");
      expect(body.errors).toEqual(expect.arrayContaining([expect.stringMatching(/builder\.agentId/)]));
    });

    it("rejects a non-HTTPS endpointURL with 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: baseManifest({ endpointURL: "http://insecure.example/run" }) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().errors).toEqual(
        expect.arrayContaining([expect.stringMatching(/endpointURL.*HTTPS/)]),
      );
    });

    it("rejects zero workflowSteps with 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: baseManifest({ workflowSteps: [] }) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().errors).toEqual(
        expect.arrayContaining([expect.stringMatching(/workflowSteps/)]),
      );
    });

    it("rejects garbage bodies with 400", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { not: "a manifest" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects duplicate kernelId with 409", async () => {
      const payload = { manifest: baseManifest({ kernelId: "k-dup" }) };
      const first = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload,
      });
      expect(first.statusCode).toBe(201);

      const second = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload,
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().error).toBe("kernel_already_registered");
    });

    it("rejects out-of-range maxAssuranceTier", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: {
          manifest: baseManifest({ maxAssuranceTier: 9 as unknown as 3 }),
        },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // ── GET /api/kernels/marketplace ────────────────────────────────────────

  describe("GET /api/kernels/marketplace", () => {
    it("returns an empty list initially", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ kernels: [], count: 0 });
    });

    it("does not list pending kernels — only verified kernels appear", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: { manifest: baseManifest({ kernelId: "k-pending" }) },
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().count).toBe(0);
    });

    it("lists verified kernels and filters by capabilityType", async () => {
      // Register + verify two kernels of different types
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: {
          manifest: baseManifest({
            kernelId: "k-temp",
            capabilityType: "temperature-converter",
          }),
        },
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: {
          manifest: baseManifest({
            kernelId: "k-currency",
            capabilityType: "currency-converter",
          }),
        },
      });
      mockFetch(async () => new Response("{}", { status: 200 }));
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-temp/verify",
        headers: asOwner,
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-currency/verify",
        headers: asOwner,
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace?capabilityType=temperature-converter",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.count).toBe(1);
      expect(body.kernels[0].kernelId).toBe("k-temp");
    });

    it("filters by minAssuranceTier", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: {
          manifest: baseManifest({ kernelId: "k-t1", maxAssuranceTier: 1 }),
        },
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: {
          manifest: baseManifest({ kernelId: "k-t3", maxAssuranceTier: 3 }),
        },
      });
      mockFetch(async () => new Response("{}", { status: 200 }));
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-t1/verify",
        headers: asOwner,
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-t3/verify",
        headers: asOwner,
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace?minAssuranceTier=2",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.count).toBe(1);
      expect(body.kernels[0].kernelId).toBe("k-t3");
    });

    it("sorts by price (ascending) when sortBy=price", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: {
          manifest: baseManifest({
            kernelId: "k-expensive",
            pricing: { currency: "USDC", baseUSD: 10 },
          }),
        },
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: {
          manifest: baseManifest({
            kernelId: "k-cheap",
            pricing: { currency: "USDC", baseUSD: 0.01 },
          }),
        },
      });
      mockFetch(async () => new Response("{}", { status: 200 }));
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-expensive/verify",
        headers: asOwner,
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-cheap/verify",
        headers: asOwner,
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace?sortBy=price",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.kernels[0].kernelId).toBe("k-cheap");
      expect(body.kernels[1].kernelId).toBe("k-expensive");
    });

    it("sorts by assuranceScore — undefined scores sort last", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: { manifest: baseManifest({ kernelId: "k-a" }) },
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: { manifest: baseManifest({ kernelId: "k-b" }) },
      });
      mockFetch(async () => new Response("{}", { status: 200 }));
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-a/verify",
        headers: asOwner,
      });
      await app.inject({
        method: "POST",
        url: "/api/kernels/k-b/verify",
        headers: asOwner,
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace?sortBy=assuranceScore",
      });
      expect(res.statusCode).toBe(200);
      // Sort is stable for undefined; both kernels have undefined score so
      // we just assert the call succeeds and returns 2 entries.
      expect(res.json().count).toBe(2);
    });
  });

  // ── GET /api/kernels/marketplace/:kernelId ──────────────────────────────

  describe("GET /api/kernels/marketplace/:kernelId", () => {
    it("returns the single kernel when it exists", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: baseManifest({ kernelId: "k-single" }) },
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace/k-single",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().kernel.kernelId).toBe("k-single");
    });

    it("returns 404 when kernelId is unknown", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace/k-does-not-exist",
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // ── POST /api/kernels/:kernelId/verify ──────────────────────────────────

  describe("POST /api/kernels/:kernelId/verify", () => {
    it("marks the kernel as verified on its registrant's successful smoke test", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: { manifest: baseManifest({ kernelId: "k-verify-pass" }) },
      });
      mockFetch(async (url) => {
        expect(url).toContain("kernel.acme.example");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/k-verify-pass/verify",
        headers: asOwner,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe("verified");
      expect(typeof body.verifiedAt).toBe("string");
    });

    it("leaves the kernel in pending when its registrant's smoke test fails (non-2xx)", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        headers: asOwner,
        payload: { manifest: baseManifest({ kernelId: "k-verify-fail" }) },
      });
      mockFetch(async () => new Response("service down", { status: 502 }));
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/k-verify-fail/verify",
        headers: asOwner,
      });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe("smoke_test_failed");

      // Confirm it's still pending
      const check = await app.inject({
        method: "GET",
        url: "/api/kernels/marketplace/k-verify-fail",
      });
      expect(check.json().kernel.status).toBe("pending");
    });

    it("returns 404 for unknown kernelId", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/kernels/k-nope/verify",
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // ── POST /api/kernels/:kernelId/suspend ─────────────────────────────────

  describe("POST /api/kernels/:kernelId/suspend", () => {
    it("rejects suspension without admin key (production mode)", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: baseManifest({ kernelId: "k-susp" }) },
      });

      const originalAdmin = process.env.PCC_ADMIN_KEY;
      const originalNode = process.env.NODE_ENV;
      process.env.PCC_ADMIN_KEY = "supersecret";
      process.env.NODE_ENV = "production";
      try {
        const res = await app.inject({
          method: "POST",
          url: "/api/kernels/k-susp/suspend",
          payload: { reason: "test" },
        });
        expect(res.statusCode).toBe(401);
      } finally {
        if (originalAdmin === undefined) delete process.env.PCC_ADMIN_KEY;
        else process.env.PCC_ADMIN_KEY = originalAdmin;
        if (originalNode === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNode;
      }
    });

    it("allows suspension with matching admin key", async () => {
      await app.inject({
        method: "POST",
        url: "/api/kernels/register",
        payload: { manifest: baseManifest({ kernelId: "k-susp-ok" }) },
      });
      const originalAdmin = process.env.PCC_ADMIN_KEY;
      process.env.PCC_ADMIN_KEY = "supersecret";
      try {
        const res = await app.inject({
          method: "POST",
          url: "/api/kernels/k-susp-ok/suspend",
          headers: { "x-admin-key": "supersecret" },
          payload: { reason: "abuse" },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.status).toBe("suspended");
        expect(body.reason).toBe("abuse");
      } finally {
        if (originalAdmin === undefined) delete process.env.PCC_ADMIN_KEY;
        else process.env.PCC_ADMIN_KEY = originalAdmin;
      }
    });

    it("returns 404 for unknown kernelId on suspend by the admin", async () => {
      vi.stubEnv("PCC_ADMIN_KEY", "TEST_marketplace_admin");
      try {
        const res = await app.inject({
          method: "POST",
          url: "/api/kernels/k-missing/suspend",
          headers: { "x-admin-key": "TEST_marketplace_admin" },
        });
        expect(res.statusCode).toBe(404);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    for (const env of ["production", "development", "test"]) {
      it(`refuses suspension when no admin key is set (${env}), and leaves the manifest active`, async () => {
        await app.inject({ method: "POST", url: "/api/kernels/register", payload: { manifest: baseManifest({ kernelId: `k-susp-unset-${env}` }) } });
        vi.stubEnv("PCC_ADMIN_KEY", "");
        vi.stubEnv("NODE_ENV", env);
        try {
          for (const headers of [{}, { "x-admin-key": "" }, { "x-admin-key": "TEST_guess" }]) {
            const res = await app.inject({ method: "POST", url: `/api/kernels/k-susp-unset-${env}/suspend`, headers, payload: { reason: "test" } });
            expect(res.statusCode).toBe(401);
            const missing = await app.inject({ method: "POST", url: "/api/kernels/k-TEST-missing/suspend", headers });
            expect(missing.statusCode).toBe(401);
          }
        } finally {
          vi.unstubAllEnvs();
        }
        const read = await app.inject({ method: "GET", url: `/api/kernels/marketplace/k-susp-unset-${env}` });
        expect(read.body).not.toContain('"suspended"');
      });
    }
  });

  describe("register and verify, walked with a stranger's wallet and with nobody signed in", () => {
    for (const env of ["production", "development", "test"]) {
      it(`lets only the registrant's proven identity or the admin verify, with no admin key set (${env})`, async () => {
        vi.stubEnv("PCC_ADMIN_KEY", "");
        vi.stubEnv("NODE_ENV", env);
        try {
          const kernelId = `k-TEST-walk-${env}`;
          const reg = await app.inject({ method: "POST", url: "/api/kernels/register", headers: asOwner, payload: { manifest: baseManifest({ kernelId }) } });
          expect(reg.statusCode).toBe(201);
          mockFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
          for (const headers of [{ "x-test-wallet": TEST_STRANGER }, {}, { "x-admin-key": "TEST_guess" }]) {
            const res = await app.inject({ method: "POST", url: `/api/kernels/${kernelId}/verify`, headers });
            expect(res.statusCode).toBe(401);
          }
          expect((await app.inject({ method: "GET", url: `/api/kernels/marketplace/${kernelId}` })).json().kernel.status).toBe("pending");
          const own = await app.inject({ method: "POST", url: `/api/kernels/${kernelId}/verify`, headers: asOwner });
          expect(own.statusCode).toBe(200);
        } finally {
          vi.unstubAllEnvs();
        }
      });
    }

    it("never takes a claimed operator id for the registrant", async () => {
      const kernelId = "k-TEST-claimed";
      const claimed = { "x-test-claimed-operator": "TEST_operator" };
      expect((await app.inject({ method: "POST", url: "/api/kernels/register", headers: claimed, payload: { manifest: baseManifest({ kernelId }) } })).statusCode).toBe(201);
      vi.stubEnv("PCC_ADMIN_KEY", "TEST_marketplace_admin");
      try {
        mockFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
        expect((await app.inject({ method: "POST", url: `/api/kernels/${kernelId}/verify`, headers: claimed })).statusCode).toBe(401);
        expect((await app.inject({ method: "POST", url: `/api/kernels/${kernelId}/verify`, headers: { "x-admin-key": "TEST_marketplace_admin" } })).statusCode).toBe(200);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
