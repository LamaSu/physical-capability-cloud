/**
 * Lists in a body are measured before the schema reads them, and an answer names at most ten
 * faults: the contributor schedule and training manifest (64 entries each, the wallet asked
 * first).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { contributorRoutes } from "../routes/contributors.js";
import { bearer, buildCallerApp, closeCallerApp, TEST_PLAIN_KEY, TEST_WALLET, TEST_WALLET_KEY } from "./caller-app.js";

const empties = (n: number) => Array.from({ length: n }, () => ({}));

describe("contributor lists", () => {
  let app: FastifyInstance;
  beforeAll(async () => { app = await buildCallerApp(contributorRoutes); });
  afterAll(async () => { await closeCallerApp(app); });
  const schedule = (segments: unknown[]) => ({ publishedBy: TEST_WALLET, schedule: { version: 1, segments } });
  const post = (url: string, payload: object, key = TEST_WALLET_KEY) => app.inject({ method: "POST", url, payload, headers: bearer(key) });

  it("refuses a schedule of 65 segments by the list's name, and one of 10,000 with an answer under 1 KB", async () => {
    for (const n of [65, 10_000]) {
      const res = await post("/api/contributors/schedules", schedule(empties(n)));
      expect(res.statusCode).toBe(400);
      expect(res.body.length).toBeLessThan(1024);
      expect(res.json()).toMatchObject({ error: "invalid_request", field: "schedule.segments", max: 64 });
      expect(res.json().message).toContain(`holds at most 64 entries; this one holds ${n}`);
    }
  });

  it("asks for the wallet before it reads the body", async () => {
    const res = await post("/api/contributors/schedules", schedule(empties(10_000)), TEST_PLAIN_KEY);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("proven_wallet_required");
  });

  it("names at most ten faults of a list under its limit", async () => {
    const res = await post("/api/contributors/schedules", schedule(empties(20)));
    expect(res.statusCode).toBe(400);
    expect(res.json().details).toHaveLength(10);
  });

  it("refuses a training manifest of 65 datasets by the list's name", async () => {
    const res = await post("/api/contributors/training-manifests", { modelIpId: "TEST_model_long", datasetWeights: empties(65) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request", field: "datasetWeights", max: 64 });
  });

  it("reads a schedule of 64 segments", async () => {
    const segments = Array.from({ length: 64 }, (_, i) => ({ kind: "constant", startTime: i * 10, endTime: i * 10 + 10, bps: 100 }));
    const res = await post("/api/contributors/schedules", schedule(segments));
    expect(res.json().field).toBeUndefined();
    expect(res.statusCode).toBeLessThan(300);
    expect(JSON.parse(res.json().canonicalBytes).segments).toHaveLength(64);
  });

  it("reads a training manifest of 64 datasets as far as the schema", async () => {
    const res = await post("/api/contributors/training-manifests", { modelIpId: "TEST_model_full", datasetWeights: empties(64) });
    expect(res.statusCode).toBe(400);
    expect(res.json().field).toBeUndefined();
    expect(res.json().details).toHaveLength(10);
  });

  it("answers a body with thousands of faults in under 4 KB", async () => {
    const bad = { kind: "TEST_none", startTime: -1, endTime: "x", bps: 1e9, extra: "TEST_y" };
    const wide = (n: number) => Array.from({ length: n }, () => ({ ...bad }));
    for (const segments of [wide(64), wide(5_000)]) {
      const res = await post("/api/contributors/schedules", schedule(segments));
      expect(res.statusCode).toBe(400);
      expect(res.body.length).toBeLessThan(4096);
    }
    for (const datasetWeights of [wide(64), wide(5_000)]) {
      const res = await post("/api/contributors/training-manifests", { modelIpId: "TEST_model_bad", datasetWeights });
      expect(res.statusCode).toBe(400);
      expect(res.body.length).toBeLessThan(4096);
    }
  });
});
