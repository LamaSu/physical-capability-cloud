import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import { readReputationProfile } from "../readmodels/reputation-profile.js";
import { finalizeReputation, recordStepOutcome } from "../routes/reputation.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const FROM = NOW - 30 * DAY;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const UPPER_ZERO_ADDRESS = `0X${"0".repeat(40)}`;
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

function outcomes(compositionId: string) {
  return getStore().db.select().from(schema.compositionStepOutcomes)
    .where(eq(schema.compositionStepOutcomes.compositionId, compositionId))
    .orderBy(schema.compositionStepOutcomes.stepIndex).all();
}

function expectRepeatNoop(compositionId: string) {
  const before = rowCounts();
  expect(finalizeReputation(compositionId)).toEqual([]);
  expect(rowCounts()).toEqual(before);
}

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-restart-"));
  const dbPath = join(directory, "pcc.sqlite");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  vi.stubEnv("TENANT_ENFORCE", "false");
  closeStore();
  initStore({ seed: false });
});

afterEach(() => {
  closeStore();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("composition finalization with unowned operators", () => {
  it("settles empty, whitespace and both zero-address success outcomes without reputation or bonuses", () => {
    const compositions = [
      { compositionId: "comp-a", agentId: "   " },
      { compositionId: "comp-b", agentId: ZERO_ADDRESS },
      { compositionId: "comp-c", agentId: UPPER_ZERO_ADDRESS },
      { compositionId: "comp-empty", agentId: "" },
    ];
    for (const { compositionId, agentId } of compositions) {
      expect(recordStepOutcome(step(compositionId, 0, agentId, "success")).ok).toBe(true);
      expect(finalizeReputation(compositionId)).toEqual([]);
      const stored = outcomes(compositionId);
      expect(stored).toHaveLength(1);
      expect(stored[0].agentId).toBe(agentId);
      expect(stored[0].finalReputationApplied).toBe(true);
      expect(stored[0].data.finalReputationApplied).toBe(true);
      expect(stored[0].data.reputationDelta).toBeUndefined();
    }
    expect(rowCounts()).toMatchObject({
      composition_step_outcomes: 4, agent_reputations: 0, reputation_deltas: 0,
    });
    for (const { compositionId } of compositions) expectRepeatNoop(compositionId);
  });

  it("credits the owned successful participant once for its step and the composition bonus", () => {
    const compositionId = "comp-mixed-success";
    expect(recordStepOutcome(step(compositionId, 0, "op-a", "success")).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 1, ZERO_ADDRESS, "success")).ok).toBe(true);

    const deltas = finalizeReputation(compositionId);
    expect(deltas).toHaveLength(2);
    expect(deltas.map(({ agentId, reason, delta, stepIndex }) => ({ agentId, reason, delta, stepIndex })))
      .toEqual([
        { agentId: "op-a", reason: "step_completed", delta: 10, stepIndex: 0 },
        { agentId: "op-a", reason: "composition_completed", delta: 5, stepIndex: undefined },
      ]);
    expect(getStore().db.select().from(schema.agentReputations).all()).toMatchObject([
      { agentId: "op-a", score: 515, positiveContributions: 2, negativeContributions: 0 },
    ]);
    expect(rowCounts()).toMatchObject({
      composition_step_outcomes: 2, agent_reputations: 1, reputation_deltas: 2,
    });
    const stored = outcomes(compositionId);
    expect(stored).toHaveLength(2);
    for (const outcome of stored) {
      expect(outcome.finalReputationApplied).toBe(true);
      expect(outcome.data.finalReputationApplied).toBe(true);
    }
    expect(stored[0].data.reputationDelta).toBe(10);
    expect(stored[1].data.reputationDelta).toBeUndefined();
    expect(getStore().db.select().from(schema.agentReputations)
      .where(eq(schema.agentReputations.agentId, ZERO_ADDRESS)).get()).toBeUndefined();
    expectRepeatNoop(compositionId);
  });

  it("debits only the owned failed participant and pays no completion bonus", () => {
    const compositionId = "comp-mixed-failure";
    expect(recordStepOutcome(step(compositionId, 0, ZERO_ADDRESS, "failed")).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 1, "op-a", "failed")).ok).toBe(true);

    const deltas = finalizeReputation(compositionId);
    expect(deltas).toHaveLength(1);
    expect(deltas.map(({ agentId, reason, delta, stepIndex }) => ({ agentId, reason, delta, stepIndex })))
      .toEqual([{ agentId: "op-a", reason: "step_failed", delta: -15, stepIndex: 1 }]);
    expect(getStore().db.select().from(schema.agentReputations).all()).toMatchObject([
      { agentId: "op-a", score: 485, positiveContributions: 0, negativeContributions: 1 },
    ]);
    expect(rowCounts()).toMatchObject({
      composition_step_outcomes: 2, agent_reputations: 1, reputation_deltas: 1,
    });
    const stored = outcomes(compositionId);
    expect(stored).toHaveLength(2);
    for (const outcome of stored) {
      expect(outcome.finalReputationApplied).toBe(true);
      expect(outcome.data.finalReputationApplied).toBe(true);
    }
    expect(stored[0].data.reputationDelta).toBeUndefined();
    expect(stored[1].data.reputationDelta).toBe(-15);
    expectRepeatNoop(compositionId);
  });

  it("preserves the exact owned agent key when applying the step and bonus deltas", () => {
    const compositionId = "comp-owned-key";
    const agentId = " Op-A ";
    expect(recordStepOutcome(step(compositionId, 0, agentId, "success")).ok).toBe(true);

    const deltas = finalizeReputation(compositionId);
    expect(deltas.map(({ agentId, reason, delta }) => ({ agentId, reason, delta }))).toEqual([
      { agentId, reason: "step_completed", delta: 10 },
      { agentId, reason: "composition_completed", delta: 5 },
    ]);
    expect(getStore().db.select().from(schema.agentReputations).all()).toMatchObject([
      { agentId, score: 515, positiveContributions: 2 },
    ]);
    expect(rowCounts()).toMatchObject({ agent_reputations: 1, reputation_deltas: 2 });
    expectRepeatNoop(compositionId);
  });

  it("keeps unowned profiles unavailable and the owned score measured after reopening the database", () => {
    const compositionId = "comp-restart-success";
    expect(recordStepOutcome(step(compositionId, 0, "op-a", "success")).ok).toBe(true);
    expect(recordStepOutcome(step(compositionId, 1, ZERO_ADDRESS, "success")).ok).toBe(true);
    const deltas = finalizeReputation(compositionId);
    expect(deltas.map(({ agentId, reason, delta }) => ({ agentId, reason, delta }))).toEqual([
      { agentId: "op-a", reason: "step_completed", delta: 10 },
      { agentId: "op-a", reason: "composition_completed", delta: 5 },
    ]);

    const unowned = [kernel({ operatorAddress: "" }), kernel({ operatorAddress: ZERO_ADDRESS })];
    const owned = kernel({ operatorAddress: "op-a" });
    const before = rowCounts();
    expect(before).toMatchObject({
      composition_step_outcomes: 2, shop_kernels: 3, agent_reputations: 1, reputation_deltas: 2,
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
    const profile = readReputationProfile(owned.id, NOW);
    expect(profile).toBeDefined();
    expect(profile!.compositionScore).toMatchObject({
      state: "measured", agentId: "op-a", score: 515, positiveContributions: 2,
    });
    expect(rowCounts()).toEqual(before);
    const stored = outcomes(compositionId);
    expect(stored).toHaveLength(2);
    expect(stored[1].finalReputationApplied).toBe(true);
    expect(stored[1].data.finalReputationApplied).toBe(true);
    expect(stored[1].data.reputationDelta).toBeUndefined();
    expectRepeatNoop(compositionId);
    expect(rowCounts()).toEqual(before);
  });
});
