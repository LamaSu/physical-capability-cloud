import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompositionStepDispute, ReputationDelta } from "@pcc/spec";
import { eq, schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import {
  applyDelta,
  finalizeReputation,
  recordStepOutcome,
  reputationRoutes,
} from "../routes/reputation.js";
import { actAsAdministrator } from "./act-as-administrator.js";

const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const UNOWNED_IDS = ["", "   ", ZERO_ADDRESS, `0X${"0".repeat(40)}`];
const AGENT_A = `0x${"a".repeat(40)}`;
const AGENT_B = `0x${"b".repeat(40)}`;
const TIMESTAMP = "2026-12-16T12:00:00.000Z";

function rowCounts() {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`);
  return Object.fromEntries(tables.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    return [name, db.get<{ total: number }>(sql.raw(`SELECT COUNT(*) AS total FROM ${quoted}`))!.total];
  }));
}

function step(compositionId: string, stepIndex: number, agentId: string) {
  return {
    compositionId, stepIndex, agentId, status: "success" as const,
    capabilityId: "cap-synthetic",
    startedAt: TIMESTAMP, completedAt: TIMESTAMP,
  };
}

function reputation(agentId: string) {
  return getStore().db.select().from(schema.agentReputations)
    .where(eq(schema.agentReputations.agentId, agentId)).get();
}

function deltas(agentId: string) {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.agentId, agentId)).all();
}

function expectNoReputation(agentId: string) {
  expect(reputation(agentId)).toBeUndefined();
  expect(deltas(agentId)).toEqual([]);
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
  actAsAdministrator(app);
  return app;
}

let directory: string;
let app: FastifyInstance;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-apply-delta-"));
  const dbPath = join(directory, "pcc.sqlite");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  vi.stubEnv("TENANT_ENFORCE", "false");
  closeStore();
  initStore({ seed: false });
  app = await buildApp();
});

afterEach(async () => {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("applyDelta ownership", () => {
  it.each(UNOWNED_IDS)("returns null and writes nothing for unowned id %j", (agentId) => {
    const before = rowCounts();
    expect(before).toMatchObject({ agent_reputations: 0, reputation_deltas: 0 });

    expect(applyDelta(agentId, 10, "step_completed")).toBeNull();

    expect(rowCounts()).toEqual(before);
    expectNoReputation(agentId);
  });

  it("still records a delta and score for an owned id", () => {
    const delta = applyDelta(AGENT_B, 10, "step_completed");

    expect(delta).toMatchObject({ agentId: AGENT_B, delta: 10, reason: "step_completed" });
    expect(rowCounts()).toMatchObject({ agent_reputations: 1, reputation_deltas: 1 });
    expect(reputation(AGENT_B)).toMatchObject({ agentId: AGENT_B, score: 510, positiveContributions: 1 });
    expect(deltas(AGENT_B)).toMatchObject([{ agentId: AGENT_B, delta: 10, reason: "step_completed" }]);
    expect(deltas(AGENT_B).map(({ data }) => data)).toEqual([delta]);
  });

  it.each([ZERO_ADDRESS, "   "])("rejects a dispute filed by unowned id %j without penalizing it", async (disputerId) => {
    const compositionId = "comp-unowned-filer";
    expect(recordStepOutcome(step(compositionId, 0, AGENT_A)).ok).toBe(true);
    const filed = await app.inject({
      method: "POST",
      url: `/api/compositions/${compositionId}/disputes`,
      payload: {
        disputerId, stepIndex: 0, reason: "wrong_output",
        description: "Synthetic step output dispute.",
      },
    });
    expect(filed.statusCode).toBe(201);
    const disputeId = filed.json().dispute.disputeId;
    const resolved = await app.inject({
      method: "POST",
      url: `/api/disputes/${disputeId}/resolve`,
      payload: {
        resolverId: "arbiter-synthetic", decision: "rejected", resolutionNote: "Synthetic resolution.",
      },
    });
    expect(resolved.statusCode).toBe(200);
    const body = resolved.json<{ dispute: CompositionStepDispute; deltasApplied: ReputationDelta[] }>();

    expect(body.deltasApplied.map(({ agentId, reason, delta }) => ({ agentId, reason, delta })))
      .toEqual([{ agentId: AGENT_A, reason: "dispute_rejected", delta: 5 }]);
    expect(body.dispute.reputationDeltasApplied).toEqual([body.deltasApplied[0].deltaId]);
    expect(body.dispute).toMatchObject({ disputerId, status: "rejected" });
    expect(getStore().db.select().from(schema.compositionStepDisputes)
      .where(eq(schema.compositionStepDisputes.disputeId, disputeId)).get())
      .toMatchObject({ status: "rejected", data: body.dispute });
    expectNoReputation(disputerId);
    expect(reputation(AGENT_A)).toMatchObject({ score: 505, disputesUpheld: 0, disputesRejected: 1 });
    expect(deltas(AGENT_A)).toMatchObject([{ agentId: AGENT_A, delta: 5, data: body.deltasApplied[0] }]);
    expect(rowCounts()).toMatchObject({
      composition_step_outcomes: 1, composition_step_disputes: 1,
      agent_reputations: 1, reputation_deltas: 1,
    });
  });

  it("finalizes mixed ownership once, returning and storing only owned deltas", () => {
    const compositionId = "comp-mixed-ownership";
    expect(recordStepOutcome(step(compositionId, 0, AGENT_A)).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 1, ZERO_ADDRESS)).ok).toBe(true);

    const applied = finalizeReputation(compositionId);

    expect(applied.map(({ agentId, reason, delta }) => ({ agentId, reason, delta }))).toEqual([
      { agentId: AGENT_A, reason: "step_completed", delta: 10 },
      { agentId: AGENT_A, reason: "composition_completed", delta: 5 },
    ]);
    expect(getStore().db.select().from(schema.agentReputations).all())
      .toMatchObject([{ agentId: AGENT_A, score: 515 }]);
    expect(deltas(AGENT_A).map(({ data }) => data)).toEqual(applied);
    expectNoReputation(ZERO_ADDRESS);
    const outcomes = getStore().db.select().from(schema.compositionStepOutcomes)
      .where(eq(schema.compositionStepOutcomes.compositionId, compositionId))
      .orderBy(schema.compositionStepOutcomes.stepIndex).all();
    expect(outcomes).toHaveLength(2);
    for (const outcome of outcomes) {
      expect(outcome.finalReputationApplied).toBe(true);
      expect(outcome.data.finalReputationApplied).toBe(true);
    }
    expect(outcomes[0].data.reputationDelta).toBe(10);
    expect(outcomes[1].data.reputationDelta).toBeUndefined();
    const before = rowCounts();
    expect(before).toMatchObject({ composition_step_outcomes: 2, agent_reputations: 1, reputation_deltas: 2 });
    expect(finalizeReputation(compositionId)).toEqual([]);
    expect(rowCounts()).toEqual(before);
  });

  it("preserves owned scores and delta attribution through restart and a fresh read", async () => {
    const deltaA = applyDelta(AGENT_A, -1000, "manual_adjustment");
    const deltaB = applyDelta(AGENT_B, -50, "dispute_upheld");
    expect(deltaA).toMatchObject({ agentId: AGENT_A, delta: -1000, reason: "manual_adjustment" });
    expect(deltaB).toMatchObject({ agentId: AGENT_B, delta: -50, reason: "dispute_upheld" });
    expect(applyDelta(ZERO_ADDRESS, 10, "step_completed")).toBeNull();
    expect(reputation(AGENT_A)).toMatchObject({ agentId: AGENT_A, score: 0 });
    expect(reputation(AGENT_B)).toMatchObject({ agentId: AGENT_B, score: 450 });
    const before = rowCounts();
    expect(before).toMatchObject({ agent_reputations: 2, reputation_deltas: 2 });

    await app.close();
    closeStore();
    initStore({ seed: false });

    expect(rowCounts()).toEqual(before);
    expect(reputation(AGENT_A)).toMatchObject({ agentId: AGENT_A, score: 0 });
    expect(reputation(AGENT_B)).toMatchObject({ agentId: AGENT_B, score: 450 });
    expect(deltas(AGENT_A)).toMatchObject([{ agentId: AGENT_A, delta: -1000, reason: "manual_adjustment" }]);
    expect(deltas(AGENT_B)).toMatchObject([{ agentId: AGENT_B, delta: -50, reason: "dispute_upheld" }]);
    expect(deltas(AGENT_A).map(({ data }) => data)).toEqual([deltaA]);
    expect(deltas(AGENT_B).map(({ data }) => data)).toEqual([deltaB]);
    expectNoReputation(ZERO_ADDRESS);
    app = await buildApp();
    const response = await app.inject({ method: "GET", url: `/api/reputation/${AGENT_A}` });
    expect(response.statusCode).toBe(200);
    expect(response.json().reputation).toMatchObject({ agentId: AGENT_A, score: 0 });
    expect(response.json().recentDeltas).toEqual([deltaA]);
    expect(rowCounts()).toEqual(before);
  });
});
