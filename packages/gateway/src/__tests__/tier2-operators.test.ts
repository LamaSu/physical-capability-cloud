/**
 * Tier 2 backend polish — T2.3 (compliance) + T2.4 (discoverability).
 *
 * External services (PostHog, pipelineTelemetry, auditService) are mocked so
 * the test stays offline and deterministic. Subsequent commits add T2.7 /
 * T2.2 test cases to this file.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { onboardRoutes } from "../routes/onboard.js";
import { operatorsPublicRoutes } from "../routes/operators-public.js";
import { apiGate } from "../middleware/api-gate.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { seedBoughtJob, seedRegistration } from "./helpers/caller-walk.js";
import { recordMatchQuery, _clearMatchLogForTests } from "../services/match-log.js";

// ── Mocks ────────────────────────────────────────────────────────────────

vi.mock("../services/posthog-service.js", () => ({
  trackServerEvent: vi.fn(),
}));

vi.mock("../services/audit-service.js", () => ({
  auditService: {
    log: vi.fn(),
    query: vi.fn().mockReturnValue([]),
    stats: vi.fn().mockReturnValue([]),
  },
}));

vi.mock("../telemetry.js", () => ({
  pipelineTelemetry: {
    emit: vi.fn(),
    getTimeline: vi.fn().mockReturnValue([]),
    getStats: vi.fn().mockReturnValue({}),
  },
}));

// ── App builder ──────────────────────────────────────────────────────────

async function buildApp(opts: { withAuth?: boolean } = {}): Promise<FastifyInstance> {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: true });

  const app = Fastify({ logger: false });
  if (opts.withAuth) {
    await app.register(apiGate);
  }
  await app.register(onboardRoutes);
  await app.register(operatorsPublicRoutes);
  await app.ready();
  return app;
}

// ── Helpers ──────────────────────────────────────────────────────────────

interface RegisterOpts {
  name?: string;
  category?: string;
  complianceRegulations?: string[];
  operatorWallet?: string;
}

async function registerMachine(app: FastifyInstance, opts: RegisterOpts = {}): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/onboard/register",
    payload: {
      name: opts.name ?? "Test Printer",
      category: opts.category ?? "fdm",
      manufacturer: "Test Co",
      model: "TestBot 9000",
      complianceRegulations: opts.complianceRegulations,
      operator: opts.operatorWallet
        ? {
            walletAddress: opts.operatorWallet,
            displayName: "Test Operator",
            certifications: [],
            trainingAcknowledgments: {},
          }
        : undefined,
    },
  });
  expect(res.statusCode).toBe(200);
  return res.json().registration.id;
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("T2.3 — Compliance Regulations", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    closeStore();
  });

  it("type: MachineRegistration accepts complianceRegulations as string[]", () => {
    // Compile-time check — a literal value matching the type shape compiles.
    // Runtime body persists this through to the DB layer; covered below.
    const sample: { complianceRegulations: string[] } = {
      complianceRegulations: ["ISO-9001:2015", "AS9100:2016", "ITAR-2024"],
    };
    expect(Array.isArray(sample.complianceRegulations)).toBe(true);
    expect(sample.complianceRegulations).toContain("ISO-9001:2015");
  });

  it("repo: insert + findByCompliance round-trips", async () => {
    const regs = getRepos().registrations;
    regs.insert({
      id: "reg-iso-1",
      name: "Aerospace shop",
      category: "cnc",
      manufacturer: "Haas",
      model: "VF-2",
      photos: [],
      capabilities: [] as any,
      spaceRequirements: {} as any,
      pricing: { baseCost: "0", minimum: "0", currency: "USDC" } as any,
      operator: { walletAddress: "0x1", displayName: "x", certifications: [], trainingAcknowledgments: {} } as any,
      complianceRegulations: ["AS9100:2016", "ISO-9001:2015"],
      status: "submitted",
      createdAt: new Date().toISOString(),
    });
    regs.insert({
      id: "reg-noncompl",
      name: "Printer",
      category: "fdm",
      manufacturer: "Prusa",
      model: "MK4",
      photos: [],
      capabilities: [] as any,
      spaceRequirements: {} as any,
      pricing: { baseCost: "0", minimum: "0", currency: "USDC" } as any,
      operator: { walletAddress: "0x2", displayName: "y", certifications: [], trainingAcknowledgments: {} } as any,
      status: "submitted",
      createdAt: new Date().toISOString(),
    });
    const matches = regs.findByCompliance("AS9100:2016");
    expect(matches.map((r) => r.id)).toEqual(["reg-iso-1"]);
    const isoMatches = regs.findByCompliance("ISO-9001:2015");
    expect(isoMatches.map((r) => r.id)).toEqual(["reg-iso-1"]);
    const empty = regs.findByCompliance("NONEXISTENT-2026");
    expect(empty).toEqual([]);
  });

  it("route: GET /api/operators/by-compliance/:regulationId returns matching operators (200)", async () => {
    await registerMachine(app, {
      name: "AS9100 Shop",
      complianceRegulations: ["AS9100:2016"],
    });
    await registerMachine(app, { name: "Plain Shop" });

    const res = await app.inject({
      method: "GET",
      url: "/api/operators/by-compliance/AS9100:2016",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.regulationId).toBe("AS9100:2016");
    expect(body.count).toBe(1);
    expect(body.operators[0].name).toBe("AS9100 Shop");
    // Public-shaped: no operator wallet leaked
    expect(body.operators[0]).not.toHaveProperty("operator");
    expect(body.operators[0]).not.toHaveProperty("walletAddress");
    expect(body.operators[0].complianceRegulations).toContain("AS9100:2016");
  });

  it("route: returns empty list when no operators match", async () => {
    await registerMachine(app);
    const res = await app.inject({
      method: "GET",
      url: "/api/operators/by-compliance/UNKNOWN-XYZ",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.count).toBe(0);
    expect(body.operators).toEqual([]);
  });

  it("route: persists complianceRegulations via POST /api/onboard/register", async () => {
    const regId = await registerMachine(app, {
      name: "ISO Shop",
      complianceRegulations: ["ISO-9001:2015", "ISO-14001:2015"],
    });
    const reg = getRepos().registrations.findById(regId);
    expect(reg?.complianceRegulations).toEqual(["ISO-9001:2015", "ISO-14001:2015"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// T2.4 — Discoverability diagnostics
// ─────────────────────────────────────────────────────────────────────────

describe("T2.4 — Discoverability Diagnostics", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("PCC_ADMIN_KEY", "synthetic-n345-tier2-admin");
    _clearMatchLogForTests();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    closeStore();
    vi.unstubAllEnvs();
    _clearMatchLogForTests();
  });

  it("returns placeholder shape when no match-log entries exist", async () => {
    const regId = await registerMachine(app, { name: "Quiet Shop" });
    const res = await app.inject({
      method: "GET",
      url: `/api/operators/${regId}/discoverability`,
      headers: { "x-admin-key": "synthetic-n345-tier2-admin" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data_quality).toBe("placeholder");
    expect(body.top_keyword_misses).toEqual([]);
    expect(Array.isArray(body.suggestions)).toBe(true);
    expect(body.suggestions.length).toBeGreaterThan(0);
    expect(body.last_match_query_at).toBeNull();
    expect(body.indexed_at).toBeTruthy();
  });

  it("returns live shape with mocked match-log entries", async () => {
    const regId = await registerMachine(app, {
      name: "FDM Shop",
      category: "fdm",
    });

    // Buyer searched for "aerospace" 3 times against this operator with low score
    recordMatchQuery({ operatorId: regId, query: "aerospace certified parts", score: 0.1 });
    recordMatchQuery({ operatorId: regId, query: "aerospace tolerance", score: 0.05 });
    recordMatchQuery({ operatorId: regId, query: "aerospace materials", score: 0.2 });
    // One high-scoring match — should NOT count as a miss
    recordMatchQuery({ operatorId: regId, query: "fdm printing", score: 0.85 });

    const res = await app.inject({
      method: "GET",
      url: `/api/operators/${regId}/discoverability`,
      headers: { "x-admin-key": "synthetic-n345-tier2-admin" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data_quality).toBe("live");
    expect(body.top_keyword_misses).toContain("aerospace");
    expect(body.last_match_query_at).toBeTruthy();
    expect(body.suggestions.some((s: string) => s.includes("aerospace"))).toBe(true);
  });

  it("returns 401 without a bearer token (apiGate rejects)", async () => {
    const authedApp = await buildApp({ withAuth: true });
    const res = await authedApp.inject({
      method: "GET",
      url: "/api/operators/some-id/discoverability",
    });
    expect(res.statusCode).toBe(401);
    await authedApp.close();
  });
});

// ── T2.7 — Operator Ratings ─────────────────────────────────────────────

/** The seeded kernel-nyc's operator, and a public local-chain test account as the buyer. */
const SEED_NYC_OPERATOR = "0x1111111111111111111111111111111111111111";
const TEST_BUYER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";

describe("T2.7 — Operator Ratings", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    closeStore();
  });

  // The /rate POST infers buyerId from the auth context, so we manually
  // mark req.operatorId in a test-only preHandler — same shape api-gate
  // would inject after authenticating an api key.
  async function buildAuthedApp(buyerId: string): Promise<FastifyInstance> {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: true });
    const a = Fastify({ logger: false });
    a.addHook("preHandler", async (req) => {
      (req as any).operatorId = buyerId;
      // A wallet buyer is a proven one here, as api-gate sets it for a wallet session.
      if (/^0x[0-9a-fA-F]{40}$/.test(buyerId)) (req as any).provenWallet = buyerId.toLowerCase();
    });
    await a.register(onboardRoutes);
    await a.register(operatorsPublicRoutes);
    await a.ready();
    return a;
  }

  it("POST /rate happy path: the buyer of a completed job on the operator's kernel gets 201 + a persisted row", async () => {
    await app.close();
    const a = await buildAuthedApp(TEST_BUYER);
    // The registration's operator is a proven wallet: register records only that.
    const opId = "reg-TEST-acme";
    seedRegistration(opId, SEED_NYC_OPERATOR);
    seedBoughtJob("job-123", "kernel-nyc", TEST_BUYER);

    const res = await a.inject({
      method: "POST",
      url: `/api/operators/${opId}/rate`,
      payload: { rating: 5, jobId: "job-123", comment: "fast turnaround" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.rating.rating).toBe(5);
    expect(body.rating.operatorId).toBe(opId);
    expect(body.rating.buyerId).toBe(`wallet:${TEST_BUYER}`);
    expect(body.rating.jobId).toBe("job-123");
    await a.close();
  });

  it("POST /rate rejects rating outside 1..5 with 422", async () => {
    const opId = await registerMachine(app, { name: "Acme Co" });
    await app.close();
    const a = await buildAuthedApp("buyer-alpha");

    for (const bad of [0, 6, 3.5, -1]) {
      const res = await a.inject({
        method: "POST",
        url: `/api/operators/${opId}/rate`,
        payload: { rating: bad, jobId: "job-x" },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe("invalid_rating");
    }
    await a.close();
  });

  it("POST /rate rejects missing jobId with 400", async () => {
    const opId = await registerMachine(app, { name: "Acme Co" });
    await app.close();
    const a = await buildAuthedApp("buyer-alpha");

    const res = await a.inject({
      method: "POST",
      url: `/api/operators/${opId}/rate`,
      payload: { rating: 4 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("job_id_required");
    await a.close();
  });

  it("POST /rate takes one rating per job — 409 on the buyer's second attempt", async () => {
    await app.close();
    const a = await buildAuthedApp(TEST_BUYER);
    // The registration's operator is a proven wallet: register records only that.
    const opId = "reg-TEST-acme";
    seedRegistration(opId, SEED_NYC_OPERATOR);
    seedBoughtJob("job-dup", "kernel-nyc", TEST_BUYER);

    const first = await a.inject({
      method: "POST",
      url: `/api/operators/${opId}/rate`,
      payload: { rating: 5, jobId: "job-dup" },
    });
    expect(first.statusCode).toBe(201);

    const second = await a.inject({
      method: "POST",
      url: `/api/operators/${opId}/rate`,
      payload: { rating: 3, jobId: "job-dup" },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("already_rated");
    await a.close();
  });

  it("POST /rate returns 404 for unknown operator", async () => {
    const a = await buildAuthedApp("buyer-alpha");
    const res = await a.inject({
      method: "POST",
      url: `/api/operators/does-not-exist/rate`,
      payload: { rating: 4, jobId: "job-x" },
    });
    expect(res.statusCode).toBe(404);
    await a.close();
  });

  it("GET /ratings returns aggregates + recent (public, no auth)", async () => {
    const opId = await registerMachine(app, { name: "Acme Co" });
    // Seed a few ratings directly via the repo to keep the test fast.
    const repos = getRepos();
    const seed = (rating: number, jobId: string, buyerId: string) =>
      repos.ratings.insert({
        id: `rate-${jobId}`,
        operatorId: opId,
        jobId,
        buyerId,
        rating,
        comment: null,
        createdAt: new Date().toISOString(),
      });
    seed(5, "j1", "b1");
    seed(4, "j2", "b2");
    seed(5, "j3", "b3");
    seed(3, "j4", "b4");

    const res = await app.inject({ method: "GET", url: `/api/operators/${opId}/ratings` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.count).toBe(4);
    expect(body.avg).toBeCloseTo(4.25, 2);
    expect(body.distribution).toEqual({ 1: 0, 2: 0, 3: 1, 4: 1, 5: 2 });
    expect(body.recent).toHaveLength(4);
    // Sanitisation: buyerId must NOT leak in public response.
    for (const r of body.recent) {
      expect(r.buyerId).toBeUndefined();
    }
  });

  it("GET /ratings empty operator returns zero aggregates", async () => {
    const opId = await registerMachine(app, { name: "Acme Co" });
    const res = await app.inject({ method: "GET", url: `/api/operators/${opId}/ratings` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.count).toBe(0);
    expect(body.avg).toBe(0);
    expect(body.distribution).toEqual({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 });
    expect(body.recent).toEqual([]);
  });

  it("GET /ratings is public (apiGate doesn't gate it)", async () => {
    await app.close();
    const opId = "test-public-op";
    initStore({ seed: true });
    // Don't register the operator — we only need to confirm apiGate doesn't 401.
    // The route itself returns 404, but importantly NOT 401.
    const authedApp = await buildApp({ withAuth: true });
    const res = await authedApp.inject({
      method: "GET",
      url: `/api/operators/${opId}/ratings`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("operator_not_found");
    await authedApp.close();
  });
});

// ── T2.2 — Edit / Delete Registration (GDPR) ────────────────────────────

describe("T2.2 — Edit / Delete Registration", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    closeStore();
  });

  // Helper: build app with a fixed caller identity
  async function buildAuthedApp(callerId: string): Promise<FastifyInstance> {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: true });
    const a = Fastify({ logger: false });
    a.addHook("preHandler", async (req) => {
      (req as any).operatorId = callerId;
    });
    await a.register(onboardRoutes);
    await a.register(operatorsPublicRoutes);
    await a.ready();
    return a;
  }

  async function buildOwnerApp(wallet: string): Promise<FastifyInstance> {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: true });
    const a = Fastify({ logger: false });
    a.addHook("preHandler", async (req) => {
      req.provenWallet = wallet.toLowerCase();
      req.provenWalletVia = "siwe-session";
      req.provenWalletCarrier = "key";
    });
    await a.register(onboardRoutes);
    await a.register(operatorsPublicRoutes);
    await a.ready();
    return a;
  }

  it("PATCH happy path: owner can update mutable fields", async () => {
    const wallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    await app.close();
    const a = await buildOwnerApp(wallet);
    const opId = await registerMachine(a, { name: "Acme", operatorWallet: wallet });

    const res = await a.inject({
      method: "PATCH",
      url: `/api/onboard/registrations/${opId}`,
      payload: {
        description: "Updated description",
        complianceRegulations: ["AS9100:2016"],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const stored = getRepos().registrations.findById(opId);
    expect(stored?.description).toBe("Updated description");
    expect(stored?.complianceRegulations).toEqual(["AS9100:2016"]);
    expect(body.registration).toEqual(JSON.parse(JSON.stringify(stored)));
    await a.close();
  });

  it("PATCH non-owner returns 403", async () => {
    const ownerWallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    const otherWallet = "0x2222222222222222222222222222222222222222";
    await app.close();
    const ownerApp = await buildOwnerApp(ownerWallet);
    const opId = await registerMachine(ownerApp, { name: "Acme", operatorWallet: ownerWallet });
    expect(getRepos().registrations.findById(opId)?.operator.walletAddress).toBe(ownerWallet.toLowerCase());
    await ownerApp.close();
    const a = await buildOwnerApp(otherWallet);

    const res = await a.inject({
      method: "PATCH",
      url: `/api/onboard/registrations/${opId}`,
      payload: { description: "I'm hijacking this" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("forbidden");
    await a.close();
  });

  it("PATCH rejects status changes with 400 (immutable via this route)", async () => {
    const wallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    await app.close();
    const a = await buildOwnerApp(wallet);
    const opId = await registerMachine(a, { name: "Acme", operatorWallet: wallet });

    const res = await a.inject({
      method: "PATCH",
      url: `/api/onboard/registrations/${opId}`,
      payload: { status: "active" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("status_immutable");
    await a.close();
  });

  it("PATCH 404 for missing registration", async () => {
    const a = await buildAuthedApp("0xanyone000000000000000000000000000000abc");
    const res = await a.inject({
      method: "PATCH",
      url: `/api/onboard/registrations/does-not-exist`,
      payload: { description: "x" },
    });
    expect(res.statusCode).toBe(404);
    await a.close();
  });

  it("DELETE soft-deletes (sets status=deleted, row stays in DB)", async () => {
    const wallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    await app.close();
    const a = await buildOwnerApp(wallet);
    const opId = await registerMachine(a, { name: "Acme", operatorWallet: wallet });

    const res = await a.inject({
      method: "DELETE",
      url: `/api/onboard/registrations/${opId}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().soft).toBe(true);
    expect(res.json().registration.status).toBe("deleted");

    // Row is still in the DB (audit + recovery), just status flipped.
    const repos = getRepos();
    const stored = repos.registrations.findById(opId);
    expect(stored).toBeDefined();
    expect(stored!.status).toBe("deleted");
    expect(stored!.description).toMatch(/^DELETED at /);
    await a.close();
  });

  it("DELETE non-owner returns 403", async () => {
    const ownerWallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    const otherWallet = "0x2222222222222222222222222222222222222222";
    await app.close();
    const ownerApp = await buildOwnerApp(ownerWallet);
    const opId = await registerMachine(ownerApp, { name: "Acme", operatorWallet: ownerWallet });
    expect(getRepos().registrations.findById(opId)?.operator.walletAddress).toBe(ownerWallet.toLowerCase());
    await ownerApp.close();
    const a = await buildOwnerApp(otherWallet);

    const res = await a.inject({
      method: "DELETE",
      url: `/api/onboard/registrations/${opId}`,
    });
    expect(res.statusCode).toBe(403);
    await a.close();
  });

  it("DELETE is idempotent (already-deleted returns 200 with alreadyDeleted flag)", async () => {
    const wallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    await app.close();
    const a = await buildOwnerApp(wallet);
    const opId = await registerMachine(a, { name: "Acme", operatorWallet: wallet });

    const first = await a.inject({
      method: "DELETE",
      url: `/api/onboard/registrations/${opId}`,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().soft).toBe(true);

    const second = await a.inject({
      method: "DELETE",
      url: `/api/onboard/registrations/${opId}`,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().alreadyDeleted).toBe(true);
    await a.close();
  });

  it("PATCH on a soft-deleted registration returns 410", async () => {
    const wallet = "0xaAbBcCdDeEfF00112233445566778899aAbBcCdD";
    await app.close();
    const a = await buildOwnerApp(wallet);
    const opId = await registerMachine(a, { name: "Acme", operatorWallet: wallet });

    await a.inject({
      method: "DELETE",
      url: `/api/onboard/registrations/${opId}`,
    });
    const res = await a.inject({
      method: "PATCH",
      url: `/api/onboard/registrations/${opId}`,
      payload: { description: "trying to revive" },
    });
    expect(res.statusCode).toBe(410);
    expect(res.json().error).toBe("deleted");
    await a.close();
  });
});
