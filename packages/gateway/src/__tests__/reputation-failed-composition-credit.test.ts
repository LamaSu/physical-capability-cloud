import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReputationDelta } from "@pcc/spec";
import { and, eq, schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import {
  _seedReputationForTests,
  finalizeReputation,
  recordStepOutcome,
  reputationRoutes,
} from "../routes/reputation.js";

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

function record(compositionId: string, stepIndex: number, agentId: string, status: "success" | "failed") {
  expect(recordStepOutcome(step(compositionId, stepIndex, agentId, status)).ok).toBe(true);
}

function outcomes(compositionId: string) {
  return getStore().db.select().from(schema.compositionStepOutcomes)
    .where(eq(schema.compositionStepOutcomes.compositionId, compositionId))
    .orderBy(schema.compositionStepOutcomes.stepIndex).all();
}

function score(agentId: string): number | undefined {
  return getStore().db.select().from(schema.agentReputations)
    .where(eq(schema.agentReputations.agentId, agentId)).get()?.score;
}

function deltaRows(agentId: string) {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.agentId, agentId))
    .orderBy(schema.reputationDeltas.seq).all()
    .map(({ reason, delta, compositionId, stepIndex }) => ({ reason, delta, compositionId, stepIndex }));
}

function bonusRows(compositionId: string) {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(and(
      eq(schema.reputationDeltas.compositionId, compositionId),
      eq(schema.reputationDeltas.reason, "composition_completed"),
    )).all();
}

const brief = (deltas: ReputationDelta[]) =>
  deltas.map(({ agentId, reason, delta, stepIndex, note }) => ({ agentId, reason, delta, stepIndex, note }));

function expectRepeatNoop(compositionId: string) {
  const before = rowCounts();
  expect(finalizeReputation(compositionId)).toEqual([]);
  expect(rowCounts()).toEqual(before);
}

function seed(agentId: string, value: number) {
  _seedReputationForTests({
    agentId, kind: "operator-kernel", score: value,
    positiveContributions: 0, negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0,
    lastUpdatedAt: iso(NOW),
  });
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
  return app;
}

const STEP_REVERSED = "step credit reversed: composition failed";
const BONUS_REVERSED = "completion bonus reversed: composition failed";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-failed-comp-"));
  const dbPath = join(directory, "pcc.sqlite");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  closeStore();
  initStore({ seed: false });
});

afterEach(() => {
  closeStore();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/** Late failure: op-a's step 0 is credited first, op-b's failed step 1 arrives afterwards. */
function lateFailure(compositionId: string) {
  record(compositionId, 0, "op-a", "success");
  const first = finalizeReputation(compositionId);
  record(compositionId, 1, "op-b", "failed");
  const second = finalizeReputation(compositionId);
  return { first, second };
}

describe("a composition that fails keeps no completion credit", () => {
  it("A. one finalize after the failure settles the success step at 0 and pays no bonus", () => {
    const compositionId = "comp-a";
    record(compositionId, 0, "op-a", "success");
    record(compositionId, 1, "op-b", "failed");

    const deltas = finalizeReputation(compositionId);
    expect(brief(deltas)).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0, note: undefined },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1, note: undefined },
    ]);
    expect(deltaRows("op-a")).toEqual([
      { reason: "step_completed", delta: 0, compositionId, stepIndex: 0 },
    ]);
    expect(score("op-a")).toBe(500);
    expect(score("op-b")).toBe(485);
    expect(bonusRows(compositionId)).toEqual([]);

    const stored = outcomes(compositionId);
    expect(stored.map((o) => o.data.reputationDelta)).toEqual([0, -15]);
    expect(stored.every((o) => o.finalReputationApplied && o.data.finalReputationApplied)).toBe(true);

    expectRepeatNoop(compositionId);
  });

  it("B. a failure recorded after an earlier finalize reverses the step credit and the bonus once", () => {
    const compositionId = "comp-b";
    record(compositionId, 0, "op-a", "success");
    const first = finalizeReputation(compositionId);
    expect(brief(first).map(({ reason, delta }) => ({ reason, delta }))).toEqual([
      { reason: "step_completed", delta: 10 },
      { reason: "composition_completed", delta: 5 },
    ]);
    expect(score("op-a")).toBe(515);

    record(compositionId, 1, "op-b", "failed");
    const second = finalizeReputation(compositionId);
    expect(brief(second)).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -10, stepIndex: 0, note: STEP_REVERSED },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1, note: undefined },
      { agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: undefined, note: BONUS_REVERSED },
    ]);
    expect(second.every((d) => d.compositionId === compositionId)).toBe(true);
    expect(score("op-a")).toBe(500);
    expect(score("op-b")).toBe(485);
    expect(deltaRows("op-a")).toEqual([
      { reason: "step_completed", delta: 10, compositionId, stepIndex: 0 },
      { reason: "composition_completed", delta: 5, compositionId, stepIndex: null },
      { reason: "manual_adjustment", delta: -10, compositionId, stepIndex: 0 },
      { reason: "manual_adjustment", delta: -5, compositionId, stepIndex: null },
    ]);
    expect(outcomes(compositionId).map((o) => o.data.reputationDelta)).toEqual([0, -15]);

    expectRepeatNoop(compositionId);
  });

  it("C. at the 1000 cap the credits record 0 and the failure writes no reversal", () => {
    const compositionId = "comp-c";
    seed("op-a", 1000);
    const { first, second } = lateFailure(compositionId);
    expect(brief(first).map(({ reason, delta }) => ({ reason, delta }))).toEqual([
      { reason: "step_completed", delta: 0 },
      { reason: "composition_completed", delta: 0 },
    ]);
    expect(brief(second)).toEqual([
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1, note: undefined },
    ]);
    expect(score("op-a")).toBe(1000);
    expect(deltaRows("op-a")).toEqual([
      { reason: "step_completed", delta: 0, compositionId, stepIndex: 0 },
      { reason: "composition_completed", delta: 0, compositionId, stepIndex: null },
    ]);
    expectRepeatNoop(compositionId);
  });

  it("D. just below the cap the credits pay only what they add, and only that is reversed", () => {
    const compositionId = "comp-d";
    seed("op-a", 995);
    record(compositionId, 0, "op-a", "success");
    const first = finalizeReputation(compositionId);
    expect(brief(first).map(({ reason, delta }) => ({ reason, delta }))).toEqual([
      { reason: "step_completed", delta: 5 },
      { reason: "composition_completed", delta: 0 },
    ]);
    expect(score("op-a")).toBe(1000);

    record(compositionId, 1, "op-b", "failed");
    const second = finalizeReputation(compositionId);
    expect(brief(second)).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: 0, note: STEP_REVERSED },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1, note: undefined },
    ]);
    expect(score("op-a")).toBe(995);
    expectRepeatNoop(compositionId);
  });

  it("E. a disputed step's credit is reversed by the failure and not again by an upheld dispute", async () => {
    const app = await buildApp();
    try {
      const compositionId = "comp-e";
      record(compositionId, 0, "op-a", "success");
      finalizeReputation(compositionId);
      expect(score("op-a")).toBe(515);

      const filed = await app.inject({
        method: "POST",
        url: `/api/compositions/${compositionId}/disputes`,
        payload: {
          disputerId: "composer-zulu", stepIndex: 0, reason: "wrong_output",
          description: "Step 0 produced the wrong part geometry.",
        },
      });
      expect(filed.statusCode).toBe(201);
      expect(outcomes(compositionId)[0].status).toBe("disputed");

      record(compositionId, 1, "op-b", "failed");
      finalizeReputation(compositionId);
      expect(score("op-a")).toBe(500);
      expect(score("op-b")).toBe(485);

      const resolved = await app.inject({
        method: "POST",
        url: `/api/disputes/${filed.json().dispute.disputeId}/resolve`,
        payload: { resolverId: "arbiter-1", decision: "upheld", resolutionNote: "geometry wrong" },
      });
      expect(resolved.statusCode).toBe(200);
      expect(brief(resolved.json().deltasApplied).map(({ agentId, reason, delta }) => ({ agentId, reason, delta })))
        .toEqual([{ agentId: "op-a", reason: "dispute_upheld", delta: -50 }]);
      expect(score("op-a")).toBe(450);
      expectRepeatNoop(compositionId);
    } finally {
      await app.close();
    }
  });

  it("F. the HTTP step-outcome and finalize routes settle the same way as A", async () => {
    const app = await buildApp();
    try {
      const compositionId = "comp-f";
      for (const [stepIndex, agentId, status] of [[0, "op-a", "success"], [1, "op-b", "failed"]] as const) {
        const res = await app.inject({
          method: "POST",
          url: `/api/compositions/${compositionId}/step-outcome`,
          payload: step(compositionId, stepIndex, agentId, status),
        });
        expect(res.statusCode).toBe(201);
      }
      const fin = await app.inject({
        method: "POST",
        url: `/api/compositions/${compositionId}/finalize-reputation`,
        payload: { finalizerId: "engine-1" },
      });
      expect(fin.statusCode).toBe(200);
      expect(fin.json().stepsFinalized).toBe(2);
      expect(brief(fin.json().deltasApplied).map(({ agentId, reason, delta }) => ({ agentId, reason, delta })))
        .toEqual([
          { agentId: "op-a", reason: "step_completed", delta: 0 },
          { agentId: "op-b", reason: "step_failed", delta: -15 },
        ]);

      const a = await app.inject({ method: "GET", url: "/api/reputation/op-a" });
      expect(a.statusCode).toBe(200);
      expect(a.json().reputation.score).toBe(500);
      const b = await app.inject({ method: "GET", url: "/api/reputation/op-b" });
      expect(b.json().reputation.score).toBe(485);
      expect(bonusRows(compositionId)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("G. the settled state survives closing and reopening the store", () => {
    const compositionId = "comp-g";
    record(compositionId, 0, "op-a", "success");
    record(compositionId, 1, "op-b", "failed");
    record(compositionId, 2, ZERO_ADDRESS, "success");
    const deltas = finalizeReputation(compositionId);
    expect(brief(deltas).map(({ agentId, reason, delta }) => ({ agentId, reason, delta }))).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15 },
    ]);
    const before = rowCounts();
    expect(before).toMatchObject({
      composition_step_outcomes: 3, agent_reputations: 2, reputation_deltas: 2,
    });

    closeStore();
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);
    expect(score("op-a")).toBe(500);
    expect(deltaRows("op-a")).toEqual([
      { reason: "step_completed", delta: 0, compositionId, stepIndex: 0 },
    ]);
    expect(score("op-b")).toBe(485);
    expect(score(ZERO_ADDRESS)).toBeUndefined();
    expect(deltaRows(ZERO_ADDRESS)).toEqual([]);
    const stored = outcomes(compositionId);
    expect(stored[2].finalReputationApplied).toBe(true);
    expect(stored[2].data.reputationDelta).toBeUndefined();
    expectRepeatNoop(compositionId);
    expect(rowCounts()).toEqual(before);
  });
});
