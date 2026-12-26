import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompositionStepDispute, ReputationDelta } from "@pcc/spec";
import { eq, schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import { readReputationProfile } from "../readmodels/reputation-profile.js";
import { recordStepOutcome, reputationRoutes } from "../routes/reputation.js";
import { actAsAdministrator } from "./act-as-administrator.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const FROM = NOW - 30 * DAY;
const UNOWNED_IDS = ["", "   ", `0x${"0".repeat(40)}`, `0X${"0".repeat(40)}`];
const iso = (time: number) => new Date(time).toISOString();

type KernelInsert = typeof schema.shopKernels.$inferInsert;

function kernel(overrides: Partial<KernelInsert> = {}) {
  return getStore().db.insert(schema.shopKernels).values({
    id: randomUUID(), name: "", operatorAddress: `0x${randomBytes(20).toString("hex")}`, location: { lat: 0, lng: 0 },
    physicalAddress: "", maxAssuranceTier: 3, publicKey: "", status: "online",
    registeredAt: iso(FROM - DAY), lastHeartbeat: iso(NOW), version: "",
    ...overrides,
  }).returning().get();
}

function rowCounts() {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`);
  return Object.fromEntries(tables.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    return [name, db.get<{ total: number }>(sql.raw(`SELECT COUNT(*) AS total FROM ${quoted}`))!.total];
  }));
}

function step(compositionId: string, stepIndex: number, agentId: string, status: "success" | "failed") {
  return {
    compositionId, stepIndex, agentId, status,
    capabilityId: "cap-synthetic",
    startedAt: iso(NOW - 60_000), completedAt: iso(NOW),
  };
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
  actAsAdministrator(app);
  return app;
}

async function resolveStepDispute(compositionId: string, decision: "upheld" | "rejected") {
  const filed = await app.inject({
    method: "POST",
    url: `/api/compositions/${compositionId}/disputes`,
    payload: {
      disputerId: "filer-1", stepIndex: 0, reason: "wrong_output",
      description: "Synthetic step output dispute.",
    },
  });
  expect(filed.statusCode).toBe(201);
  expect(filed.json().dispute.status).toBe("pending");
  const disputeId = filed.json().dispute.disputeId;

  const resolved = await app.inject({
    method: "POST",
    url: `/api/disputes/${disputeId}/resolve`,
    payload: { resolverId: "arbiter-1", decision, resolutionNote: "Synthetic resolution." },
  });
  expect(resolved.statusCode).toBe(200);
  const body = resolved.json<{ dispute: CompositionStepDispute; deltasApplied: ReputationDelta[] }>();
  expect(body.dispute).toMatchObject({
    disputeId, status: decision, resolverId: "arbiter-1", resolvedAt: expect.any(String),
  });
  expect(getStore().db.select().from(schema.compositionStepDisputes)
    .where(eq(schema.compositionStepDisputes.disputeId, disputeId)).get()).toMatchObject({
    status: decision, resolvedAt: body.dispute.resolvedAt, data: body.dispute,
  });
  return body;
}

let directory: string;
let app: FastifyInstance;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-dispute-"));
  const dbPath = join(directory, "pcc.sqlite");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  vi.stubEnv("TENANT_ENFORCE", "false");
  closeStore();
  initStore({ seed: false });
  app = await buildApp();
});

afterEach(async () => {
  await app.close();
  closeStore();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("composition dispute resolution with unowned operators", () => {
  it.each(UNOWNED_IDS)("upholds a dispute for unowned id %j without reputation", async (agentId) => {
    const compositionId = `comp-upheld-${randomUUID()}`;
    expect(recordStepOutcome(step(compositionId, 0, agentId, "success")).ok).toBe(true);
    expect(rowCounts()).toMatchObject({ agent_reputations: 0, reputation_deltas: 0 });

    const body = await resolveStepDispute(compositionId, "upheld");

    expect(body.deltasApplied).toEqual([]);
    expect(body.dispute.reputationDeltasApplied).toEqual([]);
    expect(rowCounts()).toMatchObject({ agent_reputations: 0, reputation_deltas: 0 });
  });

  it.each(UNOWNED_IDS)("rejects a dispute for unowned id %j and penalizes only the filer", async (agentId) => {
    const compositionId = `comp-rejected-${randomUUID()}`;
    expect(recordStepOutcome(step(compositionId, 0, agentId, "success")).ok).toBe(true);

    const body = await resolveStepDispute(compositionId, "rejected");

    expect(body.deltasApplied.map(({ agentId, reason, delta }) => ({ agentId, reason, delta })))
      .toEqual([{ agentId: "filer-1", reason: "dispute_rejected", delta: -5 }]);
    expect(body.dispute.reputationDeltasApplied).toEqual(body.deltasApplied.map((d) => d.deltaId));
    expect(rowCounts()).toMatchObject({ agent_reputations: 1, reputation_deltas: 1 });
    expect(getStore().db.select().from(schema.agentReputations)
      .where(eq(schema.agentReputations.agentId, agentId)).get()).toBeUndefined();
    expect(getStore().db.select().from(schema.reputationDeltas)
      .where(eq(schema.reputationDeltas.agentId, agentId)).all()).toEqual([]);
    expect(getStore().db.select().from(schema.agentReputations).all()).toMatchObject([
      { agentId: "filer-1", score: 495, disputesUpheld: 0, disputesRejected: 0 },
    ]);
  });

  it("still applies the upheld delta and counter to an owned agent", async () => {
    const compositionId = "comp-owned-upheld";
    const agentId = `0x${"a".repeat(40)}`;
    expect(recordStepOutcome(step(compositionId, 0, agentId, "success")).ok).toBe(true);

    const body = await resolveStepDispute(compositionId, "upheld");

    expect(body.deltasApplied).toMatchObject([{ agentId, reason: "dispute_upheld", delta: -50 }]);
    expect(getStore().db.select().from(schema.agentReputations).all()).toMatchObject([
      { agentId, score: 450, disputesUpheld: 1, disputesRejected: 0 },
    ]);
    expect(rowCounts()).toMatchObject({ agent_reputations: 1, reputation_deltas: 1 });
  });

  it("keeps unowned profiles unavailable without changing row counts after reopening the store", async () => {
    const unowned = [];
    for (const agentId of UNOWNED_IDS) {
      unowned.push(kernel({ operatorAddress: agentId }));
      for (const decision of ["upheld", "rejected"] as const) {
        const compositionId = `comp-restart-${decision}-${randomUUID()}`;
        expect(recordStepOutcome(step(compositionId, 0, agentId, "success")).ok).toBe(true);
        await resolveStepDispute(compositionId, decision);
      }
    }
    const before = rowCounts();
    expect(before).toMatchObject({
      composition_step_outcomes: 8, composition_step_disputes: 8, shop_kernels: 4,
      agent_reputations: 1, reputation_deltas: 4,
    });

    closeStore();
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);
    for (const subject of unowned) {
      const profile = readReputationProfile(subject.id, NOW);
      expect(profile).toBeDefined();
      expect(profile!.compositionScore).toEqual({ state: "unavailable", reason: "no_operator" });
      expect(rowCounts()).toEqual(before);
    }
  });
});
