import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReputation } from "@pcc/spec";
import { schema, sql } from "@pcc/store";
import { closeStore, getStore, initStore } from "../db.js";
import { reputationRoutes } from "../routes/reputation.js";

const TIMESTAMP = "2026-12-16T12:00:00.000Z";
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const UPPER_ZERO_ADDRESS = `0X${"0".repeat(40)}`;
const OWNED_HIGH = `0x${"1".repeat(40)}`;
const OWNED_ZERO = `0x${"2".repeat(40)}`;
const FRESH_OWNED = `0x${"3".repeat(40)}`;
const UNOWNED_READ_IDS = [
  ZERO_ADDRESS, UPPER_ZERO_ADDRESS, " \t ",
  ` ${ZERO_ADDRESS} `, `\t${UPPER_ZERO_ADDRESS} `,
];

function seedReputation(agentId: string, overrides: Partial<AgentReputation> = {}) {
  const reputation: AgentReputation = {
    agentId,
    kind: "operator-kernel",
    score: 500,
    positiveContributions: 0,
    negativeContributions: 0,
    disputesUpheld: 0,
    disputesRejected: 0,
    lastUpdatedAt: TIMESTAMP,
    ...overrides,
  };
  getStore().db.insert(schema.agentReputations)
    .values({ ...reputation, createdAt: TIMESTAMP }).run();
  return reputation;
}

function seedLeaderboard() {
  for (const agentId of ["", ...UNOWNED_READ_IDS]) {
    seedReputation(agentId, { score: 1000, positiveContributions: 50 });
  }
  return [
    seedReputation(OWNED_HIGH, { kind: "human-skill", score: 700, positiveContributions: 20 }),
    seedReputation(OWNED_ZERO, { score: 0, negativeContributions: 40 }),
  ];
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
let app: FastifyInstance;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "pcc-rep-unowned-reads-"));
  const dbPath = join(directory, "pcc.sqlite");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  vi.stubEnv("TENANT_ENFORCE", "false");
  closeStore();
  initStore({ seed: false });
  app = Fastify({ logger: false });
  await app.register(reputationRoutes);
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  closeStore();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function expectOwnedLeaderboard(owned: AgentReputation[]) {
  const all = await app.inject({ method: "GET", url: "/api/reputation/leaderboard" });
  expect(all.statusCode).toBe(200);
  expect(all.json()).toEqual({
    agents: owned, count: 2, total: 2, limit: 20, offset: 0, kind: null,
  });
  expect(all.json().agents[1].score).toBe(0);

  for (const reputation of owned) {
    const filtered = await app.inject({
      method: "GET", url: `/api/reputation/leaderboard?kind=${reputation.kind}`,
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json()).toEqual({
      agents: [reputation], count: 1, total: 1, limit: 20, offset: 0, kind: reputation.kind,
    });
  }

  const page = await app.inject({ method: "GET", url: "/api/reputation/leaderboard?limit=1&offset=1" });
  expect(page.statusCode).toBe(200);
  expect(page.json()).toEqual({
    agents: [owned[1]], count: 1, total: 2, limit: 1, offset: 1, kind: null,
  });
}

async function expectUnownedReadWithoutWrites(agentId: string) {
  const before = rowCounts();
  for (let read = 0; read < 2; read++) {
    const response = await app.inject({
      method: "GET", url: `/api/reputation/${encodeURIComponent(agentId)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      reputation: {
        agentId,
        kind: "operator-kernel",
        score: 500,
        positiveContributions: 0,
        negativeContributions: 0,
        disputesUpheld: 0,
        disputesRejected: 0,
        lastUpdatedAt: expect.any(String),
      },
      recentDeltas: [],
    });
    expect(rowCounts()).toEqual(before);
  }
}

describe("reputation reads for unowned agents", () => {
  it("ranks only owned rows before kind filtering and paging, preserving a stored score of zero", async () => {
    const owned = seedLeaderboard();
    const before = rowCounts();
    await expectOwnedLeaderboard(owned);
    expect(rowCounts()).toEqual(before);
  });

  it("returns neutral unowned reputations without inserting on either read", async () => {
    seedReputation(OWNED_HIGH, { score: 700 });
    expect(rowCounts().agent_reputations).toBe(1);
    for (const agentId of UNOWNED_READ_IDS) {
      await expectUnownedReadWithoutWrites(agentId);
    }
    expect(rowCounts().agent_reputations).toBe(1);
  });

  it("returns neutral data even when an unowned id has a stored score and deltas", async () => {
    seedReputation(OWNED_HIGH, { score: 700 });
    seedReputation(ZERO_ADDRESS, {
      score: 999, positiveContributions: 10, negativeContributions: 2,
      disputesUpheld: 1, disputesRejected: 3,
    });
    const delta = {
      deltaId: "legacy-unowned-delta", agentId: ZERO_ADDRESS, delta: 10,
      reason: "step_completed" as const, appliedAt: TIMESTAMP,
    };
    getStore().db.insert(schema.reputationDeltas).values({
      ...delta, createdAt: TIMESTAMP, data: delta,
    }).run();
    expect(rowCounts()).toMatchObject({ agent_reputations: 2, reputation_deltas: 1 });
    await expectUnownedReadWithoutWrites(ZERO_ADDRESS);
    expect(getStore().db.select().from(schema.agentReputations).all()).toHaveLength(2);
  });

  it("still lazily creates exactly one neutral row for a fresh owned id", async () => {
    const before = rowCounts();
    expect(before.agent_reputations).toBe(0);
    const first = await app.inject({ method: "GET", url: `/api/reputation/${FRESH_OWNED}` });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      reputation: {
        agentId: FRESH_OWNED, kind: "operator-kernel", score: 500,
        positiveContributions: 0, negativeContributions: 0,
        disputesUpheld: 0, disputesRejected: 0, lastUpdatedAt: expect.any(String),
      },
      recentDeltas: [],
    });
    const after = { ...before, agent_reputations: 1 };
    expect(rowCounts()).toEqual(after);
    const [stored] = getStore().db.select().from(schema.agentReputations).all();
    expect(stored).toEqual({ ...first.json().reputation, createdAt: expect.any(String) });

    const second = await app.inject({ method: "GET", url: `/api/reputation/${FRESH_OWNED}` });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(rowCounts()).toEqual(after);
  });

  it("preserves owned rankings and read-only neutral responses after reopening the same database", async () => {
    const owned = seedLeaderboard();
    const before = rowCounts();
    await expectOwnedLeaderboard(owned);
    await expectUnownedReadWithoutWrites(ZERO_ADDRESS);
    expect(rowCounts()).toEqual(before);

    closeStore();
    initStore({ seed: false });

    expect(rowCounts()).toEqual(before);
    await expectOwnedLeaderboard(owned);
    await expectUnownedReadWithoutWrites(ZERO_ADDRESS);
    expect(rowCounts()).toEqual(before);
  });
});
