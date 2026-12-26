/**
 * A composition with a failed step keeps no completion credit.
 *
 * When any step failed, no participant keeps step_completed or the
 * composition_completed bonus. Every event stays on record as a delta row:
 * unsettled successes are recorded at 0, and credit settled by an earlier
 * finalize is taken back with a manual_adjustment for exactly what it still
 * holds — whichever order a failure and an upheld dispute arrive in.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { ReputationDelta } from "@pcc/spec";
import { schema, sql, eq } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import {
  applyDelta,
  finalizeReputation,
  recordStepOutcome,
  reputationRoutes,
} from "../routes/reputation.js";
import { actAsAdministrator } from "./act-as-administrator.js";

const COMP = "comp-credit";

let directory: string;
let app: FastifyInstance;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-failed-credit-"));
  const dbPath = join(directory, "pcc.sqlite");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  closeStore();
  initStore({ seed: false });
  app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
  actAsAdministrator(app);
});

afterEach(async () => {
  await app.close();
  closeStore();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function reopenStore(): void {
  closeStore();
  initStore({ seed: false });
}

function step(stepIndex: number, agentId: string, status: "success" | "failed"): void {
  const result = recordStepOutcome({
    compositionId: COMP,
    stepIndex,
    capabilityId: `cap-${stepIndex}`,
    agentId,
    status,
    startedAt: "2026-12-01T10:00:00.000Z",
  });
  expect(result.ok).toBe(true);
}

function finalize(): ReputationDelta[] {
  return finalizeReputation(COMP, "engine-1");
}

function brief(deltas: ReputationDelta[]) {
  return deltas.map((d) => ({
    agentId: d.agentId,
    reason: d.reason,
    delta: d.delta,
    stepIndex: d.stepIndex ?? null,
  }));
}

function score(agentId: string): number | undefined {
  return getStore()
    .db.select()
    .from(schema.agentReputations)
    .where(eq(schema.agentReputations.agentId, agentId))
    .get()?.score;
}

function rowsFor(agentId: string) {
  return getStore()
    .db.select()
    .from(schema.reputationDeltas)
    .where(eq(schema.reputationDeltas.agentId, agentId))
    .orderBy(schema.reputationDeltas.seq)
    .all()
    .map((r) => ({ reason: r.reason, delta: r.delta, stepIndex: r.stepIndex ?? null }));
}

function lastRow() {
  const row = getStore()
    .db.select()
    .from(schema.reputationDeltas)
    .orderBy(sql`${schema.reputationDeltas.seq} DESC`)
    .get();
  return row && { agentId: row.agentId, reason: row.reason, delta: row.delta, stepIndex: row.stepIndex ?? null };
}

function rowCounts(): Record<string, number> {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  );
  return Object.fromEntries(
    tables.map(({ name }) => {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      return [name, db.get<{ total: number }>(sql.raw(`SELECT COUNT(*) AS total FROM ${quoted}`))!.total];
    }),
  );
}

function expectRepeatIsNoOp(): void {
  const before = rowCounts();
  const scores = { a: score("op-a"), b: score("op-b") };
  expect(finalize()).toEqual([]);
  expect(rowCounts()).toEqual(before);
  expect({ a: score("op-a"), b: score("op-b") }).toEqual(scores);
}

async function fileDispute(stepIndex = 0): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/compositions/${COMP}/disputes`,
    payload: {
      disputerId: "composer-z",
      stepIndex,
      reason: "wrong_output",
      description: "Step produced the wrong output.",
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json().dispute.disputeId;
}

async function uphold(disputeId: string) {
  const res = await app.inject({
    method: "POST",
    url: `/api/disputes/${disputeId}/resolve`,
    payload: { resolverId: "arbiter-1", decision: "upheld", resolutionNote: "upheld" },
  });
  expect(res.statusCode).toBe(200);
  return brief(res.json().deltasApplied);
}

describe("a composition with a failed step keeps no completion credit", () => {
  it("A. a success finalized alongside a failure is recorded at 0 and no bonus is paid", () => {
    step(0, "op-a", "success");
    step(1, "op-b", "failed");

    expect(brief(finalize())).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(rowsFor("op-a").some((r) => r.reason === "composition_completed")).toBe(false);
    expect(rowsFor("op-b").some((r) => r.reason === "composition_completed")).toBe(false);
    expect(score("op-a")).toBe(500);
    expect(score("op-b")).toBe(485);

    const outcomes = getStore()
      .db.select()
      .from(schema.compositionStepOutcomes)
      .where(eq(schema.compositionStepOutcomes.compositionId, COMP))
      .orderBy(schema.compositionStepOutcomes.stepIndex)
      .all();
    expect((outcomes[0]!.data as { reputationDelta?: number }).reputationDelta).toBe(0);

    expectRepeatIsNoOp();
  });

  it("B. a failure after an earlier finalize takes back the step credit and the bonus", () => {
    step(0, "op-a", "success");
    finalize();
    expect(score("op-a")).toBe(515);

    step(1, "op-b", "failed");
    const applied = brief(finalize());
    expect(applied).toContainEqual({ agentId: "op-a", reason: "manual_adjustment", delta: -10, stepIndex: 0 });
    expect(applied).toContainEqual({ agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: null });
    expect(applied.filter((d) => d.agentId === "op-a")).toHaveLength(2);
    expect(score("op-a")).toBe(500);
    expect(score("op-b")).toBe(485);
    expect(rowsFor("op-a")).toEqual([
      { reason: "step_completed", delta: 10, stepIndex: 0 },
      { reason: "composition_completed", delta: 5, stepIndex: null },
      { reason: "manual_adjustment", delta: -10, stepIndex: 0 },
      { reason: "manual_adjustment", delta: -5, stepIndex: null },
    ]);

    expectRepeatIsNoOp();
  });

  it("C. an upheld dispute then a failure: the failure takes back only the bonus", async () => {
    step(0, "op-a", "success");
    finalize();
    const disputeId = await fileDispute(0);
    expect(await uphold(disputeId)).toEqual([
      { agentId: "op-a", reason: "dispute_upheld", delta: -50, stepIndex: 0 },
      { agentId: "op-a", reason: "manual_adjustment", delta: -10, stepIndex: 0 },
    ]);
    expect(score("op-a")).toBe(455);

    step(1, "op-b", "failed");
    const applied = brief(finalize());
    expect(applied.filter((d) => d.agentId === "op-a")).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: null },
    ]);
    expect(score("op-a")).toBe(450);

    expectRepeatIsNoOp();
  });

  it("D. a failure while a dispute is pending, then the dispute is upheld: only the slash applies", async () => {
    step(0, "op-a", "success");
    finalize();
    const disputeId = await fileDispute(0);

    step(1, "op-b", "failed");
    const applied = brief(finalize());
    expect(applied.filter((d) => d.agentId === "op-a")).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -10, stepIndex: 0 },
      { agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: null },
    ]);
    expect(score("op-a")).toBe(500);

    expect(await uphold(disputeId)).toEqual([
      { agentId: "op-a", reason: "dispute_upheld", delta: -50, stepIndex: 0 },
    ]);
    expect(score("op-a")).toBe(450);
  });

  it("E. credit recorded at the cap raised nothing, so a failure reverses nothing", () => {
    applyDelta("op-a", 500, "manual_adjustment");
    expect(score("op-a")).toBe(1000);
    step(0, "op-a", "success");
    finalize();
    expect(score("op-a")).toBe(1000);

    step(1, "op-b", "failed");
    const applied = brief(finalize());
    expect(applied.filter((d) => d.reason === "manual_adjustment")).toEqual([]);
    expect(score("op-a")).toBe(1000);
  });

  it("F. credit partly clipped by the cap is reversed only for what it raised", () => {
    applyDelta("op-a", 495, "manual_adjustment");
    expect(score("op-a")).toBe(995);
    step(0, "op-a", "success");
    finalize();
    expect(score("op-a")).toBe(1000);

    step(1, "op-b", "failed");
    const applied = brief(finalize());
    expect(applied.filter((d) => d.reason === "manual_adjustment")).toEqual([
      { agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: 0 },
    ]);
    expect(score("op-a")).toBe(995);
  });

  it("G. an upheld dispute on credit recorded at the cap only slashes", async () => {
    applyDelta("op-a", 500, "manual_adjustment");
    step(0, "op-a", "success");
    finalize();
    const disputeId = await fileDispute(0);
    expect(await uphold(disputeId)).toEqual([
      { agentId: "op-a", reason: "dispute_upheld", delta: -50, stepIndex: 0 },
    ]);
    expect(score("op-a")).toBe(950);
  });

  it("H. held credit is read from stored rows and survives store restarts", async () => {
    step(0, "op-a", "success");
    finalize();
    const disputeId = await fileDispute(0);
    await uphold(disputeId);
    expect(score("op-a")).toBe(455);

    reopenStore();
    step(1, "op-b", "failed");
    finalize();
    expect(score("op-a")).toBe(450);
    expect(lastRow()).toEqual({ agentId: "op-a", reason: "manual_adjustment", delta: -5, stepIndex: null });

    reopenStore();
    expect(score("op-a")).toBe(450);
    expectRepeatIsNoOp();
  });

  it("I. over HTTP, a failed step leaves no completion credit and a repeat finalize applies nothing", async () => {
    for (const [stepIndex, agentId, status] of [
      [0, "op-a", "success"],
      [1, "op-b", "failed"],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: `/api/compositions/${COMP}/step-outcome`,
        payload: {
          compositionId: COMP,
          stepIndex,
          capabilityId: `cap-${stepIndex}`,
          agentId,
          status,
          startedAt: "2026-12-01T10:00:00.000Z",
        },
      });
      expect(res.statusCode).toBe(201);
    }

    const first = await app.inject({
      method: "POST",
      url: `/api/compositions/${COMP}/finalize-reputation`,
      payload: { finalizerId: "engine-1" },
    });
    expect(first.statusCode).toBe(200);
    expect(brief(first.json().deltasApplied)).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 0, stepIndex: 0 },
      { agentId: "op-b", reason: "step_failed", delta: -15, stepIndex: 1 },
    ]);
    expect(first.json().stepsFinalized).toBe(2);

    const rep = await app.inject({ method: "GET", url: "/api/reputation/op-a" });
    expect(rep.json().reputation.score).toBe(500);

    const second = await app.inject({
      method: "POST",
      url: `/api/compositions/${COMP}/finalize-reputation`,
      payload: { finalizerId: "engine-1" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().deltasApplied).toEqual([]);
  });
});
