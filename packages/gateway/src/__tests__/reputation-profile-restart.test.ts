import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import { readReputationProfile } from "../readmodels/reputation-profile.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const FROM = NOW - 30 * DAY;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const iso = (time: number) => new Date(time).toISOString();
const unavailable = (reason: string) => ({ state: "unavailable", reason });

type KernelInsert = typeof schema.shopKernels.$inferInsert;
type ReputationInsert = typeof schema.agentReputations.$inferInsert;

function kernel(overrides: Partial<KernelInsert> = {}) {
  return getStore().db.insert(schema.shopKernels).values({
    id: randomUUID(), name: "", operatorAddress: `0x${randomBytes(20).toString("hex")}`, location: { lat: 0, lng: 0 },
    physicalAddress: "", maxAssuranceTier: 3, publicKey: "", status: "online",
    registeredAt: iso(FROM - DAY), lastHeartbeat: iso(NOW), version: "",
    ...overrides,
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
    agentId, kind: "operator-kernel", score: 520, positiveContributions: 7,
    negativeContributions: 2, disputesUpheld: 1, disputesRejected: 3,
    lastUpdatedAt: iso(FROM - DAY), createdAt: iso(FROM - 2 * DAY), ...overrides,
  }).returning().get();
  if (withDelta) delta(agentId);
  return record;
}

function rowCounts() {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`);
  return Object.fromEntries(tables.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    return [name, db.get<{ total: number }>(sql.raw(`SELECT COUNT(*) AS total FROM ${quoted}`))!.total];
  }));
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

describe("read-only reputation profile across a store restart", () => {
  it("withholds a stored zero-address score from empty and zero-address operators", () => {
    const record = reputation(ZERO_ADDRESS);
    const subjects = [kernel({ operatorAddress: "" }), kernel({ operatorAddress: ZERO_ADDRESS })];
    const before = rowCounts();
    const profiles = subjects.map(({ id }) => readReputationProfile(id, NOW)!);
    for (const profile of profiles) {
      expect(profile.compositionScore).toEqual(unavailable("no_operator"));
      expect(JSON.stringify(profile)).not.toContain(`"score":${record.score}`);
    }
    expect(rowCounts()).toEqual(before);
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([record]);

    closeStore();
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);
    const reopened = subjects.map(({ id }) => readReputationProfile(id, NOW)!);
    expect(reopened).toEqual(profiles);
    expect(rowCounts()).toEqual(before);
    // The seeded zero-address row remains the only record; reads create no placeholder rows.
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([record]);
  });

  it("keeps a real operator's stored score of zero measured after reopening", () => {
    const subject = kernel();
    reputation(subject.operatorAddress, {
      score: 0, positiveContributions: 1, negativeContributions: 0,
      disputesUpheld: 0, disputesRejected: 0,
    });
    const before = rowCounts();
    const profile = readReputationProfile(subject.id, NOW)!;
    expect(profile.compositionScore).toMatchObject({
      state: "measured", agentId: subject.operatorAddress, score: 0,
      positiveContributions: 1, negativeContributions: 0, disputesUpheld: 0, disputesRejected: 0,
    });
    expect(rowCounts()).toEqual(before);

    closeStore();
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);
    expect(readReputationProfile(subject.id, NOW)).toEqual(profile);
    expect(rowCounts()).toEqual(before);
  });

  it("preserves the distinction between missing records and counts without delta history", () => {
    const missing = kernel();
    const countsOnly = kernel();
    const record = reputation(countsOnly.operatorAddress, {}, false);
    const subjects = [missing, countsOnly];
    const before = rowCounts();
    const profiles = subjects.map(({ id }) => readReputationProfile(id, NOW)!);
    expect(profiles[0].compositionScore).toEqual(unavailable("no_record"));
    expect(profiles[1].compositionScore).toEqual(unavailable("no_history"));
    expect(rowCounts()).toEqual(before);

    closeStore();
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);
    expect(subjects.map(({ id }) => readReputationProfile(id, NOW))).toEqual(profiles);
    expect(rowCounts()).toEqual(before);
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([record]);
  });

  it("never creates placeholder reputation rows and repeats reopened reads exactly", () => {
    const subjects = [kernel({ operatorAddress: "" }), kernel({ operatorAddress: ZERO_ADDRESS })];
    const before = rowCounts();
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([]);
    const profiles = subjects.map(({ id }) => readReputationProfile(id, NOW)!);
    for (const profile of profiles) {
      expect(profile.compositionScore).toEqual(unavailable("no_operator"));
    }
    expect(rowCounts()).toEqual(before);
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([]);

    closeStore();
    initStore({ seed: false });
    expect(rowCounts()).toEqual(before);
    for (const [index, subject] of subjects.entries()) {
      const reopened = readReputationProfile(subject.id, NOW);
      expect(reopened).toEqual(profiles[index]);
      expect(rowCounts()).toEqual(before);
      expect(readReputationProfile(subject.id, NOW)).toEqual(reopened);
      expect(rowCounts()).toEqual(before);
    }
    expect(getStore().db.select().from(schema.agentReputations).all()).toEqual([]);
  });
});
