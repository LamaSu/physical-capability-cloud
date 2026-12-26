/**
 * The bounds that protect the server's memory have defaults and can be set. A setting that is
 * present but not a whole number above zero stops the start by its name; it never falls back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { RELAY_BOUNDS } from "@pcc/a2a";
import { MEMORY_BOUND_SETTINGS, MemoryBoundSettingInvalid, anomalyStoreBytes, memoryBound, relayBoundsFromSettings } from "../config/memory-bounds.js";
import { anomalyRoutes, ANOMALY_STORE_BYTES, _clearAnomaliesForTests, _setAnomalyStoreBytesForTests } from "../routes/anomaly.js";
import { bearer, buildCallerApp, closeCallerApp, TEST_PLAIN_KEY, TEST_STRANGER_KEY } from "./caller-app.js";

afterEach(() => { vi.unstubAllEnvs(); });

describe("memory bounds", () => {
  it("without a setting each bound is its default: anomaly store 16 MB, relay 10,000 conversations, 10,000 queued agents, 64 MB", () => {
    expect(anomalyStoreBytes({})).toBe(16 * 1024 * 1024);
    expect(relayBoundsFromSettings({})).toEqual(RELAY_BOUNDS);
    expect(relayBoundsFromSettings({})).toEqual({ maxConversations: 10_000, maxQueuedAgents: 10_000, maxHeldBytes: 64 * 1024 * 1024 });
  });

  it("a setting replaces its default", () => {
    expect(anomalyStoreBytes({ PCC_ANOMALY_STORE_MB: "2" })).toBe(2 * 1024 * 1024);
    expect(relayBoundsFromSettings({ PCC_RELAY_MAX_CONVERSATIONS: "5", PCC_RELAY_MAX_QUEUED_AGENTS: "6", PCC_RELAY_MAX_HELD_MB: "7" }))
      .toEqual({ maxConversations: 5, maxQueuedAgents: 6, maxHeldBytes: 7 * 1024 * 1024 });
  });

  it("a setting that is not a whole number above zero is refused by its name, without its value", () => {
    for (const key of Object.keys(MEMORY_BOUND_SETTINGS) as Array<keyof typeof MEMORY_BOUND_SETTINGS>) {
      const name = MEMORY_BOUND_SETTINGS[key].name;
      for (const raw of ["0", "-1", "1.5", "TEST_many"]) {
        let thrown: unknown;
        try { memoryBound(key, { [name]: raw }); } catch (e) { thrown = e; }
        expect(thrown, `${name}=${raw}`).toBeInstanceOf(MemoryBoundSettingInvalid);
        expect((thrown as Error).message).toContain(name);
        expect((thrown as Error).message).not.toContain(raw);
      }
    }
  });

  it("the anomaly store takes its byte bound from PCC_ANOMALY_STORE_MB when its routes register", async () => {
    vi.stubEnv("PCC_ANOMALY_STORE_MB", "1");
    _clearAnomaliesForTests();
    let app: FastifyInstance | undefined;
    try {
      app = await buildCallerApp(anomalyRoutes);
      const big = { severity: "info", category: "timeout", description: "TEST", evidence: { TEST_blob: "x".repeat(300 * 1024) } };
      const post = (key: string) => app!.inject({ method: "POST", url: "/api/anomaly/report", payload: big, headers: bearer(key) });
      for (let i = 0; i < 3; i++) expect((await post(TEST_STRANGER_KEY)).statusCode).toBe(200);
      const full = await post(TEST_PLAIN_KEY);
      expect(full.statusCode).toBe(429);
      expect(full.json().error).toBe("anomaly_store_full");
    } finally {
      if (app) await closeCallerApp(app);
      _setAnomalyStoreBytesForTests(ANOMALY_STORE_BYTES);
      _clearAnomaliesForTests();
    }
  });

  it("the gateway does not start with a relay bound that is set wrong, and names the setting", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("PCC_SEED_DATA", "false");
    vi.stubEnv("SERVE_DASHBOARD", "false");
    vi.stubEnv("PCC_RELAY_MAX_HELD_MB", "TEST_many");
    const { createGateway } = await import("../server.js");
    await expect(createGateway(0)).rejects.toThrow(/PCC_RELAY_MAX_HELD_MB/);
  }, 120_000);
});

describe("the settings read through the memory bounds at the start", () => {
  const NAMES = ["PCC_FEEDBACK_GLOBAL_RATE_MAX", "PCC_REGISTRY_SNAPSHOT_KEEP", "PCC_WRITE_AUDIT_MAX_AGE_DAYS"];

  it("a value that is not a whole number above zero stops the start and names the setting, without its value", async () => {
    const { createGateway } = await import("../server.js");
    for (const name of NAMES) {
      for (const raw of ["TEST_abc", "0", "7d"]) {
        vi.stubEnv(name, raw);
        let thrown: unknown;
        try { await createGateway(0); } catch (e) { thrown = e; }
        expect(thrown, `${name}=${raw}`).toBeInstanceOf(MemoryBoundSettingInvalid);
        expect((thrown as Error).message).toContain(name);
        expect((thrown as Error).message).not.toContain(raw);
        vi.unstubAllEnvs();
      }
    }
  });

  it("each is checked by the reader of the start, and has its default when unset", async () => {
    const { checkMemoryBoundSettings } = await import("../config/memory-bounds.js");
    expect(() => checkMemoryBoundSettings({})).not.toThrow();
    expect(memoryBound("feedbackGlobalRateMax", {})).toBe(600);
    expect(memoryBound("registrySnapshotKeep", {})).toBeNull();
    expect(memoryBound("writeAuditMaxAgeDays", {})).toBeNull();
    for (const name of NAMES) expect(() => checkMemoryBoundSettings({ [name]: "TEST_abc" })).toThrow(name);
  });
});
