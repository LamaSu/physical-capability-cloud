import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { anomalyRoutes, _clearAnomaliesForTests } from "../routes/anomaly.js";
import { bearer, buildCallerApp, closeCallerApp, TEST_PLAIN_KEY, TEST_STRANGER_KEY, TEST_WALLET, TEST_WALLET_KEY } from "./caller-app.js";

let app: FastifyInstance;
beforeAll(async () => { _clearAnomaliesForTests(); app = await buildCallerApp(anomalyRoutes); });
afterAll(async () => { await closeCallerApp(app); });

describe("anomalies: filed under the caller, resolved by those they concern", () => {
  it("walks every route as nobody, a stranger, the reporter and the named agent", async () => {
    const report = { severity: "critical", category: "trust_violation", description: "TEST", targetAgentId: TEST_WALLET, evidence: { TEST_detail: 1 } };
    const failure = { protocol: "settlement", errorCode: "TEST_E", errorMessage: "TEST", involvedAgents: ["TEST_agent"] };
    // Nobody: every write is refused by name; reads need a caller too.
    for (const [url, payload] of [["/api/anomaly/report", report], ["/api/anomaly/protocol-failure", failure], ["/api/anomaly/anomaly_x/resolve", { resolution: "TEST" }]] as const) {
      expect((await app.inject({ method: "POST", url, payload })).statusCode, url).toBe(401);
    }
    for (const url of ["/api/anomaly/unresolved", "/api/anomaly/stats", `/api/anomaly/by-agent/${TEST_WALLET}`]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }

    // A key without a proven wallet files a report about the wallet; it is filed under that key.
    const filed = await app.inject({ method: "POST", url: "/api/anomaly/report", payload: report, headers: bearer(TEST_PLAIN_KEY) });
    expect(filed.statusCode).toBe(200);
    const id = filed.json().anomalyId;
    const pf = await app.inject({ method: "POST", url: "/api/anomaly/protocol-failure", payload: failure, headers: bearer(TEST_PLAIN_KEY) });
    expect(pf.statusCode).toBe(200);

    // A stranger sees neither the reporter nor the evidence, and resolving answers as for a missing report.
    const seen = await app.inject({ method: "GET", url: "/api/anomaly/unresolved", headers: bearer(TEST_STRANGER_KEY) });
    const mine = seen.json().anomalies.find((a: { anomalyId: string }) => a.anomalyId === id);
    expect(mine.evidence).toBeUndefined();
    expect(mine.reporterId).toBeUndefined();
    const r = await app.inject({ method: "POST", url: `/api/anomaly/${id}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_STRANGER_KEY) });
    const ghost = await app.inject({ method: "POST", url: "/api/anomaly/anomaly_missing/resolve", payload: { resolution: "TEST" }, headers: bearer(TEST_STRANGER_KEY) });
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toBe(ghost.json().error);
    for (const url of ["/api/anomaly/stats", `/api/anomaly/by-agent/${TEST_WALLET}`]) {
      expect((await app.inject({ method: "GET", url, headers: bearer(TEST_STRANGER_KEY) })).statusCode, url).toBe(200);
    }

    // The named agent (its proven wallet) sees the evidence, and does not resolve a report about itself.
    const byAgent = await app.inject({ method: "GET", url: `/api/anomaly/by-agent/${TEST_WALLET}`, headers: bearer(TEST_WALLET_KEY) });
    expect(byAgent.json().anomalies[0].evidence).toEqual({ TEST_detail: 1 });
    const accused = await app.inject({ method: "POST", url: `/api/anomaly/${id}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_WALLET_KEY) });
    expect(accused.statusCode).toBe(403);
    expect(accused.json().error).toBe("not_reporter");
    // Its reporter resolves it.
    const resolved = await app.inject({ method: "POST", url: `/api/anomaly/${id}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_PLAIN_KEY) });
    expect(resolved.statusCode).toBe(200);
    // The reporter resolves its own protocol-failure report.
    const own = await app.inject({ method: "POST", url: `/api/anomaly/${pf.json().anomalyId}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_PLAIN_KEY) });
    expect(own.statusCode).toBe(200);
  });

  it("holds no more open reports from one reporter than the bound", async () => {
    const { ANOMALY_OPEN_PER_REPORTER } = await import("../routes/anomaly.js");
    _clearAnomaliesForTests();
    const report = { severity: "info", category: "timeout", description: "TEST" };
    for (let i = 0; i < ANOMALY_OPEN_PER_REPORTER; i++) {
      expect((await app.inject({ method: "POST", url: "/api/anomaly/report", payload: report, headers: bearer(TEST_STRANGER_KEY) })).statusCode).toBe(200);
    }
    const over = await app.inject({ method: "POST", url: "/api/anomaly/report", payload: report, headers: bearer(TEST_STRANGER_KEY) });
    expect(over.statusCode).toBe(429);
    expect(over.json().error).toBe("anomaly_limit");
    expect((await app.inject({ method: "POST", url: "/api/anomaly/report", payload: report, headers: bearer(TEST_WALLET_KEY) })).statusCode).toBe(200);
  });

  it("a full store makes room by dropping its oldest resolved report", async () => {
    const { _setAnomalyStoreLimitForTests, ANOMALY_STORE_LIMIT } = await import("../routes/anomaly.js");
    _clearAnomaliesForTests();
    _setAnomalyStoreLimitForTests(3);
    try {
      const report = { severity: "info", category: "timeout", description: "TEST" };
      const post = (key: string) => app.inject({ method: "POST", url: "/api/anomaly/report", payload: report, headers: bearer(key) });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await post(TEST_STRANGER_KEY);
        expect(r.statusCode).toBe(200);
        ids.push(r.json().anomalyId);
      }
      // Every report is open: the store refuses until one is resolved, by the name of a full store, since this
      // reporter holds none of them.
      const full = await post(TEST_WALLET_KEY);
      expect(full.statusCode).toBe(429);
      expect(full.json().error).toBe("anomaly_store_full");
      const resolved = await app.inject({ method: "POST", url: `/api/anomaly/${ids[0]}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_STRANGER_KEY) });
      expect(resolved.statusCode).toBe(200);
      // The resolved report gives way; the open ones stay.
      expect((await post(TEST_WALLET_KEY)).statusCode).toBe(200);
      const again = await app.inject({ method: "POST", url: `/api/anomaly/${ids[0]}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_STRANGER_KEY) });
      expect(again.statusCode).toBe(404);
      const open = await app.inject({ method: "GET", url: "/api/anomaly/unresolved", headers: bearer(TEST_STRANGER_KEY) });
      expect(open.json().anomalies.map((a: { anomalyId: string }) => a.anomalyId)).toEqual(expect.arrayContaining(ids.slice(1)));
    } finally {
      _setAnomalyStoreLimitForTests(ANOMALY_STORE_LIMIT);
    }
  });

  it("holds no more bytes than its byte bound, and a resolved report gives its bytes back", async () => {
    const { _setAnomalyStoreBytesForTests, _anomalyHeldBytesForTests, ANOMALY_STORE_BYTES } = await import("../routes/anomaly.js");
    _clearAnomaliesForTests();
    _setAnomalyStoreBytesForTests(64 * 1024);
    try {
      const big = { severity: "info", category: "timeout", description: "TEST", evidence: { TEST_blob: "x".repeat(20 * 1024) } };
      const post = (key: string) => app.inject({ method: "POST", url: "/api/anomaly/report", payload: big, headers: bearer(key) });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await post(TEST_STRANGER_KEY);
        expect(r.statusCode).toBe(200);
        ids.push(r.json().anomalyId);
      }
      const full = await post(TEST_WALLET_KEY);
      expect(full.statusCode).toBe(429);
      expect(full.json().error).toBe("anomaly_store_full");
      expect(_anomalyHeldBytesForTests()).toBeLessThanOrEqual(64 * 1024);
      // A resolution that does not fit is refused like a report.
      const long = await app.inject({ method: "POST", url: `/api/anomaly/${ids[0]}/resolve`, payload: { resolution: "y".repeat(20 * 1024) }, headers: bearer(TEST_STRANGER_KEY) });
      expect(long.statusCode).toBe(429);
      const resolved = await app.inject({ method: "POST", url: `/api/anomaly/${ids[0]}/resolve`, payload: { resolution: "TEST" }, headers: bearer(TEST_STRANGER_KEY) });
      expect(resolved.statusCode).toBe(200);
      expect((await post(TEST_WALLET_KEY)).statusCode).toBe(200);
      expect(_anomalyHeldBytesForTests()).toBeLessThanOrEqual(64 * 1024);
    } finally {
      _setAnomalyStoreBytesForTests(ANOMALY_STORE_BYTES);
    }
  });
});
