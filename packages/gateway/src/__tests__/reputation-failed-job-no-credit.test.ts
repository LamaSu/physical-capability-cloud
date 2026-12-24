import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReputationDelta } from "@pcc/spec";
import { eq, schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import { finalizeReputation, recordStepOutcome, reputationRoutes } from "../routes/reputation.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const iso = (time: number) => new Date(time).toISOString();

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

function outcomes(compositionId: string) {
  return getStore().db.select().from(schema.compositionStepOutcomes)
    .where(eq(schema.compositionStepOutcomes.compositionId, compositionId))
    .orderBy(schema.compositionStepOutcomes.stepIndex).all();
}

function reputation(agentId: string) {
  return getStore().db.select().from(schema.agentReputations)
    .where(eq(schema.agentReputations.agentId, agentId)).get();
}

/** Stored deltas for an agent, oldest first, reduced to the fields under test. */
function deltaRows(agentId: string) {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.agentId, agentId))
    .orderBy(schema.reputationDeltas.seq).all()
    .map(({ reason, delta, compositionId, stepIndex }) => ({ reason, delta, compositionId, stepIndex }));
}

function compositionRows(compositionId: string) {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.compositionId, compositionId)).all();
}

function brief(deltas: ReputationDelta[]) {
  return deltas.map(({ agentId, reason, delta, stepIndex }) => ({ agentId, reason, delta, stepIndex }));
}

function expectRepeatNoop(compositionId: string) {
  const before = rowCounts();
  expect(finalizeReputation(compositionId)).toEqual([]);
  expect(rowCounts()).toEqual(before);
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
  return app;
}

let directory: string;
let dbPath: string;
let app: FastifyInstance;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-failed-job-"));
  dbPath = join(directory, "pcc.sqlite");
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

describe("a step completed in a composition that fails keeps no completion credit", () => {
  it("settles the success step with a zero step_completed delta and still debits the failed step", () => {
    const compositionId = "comp-fail-zero";
    expect(recordStepOutcome(step(compositionId, 0, "op-a", "success")).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 1, "op-b", "failed")).ok).toBe(true);

    const deltas = finalizeReputation(compositionId, "engine-synthetic");
    expect(deltas).toHaveLength(2);
    expect(brief(deltas)).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(deltas[0].appliedBy).toBe("engine-synthetic");

    expect(reputation("op-a")).toMatchObject({ score: 500, positiveContributions: 0, negativeContributions: 0 });
    expect(reputation("op-b")).toMatchObject({ score: 485, positiveContributions: 0, negativeContributions: 1 });
    expect(deltaRows("op-a")).toEqual([{ reason: "step_completed", delta: 0, compositionId, stepIndex: 0 }]);
    expect(deltaRows("op-b")).toEqual([{ reason: "step_failed", delta: -15, compositionId, stepIndex: 1 }]);
    const compRows = compositionRows(compositionId);
    expect(compRows).toHaveLength(2);
    expect(compRows.filter((r) => r.reason === "composition_completed")).toHaveLength(0);

    const stored = outcomes(compositionId);
    expect(stored).toHaveLength(2);
    for (const outcome of stored) {
      expect(outcome.finalReputationApplied).toBe(true);
      expect(outcome.data.finalReputationApplied).toBe(true);
    }
    expect(stored[0].data.reputationDelta).toBe(0);
    expect(stored[1].data.reputationDelta).toBe(-15);
    expect(rowCounts()).toMatchObject({
      composition_step_outcomes: 2, agent_reputations: 2, reputation_deltas: 2,
    });

    expectRepeatNoop(compositionId);
    expect(reputation("op-a")!.score).toBe(500);
    expect(reputation("op-b")!.score).toBe(485);
  });

  it("reverses a step credit once when the composition fails after that step was finalized", () => {
    const compositionId = "comp-late-fail";
    expect(recordStepOutcome(step(compositionId, 0, "op-a", "success")).ok).toBe(true);

    // At this point the composition is all-success, so the unchanged bonus rule
    // also pays composition_completed +5 (this change does not revert it).
    const first = finalizeReputation(compositionId, "engine-synthetic");
    expect(brief(first)).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 10, stepIndex: 0 },
      { agentId: "op-a", reason: "composition_completed", delta: 5, stepIndex: undefined },
    ]);
    expect(reputation("op-a")!.score).toBe(515);
    expect(outcomes(compositionId)[0].data.reputationDelta).toBe(10);

    expect(recordStepOutcome(step(compositionId, 1, "op-b", "failed")).ok).toBe(true);
    const second = finalizeReputation(compositionId, "engine-synthetic");
    expect(second).toHaveLength(2);
    expect(brief(second)).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -10, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(second[0]).toMatchObject({
      compositionId,
      appliedBy: "engine-synthetic",
      note: "revert step_completed credit: composition failed",
    });

    // The +10 is gone; the earlier +5 bonus is left as recorded.
    expect(reputation("op-a")).toMatchObject({ score: 505, positiveContributions: 2, negativeContributions: 1 });
    expect(reputation("op-b")).toMatchObject({ score: 485, negativeContributions: 1 });
    expect(deltaRows("op-a")).toEqual([
      { reason: "step_completed", delta: 10, compositionId, stepIndex: 0 },
      { reason: "composition_completed", delta: 5, compositionId, stepIndex: null },
      { reason: "manual_adjustment", delta: -10, compositionId, stepIndex: 0 },
    ]);
    expect(deltaRows("op-b")).toEqual([{ reason: "step_failed", delta: -15, compositionId, stepIndex: 1 }]);

    const stored = outcomes(compositionId);
    expect(stored).toHaveLength(2);
    expect(stored[0].data.reputationDelta).toBe(0);
    expect(stored[0].data.finalReputationApplied).toBe(true);
    expect(stored[1].data.reputationDelta).toBe(-15);
    expect(rowCounts()).toMatchObject({
      composition_step_outcomes: 2, agent_reputations: 2, reputation_deltas: 4,
    });

    expectRepeatNoop(compositionId);
    expect(reputation("op-a")!.score).toBe(505);
    expect(reputation("op-b")!.score).toBe(485);
  });

  it("applies the same rule through POST /api/compositions/:id/finalize-reputation", async () => {
    const compositionId = "comp-fail-http";
    for (const payload of [step(compositionId, 0, "op-a", "success"), step(compositionId, 1, "op-b", "failed")]) {
      const res = await app.inject({
        method: "POST", url: `/api/compositions/${compositionId}/step-outcome`, payload,
      });
      expect(res.statusCode).toBe(201);
    }

    const res = await app.inject({
      method: "POST",
      url: `/api/compositions/${compositionId}/finalize-reputation`,
      payload: { finalizerId: "engine-http" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ stepsFinalized: number; deltasApplied: ReputationDelta[]; affectedAgents: string[] }>();
    expect(body.stepsFinalized).toBe(2);
    expect(brief(body.deltasApplied)).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(body.affectedAgents).toEqual(["op-a", "op-b"]);

    const a = await app.inject({ method: "GET", url: "/api/reputation/op-a" });
    expect(a.json().reputation.score).toBe(500);
    const b = await app.inject({ method: "GET", url: "/api/reputation/op-b" });
    expect(b.json().reputation.score).toBe(485);
    expect(compositionRows(compositionId).filter((r) => r.reason === "composition_completed")).toHaveLength(0);
    expect(outcomes(compositionId)[0].data.reputationDelta).toBe(0);

    const before = rowCounts();
    const again = await app.inject({
      method: "POST",
      url: `/api/compositions/${compositionId}/finalize-reputation`,
      payload: { finalizerId: "engine-http" },
    });
    expect(again.json()).toMatchObject({ stepsFinalized: 0, deltasApplied: [] });
    expect(rowCounts()).toEqual(before);
  });

  it("writes nothing for a zero-address success step and keeps an owned zero delta after reopening", async () => {
    const compositionId = "comp-fail-unowned";
    expect(recordStepOutcome(step(compositionId, 0, ZERO_ADDRESS, "success")).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 1, "op-a", "success")).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 2, "op-b", "failed")).ok).toBe(true);

    const deltas = finalizeReputation(compositionId);
    expect(brief(deltas)).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 1 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 2 },
    ]);
    expect(reputation(ZERO_ADDRESS)).toBeUndefined();
    expect(deltaRows(ZERO_ADDRESS)).toEqual([]);
    const stored = outcomes(compositionId);
    expect(stored).toHaveLength(3);
    expect(stored[0].data.finalReputationApplied).toBe(true);
    expect(stored[0].data.reputationDelta).toBeUndefined();
    expect(stored[1].data.reputationDelta).toBe(0);

    const before = rowCounts();
    expect(before).toMatchObject({
      composition_step_outcomes: 3, agent_reputations: 2, reputation_deltas: 2,
    });

    closeStore();
    vi.stubEnv("DATABASE_URL", dbPath);
    vi.stubEnv("PCC_DB_PATH", dbPath);
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);

    const res = await app.inject({ method: "GET", url: "/api/reputation/op-a" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ reputation: { score: number }; recentDeltas: ReputationDelta[] }>();
    expect(body.reputation.score).toBe(500);
    expect(body.recentDeltas).toHaveLength(1);
    expect(body.recentDeltas[0]).toMatchObject({
      agentId: "op-a", reason: "step_completed", delta: 0, compositionId, stepIndex: 1,
    });
    expect(reputation(ZERO_ADDRESS)).toBeUndefined();
    expect(deltaRows(ZERO_ADDRESS)).toEqual([]);
    expect(rowCounts()).toEqual(before);
    expectRepeatNoop(compositionId);
  });
});
