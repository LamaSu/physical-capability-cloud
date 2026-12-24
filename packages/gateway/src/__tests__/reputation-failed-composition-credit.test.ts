/**
 * A composition with a failed step leaves no participant completion credit
 * (step_completed or composition_completed). Credit already granted is taken
 * back exactly once, whatever order finalize, the failure and an upheld
 * dispute arrive in, and only to the extent it actually raised the score.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { eq, schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import {
  applyDelta,
  finalizeReputation,
  recordStepOutcome,
  reputationRoutes,
} from "../routes/reputation.js";

const COMP = "comp-credit";
const STARTED = "2026-12-16T11:59:00.000Z";
const COMPLETED = "2026-12-16T12:00:00.000Z";

function step(stepIndex: number, agentId: string, status: "success" | "failed") {
  return {
    compositionId: COMP, stepIndex, agentId, status,
    capabilityId: "cap-synthetic", startedAt: STARTED, completedAt: COMPLETED,
  };
}

function rowCounts() {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`);
  return Object.fromEntries(tables.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    return [name, db.get<{ total: number }>(sql.raw(`SELECT COUNT(*) AS total FROM ${quoted}`))!.total];
  }));
}

/** Every delta row for an agent, in insertion order. */
function rows(agentId: string) {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.agentId, agentId))
    .orderBy(schema.reputationDeltas.seq).all()
    .map((r) => ({ reason: r.reason, delta: r.delta, compositionId: r.compositionId, stepIndex: r.stepIndex }));
}

function score(agentId: string): number | undefined {
  return getStore().db.select().from(schema.agentReputations)
    .where(eq(schema.agentReputations.agentId, agentId)).get()?.score;
}

function outcome(stepIndex: number) {
  return getStore().db.select().from(schema.compositionStepOutcomes)
    .where(eq(schema.compositionStepOutcomes.compositionId, COMP)).all()
    .find((o) => o.stepIndex === stepIndex)!;
}

function bonusRows() {
  return getStore().db.select().from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.reason, "composition_completed")).all();
}

function expectRepeatNoop() {
  const before = rowCounts();
  expect(finalizeReputation(COMP)).toEqual([]);
  expect(rowCounts()).toEqual(before);
}

const r = (reason: string, delta: number, stepIndex: number | null) =>
  ({ reason, delta, compositionId: COMP, stepIndex });
const seed = (delta: number) =>
  ({ reason: "manual_adjustment", delta, compositionId: null, stepIndex: null });

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(reputationRoutes);
  await instance.ready();
  return instance;
}

async function fileDispute(stepIndex: number): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/compositions/${COMP}/disputes`,
    payload: { disputerId: "filer-1", stepIndex, reason: "wrong_output", description: "Synthetic dispute." },
  });
  expect(res.statusCode).toBe(201);
  return res.json().dispute.disputeId;
}

async function uphold(disputeId: string) {
  const res = await app.inject({
    method: "POST",
    url: `/api/disputes/${disputeId}/resolve`,
    payload: { resolverId: "arbiter-1", decision: "upheld", resolutionNote: "Synthetic resolution." },
  });
  expect(res.statusCode).toBe(200);
  return res.json().deltasApplied.map((d: { reason: string; delta: number; stepIndex?: number }) =>
    ({ reason: d.reason, delta: d.delta, stepIndex: d.stepIndex ?? null }));
}

/** op-a succeeds alone, finalize credits +10 and the +5 bonus. */
function succeedAndFinalize() {
  expect(recordStepOutcome(step(0, "op-a", "success")).ok).toBe(true);
  finalizeReputation(COMP);
}

/** op-b's step 1 fails afterwards and the composition is finalized again. */
function failLateAndFinalize() {
  expect(recordStepOutcome(step(1, "op-b", "failed")).ok).toBe(true);
  return finalizeReputation(COMP);
}

let directory: string;
let app: FastifyInstance;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-failed-credit-"));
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

describe("a failed composition keeps no completion credit", () => {
  it("A. records a zero step credit and no bonus when the failure is known at finalize", () => {
    expect(recordStepOutcome(step(0, "op-a", "success")).ok).toBe(true);
    expect(recordStepOutcome(step(1, "op-b", "failed")).ok).toBe(true);

    const deltas = finalizeReputation(COMP);
    expect(deltas.map(({ agentId, reason, delta, stepIndex }) => ({ agentId, reason, delta, stepIndex }))).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(rows("op-a")).toEqual([r("step_completed", 0, 0)]);
    expect(rows("op-b")).toEqual([r("step_failed", -15, 1)]);
    expect(bonusRows()).toEqual([]);
    expect(score("op-a")).toBe(500);
    expect(score("op-b")).toBe(485);
    expect(outcome(0).data.reputationDelta).toBe(0);
    expect(outcome(0).finalReputationApplied).toBe(true);
    expectRepeatNoop();
  });

  it("B. reverses the step credit and the bonus when the failure arrives after finalize", () => {
    succeedAndFinalize();
    expect(score("op-a")).toBe(515);

    const deltas = failLateAndFinalize();
    expect(deltas.map(({ agentId, reason, delta, stepIndex }) => ({ agentId, reason, delta, stepIndex }))).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -10, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
      { agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: undefined },
    ]);
    expect(rows("op-a")).toEqual([
      r("step_completed", 10, 0),
      r("composition_completed", 5, null),
      r("manual_adjustment", -10, 0),
      r("manual_adjustment", -5, null),
    ]);
    expect(score("op-a")).toBe(500);
    expect(score("op-b")).toBe(485);
    expect(outcome(0).data.reputationDelta).toBe(0);
    expectRepeatNoop();
  });

  it("C. an upheld dispute first takes the step credit, the later failure only the bonus", async () => {
    succeedAndFinalize();
    expect(score("op-a")).toBe(515);
    expect(await uphold(await fileDispute(0))).toEqual([
      { reason: "dispute_upheld", delta: -50, stepIndex: 0 },
      { reason: "manual_adjustment", delta: -10, stepIndex: 0 },
    ]);
    expect(score("op-a")).toBe(455);
    expect(outcome(0).data.reputationDelta).toBe(0);

    failLateAndFinalize();
    expect(rows("op-a")).toEqual([
      r("step_completed", 10, 0),
      r("composition_completed", 5, null),
      r("dispute_upheld", -50, 0),
      r("manual_adjustment", -10, 0),
      r("manual_adjustment", -5, null),
    ]);
    expect(score("op-a")).toBe(450);
    expectRepeatNoop();
  });

  it("D. a failure first takes the step credit and bonus, the later upheld dispute only slashes", async () => {
    succeedAndFinalize();
    const disputeId = await fileDispute(0);

    failLateAndFinalize();
    expect(score("op-a")).toBe(500);
    expect(rows("op-a").slice(2)).toEqual([
      r("manual_adjustment", -10, 0),
      r("manual_adjustment", -5, null),
    ]);

    expect(await uphold(disputeId)).toEqual([{ reason: "dispute_upheld", delta: -50, stepIndex: 0 }]);
    expect(score("op-a")).toBe(450);
    expect(rows("op-a")).toEqual([
      r("step_completed", 10, 0),
      r("composition_completed", 5, null),
      r("manual_adjustment", -10, 0),
      r("manual_adjustment", -5, null),
      r("dispute_upheld", -50, 0),
    ]);
    expectRepeatNoop();
  });

  it("E. credit recorded at the cap raised nothing, so nothing is reversed", () => {
    applyDelta("op-a", 500, "manual_adjustment");
    expect(score("op-a")).toBe(1000);
    succeedAndFinalize();
    expect(rows("op-a")).toEqual([seed(500), r("step_completed", 10, 0), r("composition_completed", 5, null)]);
    expect(score("op-a")).toBe(1000);

    failLateAndFinalize();
    expect(rows("op-a")).toEqual([seed(500), r("step_completed", 10, 0), r("composition_completed", 5, null)]);
    expect(score("op-a")).toBe(1000);
    expectRepeatNoop();
  });

  it("F. only the part of the credit that raised the score is reversed", () => {
    applyDelta("op-a", 495, "manual_adjustment");
    expect(score("op-a")).toBe(995);
    succeedAndFinalize();
    expect(score("op-a")).toBe(1000);

    failLateAndFinalize();
    expect(rows("op-a")).toEqual([
      seed(495),
      r("step_completed", 10, 0),
      r("composition_completed", 5, null),
      r("manual_adjustment", -5, 0),
    ]);
    expect(score("op-a")).toBe(995);
    expect(outcome(0).data.reputationDelta).toBe(0);
    expectRepeatNoop();
  });

  it("G. an upheld dispute on credit recorded at the cap only slashes", async () => {
    applyDelta("op-a", 500, "manual_adjustment");
    succeedAndFinalize();
    expect(score("op-a")).toBe(1000);

    expect(await uphold(await fileDispute(0))).toEqual([{ reason: "dispute_upheld", delta: -50, stepIndex: 0 }]);
    expect(rows("op-a")).toEqual([
      seed(500),
      r("step_completed", 10, 0),
      r("composition_completed", 5, null),
      r("dispute_upheld", -50, 0),
    ]);
    expect(score("op-a")).toBe(950);
  });

  it("H. reversal accounting survives reopening the store", async () => {
    succeedAndFinalize();
    await uphold(await fileDispute(0));
    expect(score("op-a")).toBe(455);

    closeStore();
    initStore({ seed: false });
    failLateAndFinalize();
    expect(score("op-a")).toBe(450);
    expect(rows("op-a").slice(-1)).toEqual([r("manual_adjustment", -5, null)]);

    closeStore();
    initStore({ seed: false });
    expect(score("op-a")).toBe(450);
    expectRepeatNoop();
    expect(score("op-a")).toBe(450);
  });

  it("I. the HTTP step-outcome and finalize routes give the same deltas as case A", async () => {
    for (const payload of [step(0, "op-a", "success"), step(1, "op-b", "failed")]) {
      const res = await app.inject({ method: "POST", url: `/api/compositions/${COMP}/step-outcome`, payload });
      expect(res.statusCode).toBe(201);
    }
    const fin = await app.inject({
      method: "POST", url: `/api/compositions/${COMP}/finalize-reputation`, payload: { finalizerId: "engine-1" },
    });
    expect(fin.statusCode).toBe(200);
    expect(fin.json().stepsFinalized).toBe(2);
    expect(fin.json().deltasApplied.map((d: { agentId: string; reason: string; delta: number; stepIndex: number }) =>
      ({ agentId: d.agentId, reason: d.reason, delta: d.delta, stepIndex: d.stepIndex }))).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(rows("op-a")).toEqual([r("step_completed", 0, 0)]);
    expect(rows("op-b")).toEqual([r("step_failed", -15, 1)]);
    expect(bonusRows()).toEqual([]);

    const rep = await app.inject({ method: "GET", url: "/api/reputation/op-a" });
    expect(rep.statusCode).toBe(200);
    expect(rep.json().reputation.score).toBe(500);

    const again = await app.inject({
      method: "POST", url: `/api/compositions/${COMP}/finalize-reputation`, payload: { finalizerId: "engine-1" },
    });
    expect(again.json().deltasApplied).toEqual([]);
  });
});
