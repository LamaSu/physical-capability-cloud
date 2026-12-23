import { randomBytes, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReputationRegistryClient } from "@pcc/identity-8004";
import type { ComposeResponse } from "@pcc/spec";
import { schema, sql } from "@pcc/store";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { readReputationProfile } from "../readmodels/reputation-profile.js";
import { executeComposition } from "../routes/compose.js";
import { reputationRoutes } from "../routes/reputation.js";
import * as jobOffers from "../services/job-offers-store.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const FROM = NOW - 30 * DAY;
const iso = (time: number) => new Date(time).toISOString();
const unavailable = (reason: string) => ({ state: "unavailable", reason });

type KernelInsert = typeof schema.shopKernels.$inferInsert;
type JobInsert = typeof schema.jobs.$inferInsert;
type JobRow = typeof schema.jobs.$inferSelect;
type BundleInsert = typeof schema.evidenceBundles.$inferInsert;
type ReputationInsert = typeof schema.agentReputations.$inferInsert;

// Identifiers and operator addresses are generated; descriptive and key fields are empty.
function kernel(overrides: Partial<KernelInsert> = {}) {
  return getStore().db.insert(schema.shopKernels).values({
    id: randomUUID(), name: "", operatorAddress: `0x${randomBytes(20).toString("hex")}`, location: { lat: 0, lng: 0 },
    physicalAddress: "", maxAssuranceTier: 3, publicKey: "", status: "online",
    registeredAt: iso(FROM - DAY), lastHeartbeat: iso(NOW), version: "",
    ...overrides,
  }).returning().get();
}

function capability(kernelId: string) {
  return getStore().db.insert(schema.capabilities).values({
    id: randomUUID(), kernelId, type: "", name: "", materials: [],
    assuranceTiers: [0, 1, 2, 3],
    pricing: { currency: "", baseCost: "", minimum: "" },
    availability: {}, location: { lat: 0, lng: 0 },
  }).returning().get();
}

function job(kernelId: string, capabilityId: string, overrides: Partial<JobInsert> = {}) {
  return getStore().db.insert(schema.jobs).values({
    id: randomUUID(), stepId: randomUUID(), cwmId: randomUUID(), kernelId,
    capabilityId, status: "completed", assignedDevices: [], completedAt: iso(NOW - DAY),
    assuranceTier: 0, ...overrides,
  }).returning().get();
}

function bundle(parent: JobRow, overrides: Partial<BundleInsert> = {}) {
  return getStore().db.insert(schema.evidenceBundles).values({
    id: randomUUID(), jobId: parent.id, stepId: parent.stepId, kernelId: parent.kernelId,
    assuranceTier: 0, bundleHash: "", kernelSignature: { signer: "", algorithm: "", value: "" },
    createdAt: iso(NOW - DAY), ...overrides,
  }).returning().get();
}

function delta(agentId: string) {
  const data = {
    deltaId: randomUUID(), agentId, delta: 10, reason: "step_completed" as const,
    compositionId: randomUUID(), stepIndex: 0, appliedAt: iso(FROM - DAY), appliedBy: "compose-engine",
  };
  return getStore().db.insert(schema.reputationDeltas).values({
    ...data, createdAt: data.appliedAt, data,
  }).returning().get();
}

function reputation(agentId: string, overrides: Partial<ReputationInsert> = {}, withDelta = true) {
  const record = getStore().db.insert(schema.agentReputations).values({
    agentId, kind: "composer", score: 520, positiveContributions: 7,
    negativeContributions: 2, disputesUpheld: 1, disputesRejected: 3,
    lastUpdatedAt: iso(FROM - DAY), createdAt: iso(FROM - 2 * DAY), ...overrides,
  }).returning().get();
  if (withDelta) delta(agentId);
  return record;
}

function samples(count = 5) {
  const subject = kernel();
  const listing = capability(subject.id);
  const jobs = Array.from({ length: count }, () => job(subject.id, listing.id));
  for (const parent of jobs) bundle(parent);
  return { subject, listing, jobs };
}

function rowCounts() {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`);
  return Object.fromEntries(tables.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    return [name, db.get<{ total: number }>(sql.raw(`SELECT COUNT(*) AS total FROM ${quoted}`))!.total];
  }));
}

let app: FastifyInstance;

beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("TENANT_ENFORCE", "false");
  vi.stubEnv("PCC_COMPOSE_EXECUTE_REAL", "false");
  closeStore();
  initStore({ seed: false });
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeStore();
});

describe("read-only reputation profile", () => {
  it("reports stored composition counters and declared tier with explicit limits", async () => {
    const { subject } = samples();
    const record = reputation(subject.operatorAddress, { kind: "operator-kernel" });
    const response = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
    expect(response.statusCode).toBe(200);
    const profile = response.json();
    expect(profile.subject).toEqual({ id: subject.id, kind: "kernel" });
    expect(profile.asOf).toBe(iso(NOW));
    expect(profile.window).toEqual({ days: 30, from: iso(FROM), to: iso(NOW) });
    expect(profile.compositionScore).toMatchObject({
      state: "measured", agentId: subject.operatorAddress, score: record.score,
      positiveContributions: record.positiveContributions, negativeContributions: record.negativeContributions,
      disputesUpheld: record.disputesUpheld, disputesRejected: record.disputesRejected,
      lastUpdatedAt: record.lastUpdatedAt, basis: "operator_composition_deltas_shared_across_kernels",
    });
    expect(profile.compositionScore.rule).toMatch(/lifetime.*not checked/);
    expect(profile.assuranceTier).toMatchObject({ state: "declared", tier: 3, basis: "kernel_record" });
    expect(profile.assuranceTier.rule).toContain("tier is not checked");
    expect(profile.evidenceTiers).toMatchObject({
      state: "measured", total: 5, byTier: { 0: 5, 1: 0, 2: 0, 3: 0 }, basis: "stored_records",
    });
    expect(profile.evidenceTiers.rule).toContain("does not check whether any bundle verified");
    expect(profile.evidenceCompleteness).toMatchObject({
      state: "measured", completedJobs: 5, withEvidence: 5, ratio: 1, basis: "stored_records",
    });
    expect(profile.evidenceCompleteness.rule).toMatch(/counted once.*not checked/);
    expect(profile.uptime).toMatchObject({
      state: "unavailable", reason: "no_heartbeat_history",
      current: { state: "measured", status: "online", lastHeartbeat: iso(NOW), isStale: false, basis: "kernel_record" },
    });
    expect(profile.uptime.rule).toContain("not measured");
    expect(profile.uptime.current.rule).toContain("only flags online kernels");
  });

  it("reads executeComposition's operator credit through every kernel belonging to that operator", async () => {
    const subject = kernel();
    const otherKernel = kernel({ operatorAddress: subject.operatorAddress });
    const listing = capability(subject.id);
    const composition: ComposeResponse = {
      compositionId: randomUUID(), status: "proposed",
      steps: [{
        index: 0, capabilityType: listing.type, capabilityId: listing.id,
        kernelId: subject.id, operatorAddress: subject.operatorAddress,
        estimatedPriceUSD: 10, estimatedDurationMs: 1000, assuranceTier: 1, dependsOn: [],
      }],
      totalPriceUSD: 10, totalDurationMs: 1000, effectiveAssuranceTier: 1,
      budgetUSD: 20, budgetRemainingUSD: 10, optimizedFor: "price",
      proposedAt: iso(NOW), expiresAt: iso(NOW + DAY),
    };
    const execution = await executeComposition(composition, { runStep: () => {} });
    expect(execution.status).toBe("completed");
    expect(execution.stepsExecuted).toBe(1);
    expect(execution.deltasApplied).toHaveLength(2);
    expect(execution.deltasApplied.map(({ agentId }) => agentId)).toEqual([
      subject.operatorAddress, subject.operatorAddress,
    ]);
    const stored = getStore().db.select().from(schema.agentReputations).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ agentId: subject.operatorAddress, kind: "operator-kernel", score: 515 });

    const before = rowCounts();
    for (const id of [subject.id, otherKernel.id]) {
      const response = await app.inject({ method: "GET", url: `/api/reputation/${id}/profile` });
      expect(response.statusCode).toBe(200);
      expect(response.json().subject).toEqual({ id, kind: "kernel" });
      expect(response.json().compositionScore).toMatchObject({
        state: "measured", agentId: subject.operatorAddress, score: 515,
        positiveContributions: 2, negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0,
        basis: "operator_composition_deltas_shared_across_kernels",
      });
    }
    expect(rowCounts()).toEqual(before);
  });

  it("ignores a reputation record under the kernel id when resolving the operator's record", () => {
    const subject = kernel();
    reputation(subject.id, { kind: "operator-kernel", score: 900 });
    expect(readReputationProfile(subject.id, NOW)!.compositionScore).toEqual(unavailable("no_record"));
    const record = reputation(subject.operatorAddress, { kind: "operator-kernel" });
    expect(readReputationProfile(subject.id, NOW)!.compositionScore).toMatchObject({
      state: "measured", agentId: record.agentId, score: record.score,
      basis: "operator_composition_deltas_shared_across_kernels",
    });
  });

  it("withholds shared placeholder scores from unowned kernels without writing across repeated reads", async () => {
    const zeroAddress = `0x${"0".repeat(40)}`;
    const record = reputation(zeroAddress, { kind: "operator-kernel" });
    const subjects = [kernel({ operatorAddress: "" }), kernel({ operatorAddress: zeroAddress })];
    // Closing the in-memory store would discard these fixtures, so repeat the reads.
    const before = rowCounts();
    for (const subject of subjects) {
      const url = `/api/reputation/${subject.id}/profile`;
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      const profile = response.json();
      expect(profile.subject).toEqual({ id: subject.id, kind: "kernel" });
      expect(profile.compositionScore).toEqual(unavailable("no_operator"));
      expect(response.body).not.toContain(`"score":${record.score}`);
      expect(profile.assuranceTier).toMatchObject({ state: "declared", tier: 3, basis: "kernel_record" });
      expect(profile.evidenceTiers).toEqual(unavailable("insufficient_sample"));
      expect(profile.evidenceCompleteness).toEqual(unavailable("insufficient_sample"));
      expect(profile.uptime).toMatchObject({
        reason: "no_heartbeat_history", current: { state: "measured", status: "online", isStale: false },
      });
      expect(rowCounts()).toEqual(before);
      const repeated = await app.inject({ method: "GET", url });
      expect(repeated.statusCode).toBe(200);
      expect(repeated.json()).toEqual(profile);
      expect(rowCounts()).toEqual(before);
    }
    // Only the seeded zero-address record exists; no empty placeholder was created.
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([record]);
  });

  it.each([`0X${"0".repeat(40)}`, " "])("withholds composition records keyed by unowned operator %j", async (operatorAddress) => {
    const record = reputation(operatorAddress, { kind: "operator-kernel" });
    const subject = kernel({ operatorAddress });
    const before = rowCounts();
    const response = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
    expect(response.statusCode).toBe(200);
    expect(response.json().compositionScore).toEqual(unavailable("no_operator"));
    expect(response.body).not.toContain(`"score":${record.score}`);
    expect(rowCounts()).toEqual(before);
  });

  it.each(["positiveContributions", "negativeContributions"] as const)(
    "keeps a zero stored score measured when deltas and %s establish history", async (counter) => {
      const subject = kernel();
      reputation(subject.operatorAddress, {
        kind: "operator-kernel", score: 0, positiveContributions: 0,
        negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0, [counter]: 1,
      });
      const response = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
      expect(response.statusCode).toBe(200);
      expect(response.json().compositionScore).toMatchObject({
        state: "measured", agentId: subject.operatorAddress, score: 0, [counter]: 1,
      });
    },
  );

  it("uses a real operator's stored key without trimming or lowercasing it", () => {
    const operatorAddress = ` 0x${randomBytes(20).toString("hex").toUpperCase()} `;
    const subject = kernel({ operatorAddress });
    const record = reputation(operatorAddress, { kind: "operator-kernel" });
    expect(readReputationProfile(subject.id, NOW)!.compositionScore).toMatchObject({
      state: "measured", agentId: operatorAddress, score: record.score,
    });
  });

  it.each([0, 4, 5])("uses the five-sample threshold for %i stored bundles and completed jobs", (count) => {
    const { subject } = samples(count);
    const profile = readReputationProfile(subject.id, NOW)!;
    if (count < 5) {
      expect(profile.evidenceTiers).toEqual(unavailable("insufficient_sample"));
      expect(profile.evidenceCompleteness).toEqual(unavailable("insufficient_sample"));
    } else {
      expect(profile.evidenceTiers).toMatchObject({ state: "measured", total: 5 });
      expect(profile.evidenceCompleteness).toMatchObject({ state: "measured", completedJobs: 5 });
    }
  });

  it("measures zero coverage when five completed jobs have no stored bundles", () => {
    const subject = kernel();
    const listing = capability(subject.id);
    for (let index = 0; index < 5; index++) job(subject.id, listing.id);
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceTiers).toEqual(unavailable("insufficient_sample"));
    expect(profile.evidenceCompleteness).toMatchObject({
      state: "measured", completedJobs: 5, withEvidence: 0, ratio: 0,
    });
  });

  it("counts the inclusive window by each record's relevant timestamp", () => {
    const subject = kernel();
    const listing = capability(subject.id);
    for (const at of [FROM, NOW, NOW - DAY, NOW - DAY, NOW - DAY]) {
      bundle(job(subject.id, listing.id, { completedAt: iso(at) }), { createdAt: iso(at) });
    }
    for (const at of [iso(FROM - 1), iso(NOW + 1), "", null]) {
      const parent = job(subject.id, listing.id, { completedAt: at });
      bundle(parent, { createdAt: at ?? "" });
    }
    job(subject.id, listing.id, { status: "executing", completedAt: iso(NOW - DAY) });
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceTiers).toMatchObject({ state: "measured", total: 5 });
    expect(profile.evidenceCompleteness).toMatchObject({ state: "measured", completedJobs: 5, withEvidence: 5 });
  });

  it("matches each job's tier, treats absent tier as zero, and counts a covered job once", () => {
    const subject = kernel();
    const listing = capability(subject.id);
    const other = kernel();
    const jobs = [null, 1, 2, 3, 0].map((assuranceTier) => job(subject.id, listing.id, { assuranceTier }));
    // A bundle before the window still covers a job completed in the window.
    bundle(jobs[0], { assuranceTier: 0, createdAt: iso(FROM - DAY) });
    bundle(jobs[1], { assuranceTier: 3 });
    bundle(jobs[1], { assuranceTier: 3 });
    bundle(jobs[1], { assuranceTier: 2 });
    bundle(jobs[2], { assuranceTier: 1 });
    bundle(jobs[3], { assuranceTier: 3, kernelId: other.id });
    bundle(jobs[4], { assuranceTier: 0, createdAt: iso(NOW + 1) });
    // The stored pointer alone does not establish evidence coverage.
    getRepos().jobs.update(jobs[4].id, { evidenceBundleId: randomUUID() });
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceCompleteness).toMatchObject({
      state: "measured", completedJobs: 5, withEvidence: 2, ratio: 2 / 5,
    });
  });

  it("counts bundles by their stored tiers regardless of job completion or bundle verification", () => {
    const subject = kernel();
    const listing = capability(subject.id);
    for (const tier of [0, 1, 2, 3, 3]) {
      bundle(job(subject.id, listing.id, { status: "executing", completedAt: null }), { assuranceTier: tier });
    }
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceTiers).toMatchObject({
      state: "measured", total: 5, byTier: { 0: 1, 1: 1, 2: 1, 3: 2 },
    });
    expect(profile.evidenceCompleteness).toEqual(unavailable("insufficient_sample"));
  });

  it("returns a composition agent's stored record without treating it as a kernel", async () => {
    const record = reputation(randomUUID());
    const response = await app.inject({ method: "GET", url: `/api/reputation/${record.agentId}/profile` });
    expect(response.statusCode).toBe(200);
    const profile = response.json();
    expect(profile.subject).toEqual({ id: record.agentId, kind: "composer" });
    expect(profile.compositionScore).toMatchObject({ state: "measured", score: record.score });
    for (const field of ["assuranceTier", "evidenceTiers", "evidenceCompleteness", "uptime"]) {
      expect(profile[field]).toEqual(unavailable("not_a_kernel"));
    }
  });

  it("presents an operator address as an operator with no kernel-only fields", async () => {
    const subject = kernel();
    const record = reputation(subject.operatorAddress, { kind: "operator-kernel" });
    const response = await app.inject({ method: "GET", url: `/api/reputation/${record.agentId}/profile` });
    expect(response.statusCode).toBe(200);
    const profile = response.json();
    expect(profile.subject).toEqual({ id: record.agentId, kind: "operator" });
    expect(profile.compositionScore).toMatchObject({
      state: "measured", agentId: record.agentId, score: record.score,
      basis: "operator_composition_deltas_shared_across_kernels",
    });
    for (const field of ["assuranceTier", "evidenceTiers", "evidenceCompleteness", "uptime"]) {
      expect(profile[field]).toEqual(unavailable("not_a_kernel"));
    }
  });

  it("leaves a kernel's missing composition record unavailable and unknown subjects absent", async () => {
    const subject = kernel();
    expect(readReputationProfile(subject.id, NOW)!.compositionScore).toEqual(unavailable("no_record"));
    const response = await app.inject({ method: "GET", url: `/api/reputation/${randomUUID()}/profile` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "reputation_profile_not_found" });
  });

  it("keeps an unknown id absent after the legacy lookup creates a neutral placeholder", async () => {
    const id = randomUUID();
    const url = `/api/reputation/${id}/profile`;
    const before = await app.inject({ method: "GET", url });
    expect(before.statusCode).toBe(404);
    const lookup = await app.inject({ method: "GET", url: `/api/reputation/${id}` });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toMatchObject({
      reputation: {
        agentId: id, kind: "operator-kernel", score: 500,
        positiveContributions: 0, negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0,
      },
      recentDeltas: [],
    });
    const counts = rowCounts();
    const after = await app.inject({ method: "GET", url });
    expect(after.statusCode).toBe(before.statusCode);
    expect(after.json()).toEqual(before.json());
    expect(after.headers["cache-control"]).toBe("no-store");
    expect(rowCounts()).toEqual(counts);
  });

  it("keeps a kernel's profile unchanged after a legacy lookup under the kernel id", async () => {
    const subject = kernel();
    const url = `/api/reputation/${subject.id}/profile`;
    const before = await app.inject({ method: "GET", url });
    expect(before.statusCode).toBe(200);
    expect(before.json().compositionScore).toEqual(unavailable("no_record"));
    const lookup = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}` });
    expect(lookup.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url });
    expect(after.statusCode).toBe(before.statusCode);
    expect(after.json()).toEqual(before.json());
  });

  it.each([
    { label: "neither deltas nor counters", withDelta: false, contributions: 0 },
    { label: "counters without deltas", withDelta: false, contributions: 1 },
    { label: "deltas without counters", withDelta: true, contributions: 0 },
  ])("withholds rows with $label from scores and subject existence", async ({ withDelta, contributions }) => {
    const subject = kernel();
    reputation(subject.operatorAddress, {
      kind: "operator-kernel", score: 500, positiveContributions: contributions,
      negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0,
    }, withDelta);
    const response = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
    expect(response.statusCode).toBe(200);
    expect(response.json().compositionScore).toEqual(unavailable("no_history"));
    const direct = await app.inject({ method: "GET", url: `/api/reputation/${subject.operatorAddress}/profile` });
    expect(direct.statusCode).toBe(404);
    expect(direct.json()).toEqual({ error: "reputation_profile_not_found" });
  });

  it.each(["positiveContributions", "negativeContributions", "disputesUpheld", "disputesRejected"] as const)(
    "keeps a neutral stored score measured when deltas and %s establish history", (counter) => {
      const subject = kernel();
      reputation(subject.operatorAddress, {
        kind: "operator-kernel", score: 500, positiveContributions: 0,
        negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0, [counter]: 1,
      });
      expect(readReputationProfile(subject.id, NOW)!.compositionScore).toMatchObject({
        state: "measured", agentId: subject.operatorAddress, score: 500, [counter]: 1,
      });
    },
  );

  it("does not write any table or create a reputation record when profiles are read", async () => {
    const { subject } = samples();
    const record = reputation(randomUUID());
    const before = rowCounts();
    for (const id of [subject.id, record.agentId, randomUUID()]) {
      await app.inject({ method: "GET", url: `/api/reputation/${id}/profile` });
    }
    expect(rowCounts()).toEqual(before);
    expect(getStore().db.select().from(schema.agentReputations).all()).toHaveLength(1);
  });

  it("does not read on-chain quality ratings or job offers", async () => {
    const { subject } = samples();
    const offersRead = vi.spyOn(jobOffers, "getJobOffersStore").mockImplementation(() => { throw new Error(); });
    const qualityRead = vi.spyOn(ReputationRegistryClient.prototype, "getClients").mockImplementation(() => { throw new Error(); });
    const summaryRead = vi.spyOn(ReputationRegistryClient.prototype, "getSummary").mockImplementation(() => { throw new Error(); });
    const ratingsRead = vi.spyOn(getRepos().ratings, "aggregateForOperator").mockImplementation(() => { throw new Error(); });
    const response = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
    expect(response.statusCode).toBe(200);
    expect(response.json().qualityRating).toEqual({ ...unavailable("not_read"), see: "GET /api/registry/reputation/:entityId" });
    expect(response.json().responseTime).toEqual(unavailable("not_measured"));
    for (const reader of [offersRead, qualityRead, summaryRead, ratingsRead]) expect(reader).not.toHaveBeenCalled();
  });

  it("adds no-store to this route and leaves the sibling route's caching behavior intact", async () => {
    const { subject } = samples();
    const profile = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
    const sibling = await app.inject({ method: "GET", url: `/api/reputation/${subject.id}/deltas` });
    expect(profile.headers["cache-control"]).toBe("no-store");
    expect(sibling.statusCode).toBe(200);
    expect(sibling.headers["cache-control"]).toBeUndefined();
  });

  it("stays behind the real API key gate", async () => {
    const subject = kernel();
    const gated = Fastify({ logger: false });
    await gated.register(apiGate);
    await gated.register(reputationRoutes);
    try {
      const response = await gated.inject({ method: "GET", url: `/api/reputation/${subject.id}/profile` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toBe("api_key_required");
    } finally {
      await gated.close();
    }
  });
});

describe("source failures and tenant enforcement", () => {
  it("isolates an unreadable job source from bundle counts and other fields", () => {
    const { subject } = samples();
    vi.spyOn(getRepos().jobs, "findByKernelAndStatus").mockImplementation(() => { throw new Error(); });
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceCompleteness).toEqual(unavailable("source_unreadable"));
    expect(profile.evidenceTiers).toMatchObject({ state: "measured", total: 5 });
    expect(profile.assuranceTier.state).toBe("declared");
    expect(profile.uptime).toMatchObject({ reason: "no_heartbeat_history", current: { isStale: false } });
  });

  it("marks both bundle-dependent fields unavailable when the bundle source throws", () => {
    const { subject } = samples();
    reputation(subject.operatorAddress, { kind: "operator-kernel" });
    vi.spyOn(getRepos().evidence, "findByKernel").mockImplementation(() => { throw new Error(); });
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceTiers).toEqual(unavailable("source_unreadable"));
    expect(profile.evidenceCompleteness).toEqual(unavailable("source_unreadable"));
    expect(profile.compositionScore.state).toBe("measured");
    expect(profile.assuranceTier.state).toBe("declared");
  });

  it.each(["agent_reputations", "reputation_deltas"])("isolates unreadable %s from readable kernel fields", (table) => {
    const { subject } = samples();
    reputation(subject.operatorAddress, { kind: "operator-kernel" });
    getStore().db.run(sql.raw(`DROP TABLE ${table}`));
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.compositionScore).toEqual(unavailable("source_unreadable"));
    expect(profile.assuranceTier.state).toBe("declared");
    expect(profile.evidenceTiers).toMatchObject({ state: "measured", total: 5 });
    expect(profile.evidenceCompleteness).toMatchObject({ state: "measured", completedJobs: 5 });
  });

  it("does not claim an agent is not a kernel when the kernel lookup throws", () => {
    const record = reputation(randomUUID());
    vi.spyOn(getRepos().kernels, "findById").mockImplementation(() => { throw new Error(); });
    const profile = readReputationProfile(record.agentId, NOW)!;
    expect(profile.compositionScore.state).toBe("measured");
    for (const field of [profile.assuranceTier, profile.evidenceTiers, profile.evidenceCompleteness, profile.uptime]) {
      expect(field).toEqual(unavailable("source_unreadable"));
    }
  });

  it("keeps the missing heartbeat-history claim when current liveness cannot be read", () => {
    const { subject } = samples();
    vi.spyOn(getRepos().capabilities, "findByKernel").mockImplementation(() => { throw new Error(); });
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.uptime).toMatchObject({
      state: "unavailable", reason: "no_heartbeat_history",
      current: { state: "unavailable", reason: "source_unreadable", status: "online", lastHeartbeat: iso(NOW) },
    });
    expect(profile.uptime).not.toHaveProperty("current.isStale");
    expect(profile.evidenceTiers.state).toBe("measured");
  });

  it("returns 503 instead of a false 404 when existence cannot be established", async () => {
    vi.spyOn(getRepos().kernels, "findById").mockImplementation(() => { throw new Error(); });
    const response = await app.inject({ method: "GET", url: `/api/reputation/${randomUUID()}/profile` });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "source_unreadable" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it.each(["agent_reputations", "reputation_deltas"])("returns 503 when %s prevents establishing a non-kernel subject", async (table) => {
    const record = reputation(randomUUID());
    getStore().db.run(sql.raw(`DROP TABLE ${table}`));
    const response = await app.inject({ method: "GET", url: `/api/reputation/${record.agentId}/profile` });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "source_unreadable" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("withholds kernel counts without reading jobs or bundles under tenant enforcement", () => {
    const { subject } = samples();
    vi.stubEnv("TENANT_ENFORCE", "true");
    const jobs = vi.spyOn(getRepos().jobs, "findByKernelAndStatus").mockImplementation(() => { throw new Error(); });
    const bundles = vi.spyOn(getRepos().evidence, "findByKernel").mockImplementation(() => { throw new Error(); });
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.evidenceTiers).toEqual(unavailable("tenant_scoped"));
    expect(profile.evidenceCompleteness).toEqual(unavailable("tenant_scoped"));
    expect(jobs).not.toHaveBeenCalled();
    expect(bundles).not.toHaveBeenCalled();
    expect(profile.assuranceTier.state).toBe("declared");
    expect(profile.uptime).toMatchObject({ reason: "no_heartbeat_history", current: { isStale: false } });
  });
});

describe("current liveness uses the shared staleness rule", () => {
  it.each([
    { listed: true, status: "online", heartbeat: iso(NOW - 6 * 60 * 60 * 1000), stale: false },
    { listed: false, status: "online", heartbeat: iso(NOW - 6 * 60 * 60 * 1000), stale: true },
    { listed: true, status: "online", heartbeat: iso(NOW - 25 * 60 * 60 * 1000), stale: true },
    { listed: false, status: "online", heartbeat: "", stale: true },
    { listed: true, status: "online", heartbeat: "invalid", stale: true },
    { listed: false, status: "offline", heartbeat: "", stale: false },
    { listed: false, status: "maintenance", heartbeat: iso(FROM), stale: false },
  ])("reports current liveness for $status, listed=$listed, stale=$stale", ({ listed, status, heartbeat, stale }) => {
    const subject = kernel({ status, lastHeartbeat: heartbeat });
    if (listed) capability(subject.id);
    expect(readReputationProfile(subject.id, NOW)!.uptime).toMatchObject({
      state: "unavailable", reason: "no_heartbeat_history",
      current: { state: "measured", status, lastHeartbeat: heartbeat, isStale: stale },
    });
  });
});
