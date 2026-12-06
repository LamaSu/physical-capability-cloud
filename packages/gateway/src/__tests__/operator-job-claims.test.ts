import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { schema, sql } from "@pcc/store";
import { provisionApiKey, resolveApiKey } from "../auth/api-key-auth.js";
import { AUTHENTICATION_REQUIRED } from "../auth/kernel-authority.js";
import { apiGate } from "../middleware/api-gate.js";
import { operatorRelayRoutes } from "../routes/operator-relay.js";
import { kernelRoutes } from "../routes/kernels.js";
import { jobRoutes } from "../routes/jobs.js";
import { closeWorkflowStore } from "../workflow-store.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { applyUnavailablePolicy, POLICY_CASES } from "./helpers/emergency-stop-policy-cases.js";

const savedEnv = Object.fromEntries(["PCC_DB_PATH", "PCC_ADMIN_KEY", "MOCK_SETTLEMENT", "WORKFLOW_DB_PATH"]
  .map((key) => [key, process.env[key]]));
const ADMIN = "job-claims-admin";
const OPERATORS = {
  A: "0xA000000000000000000000000000000000000085",
  B: "0xB000000000000000000000000000000000000085",
};
type Operator = keyof typeof OPERATORS;
const keys = { A: "", B: "" };
const bearer = (operator: Operator) => ({ authorization: `Bearer ${keys[operator]}` });
const asAdmin = () => ({ ...bearer("A"), "x-admin-key": ADMIN });
const asProven = (operator: Operator) => ({ ...bearer(operator === "A" ? "B" : "A"), "x-test-proven-wallet": OPERATORS[operator] });
const OTHER_TOKEN = "de".repeat(32);
let app: FastifyInstance;
let ungated: FastifyInstance;
let sequence = 0;

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = ADMIN;
  process.env.MOCK_SETTLEMENT = "true";
  process.env.WORKFLOW_DB_PATH = ":memory:";
  closeWorkflowStore();
  closeStore();
  initStore({ seed: true });
  const setProvenWallet = async (req: FastifyRequest) => {
    const proven = req.headers["x-test-proven-wallet"];
    if (typeof proven === "string") {
      (req as unknown as { provenWallet: string }).provenWallet = proven;
      req.provenWalletCarrier = "key";
    }
  };
  app = Fastify({ logger: false });
  app.addHook("onRequest", setProvenWallet);
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(operatorRelayRoutes);
  await app.ready();
  ungated = Fastify({ logger: false });
  ungated.addHook("onRequest", setProvenWallet);
  ungated.addHook("onRequest", async (req) => {
    const key = resolveApiKey(req);
    if (key) {
      req.apiKeyId = key.id;
      req.operatorId = key.operatorId;
      req.userId = key.operatorId as `0x${string}`;
    }
  });
  await ungated.register(operatorRelayRoutes);
  await ungated.register(jobRoutes);
  await ungated.ready();
  for (const operator of ["A", "B"] as const) {
    keys[operator] = provisionApiKey({ operatorId: OPERATORS[operator], scopes: ["*"] }).rawKey;
  }
});
beforeEach(() => vi.restoreAllMocks());
afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
  await ungated.close();
  closeWorkflowStore();
  closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fixture(operator: Operator = "A", status = "queued", signed = true) {
  const suffix = ++sequence;
  const kernelId = `kernel-claim-${suffix}`;
  const jobId = `job-claim-${suffix}`;
  const repos = getRepos();
  const reg = await app.inject({ method: "POST", url: "/api/kernels", headers: bearer(operator),
    payload: { id: kernelId, name: kernelId, location: { lat: 1, lng: 1 }, physicalAddress: "Claims test" } });
  expect(reg.statusCode).toBe(201);
  repos.kernels.update(kernelId, { signingKeyAlgorithm: signed ? "ed25519" : null,
    signingKeyPublicKey: signed ? "ab".repeat(32) : null, signingAddress: null });
  const capabilityId = `cap-claim-${suffix}`;
  repos.capabilities.insert({ ...repos.capabilities.findAll()[0]!, id: capabilityId, kernelId });
  repos.jobs.insert({ ...repos.jobs.findAll()[0]!, id: jobId, kernelId, capabilityId,
    cwmId: `cwm-claim-${suffix}`, status, completedAt: null, evidenceBundleId: null });
  return { kernelId, jobId, operator };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const statusOf = (f: Fixture) => getRepos().jobs.findById(f.jobId)!.status;
const claimRow = (f: Fixture) => getStore().db.get<{
  job_id: string; kernel_id: string; token_hash: string; claimed_at: string;
  lease_expires_at: string; ended_at: string | null; end_reason: string | null;
}>(sql`SELECT * FROM job_claims WHERE job_id = ${f.jobId}`);
const noClaim = (f: Fixture, status = "queued") => {
  expect(statusOf(f)).toBe(status);
  expect(claimRow(f)).toBeUndefined();
};
const claim = (f: Fixture, headers = bearer(f.operator), server = app, kernelId: unknown = f.kernelId) =>
  server.inject({ method: "POST", url: `/api/operator/jobs/${f.jobId}/claim`, headers, payload: { kernelId } });
async function claimed(f: Fixture) {
  const res = await claim(f);
  expect(res.statusCode).toBe(200);
  return res.json().claimToken as string;
}
const renew = (f: Fixture, claimToken: unknown, headers = bearer(f.operator), server = app) =>
  server.inject({ method: "POST", url: `/api/operator/jobs/${f.jobId}/claim/renew`, headers, payload: { claimToken } });
const jobStatus = (f: Fixture, status: string, claimToken?: unknown) =>
  app.inject({ method: "POST", url: "/api/operator/job-status", headers: bearer(f.operator),
    payload: { jobId: f.jobId, kernelId: f.kernelId, status, ...(claimToken === undefined ? {} : { claimToken }) } });
const evidence = (f: Fixture, claimToken?: unknown) =>
  app.inject({ method: "POST", url: "/api/operator/evidence", headers: asProven(f.operator), payload: {
    jobId: f.jobId, kernelId: f.kernelId, ...(claimToken === undefined ? {} : { claimToken }),
    evidence: { events: [{ type: "execution_completed", timestamp: "2026-10-10T12:00:00.000Z",
      source: { deviceId: "claims-printer", deviceType: "fdm", kernelId: f.kernelId }, payload: { jobId: f.jobId, ok: true } }] },
  } });
const patch = (f: Fixture, status: string) => ungated.inject({ method: "PATCH", url: `/api/jobs/${f.jobId}/status`, payload: { status } });
const heartbeat = (f: Fixture, fields: Record<string, unknown> = {}, kernelRoute = false) =>
  app.inject({ method: "POST", url: kernelRoute ? `/api/kernels/${f.kernelId}/heartbeat` : "/api/operator/heartbeat",
    headers: bearer(f.operator), payload: { kernelId: f.kernelId, ...fields } });
const poll = (f: Fixture) => app.inject({ method: "GET", url: `/api/operator/jobs?kernelId=${f.kernelId}`, headers: bearer(f.operator) });
function refused(res: { statusCode: number; json(): any }, status: number, error: string) {
  expect(res.statusCode).toBe(status);
  expect(res.json().error).toBe(error);
  if ([404, 409, 503].includes(status) && error !== "claimed_job_not_requeued" && error !== "settlement_owned_status") {
    expect(res.json().message).toEqual(expect.any(String));
    expect(res.json().message.length).toBeGreaterThan(0);
  }
}
function setLease(f: Fixture, millisecondsFromNow: number) {
  const value = new Date(Date.now() + millisecondsFromNow).toISOString();
  getStore().db.run(sql`UPDATE job_claims SET lease_expires_at = ${value} WHERE job_id = ${f.jobId}`);
  return value;
}
function setStop(f: Fixture, stopped: boolean) {
  applyUnavailablePolicy(f.kernelId, POLICY_CASES.find((c) => c.label === (stopped ? "emergencyStop true" : "null policy"))!);
}
function paid(f: Fixture) {
  getStore().db.insert(schema.negotiationSessions).values({ id: `session-${f.jobId}`, status: "committed",
    userAgentId: "user-agent-001", kernelId: f.kernelId, capabilityType: "fdm", operatorConstraints: {}, jobId: f.jobId,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }).run();
}
const bundles = (f: Fixture) => getStore().db.all(sql`SELECT * FROM evidence_bundles WHERE job_id = ${f.jobId}`);

// Each cell owns its fixtures. No new table or claims-service export is used in shared setup.
describe("Atomic job claim", () => {
  it("CL1", async () => {
    const f = await fixture();
    const res = await claim(f);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ claimed: true, jobId: f.jobId, claimToken: expect.stringMatching(/^[0-9a-f]{64}$/), leaseSeconds: 120 });
    expect(statusOf(f)).toBe("in_progress");
    const row = claimRow(f)!;
    expect(row).toEqual({ job_id: f.jobId, kernel_id: f.kernelId,
      token_hash: createHash("sha256").update(res.json().claimToken).digest("hex"),
      claimed_at: expect.any(String), lease_expires_at: expect.any(String), ended_at: null, end_reason: null });
    expect(new Date(row.claimed_at).toISOString()).toBe(row.claimed_at);
    expect(new Date(row.lease_expires_at).toISOString()).toBe(row.lease_expires_at);
    expect(Date.parse(row.lease_expires_at) - Date.parse(row.claimed_at)).toBe(120_000);
    expect(Object.values(row)).not.toContain(res.json().claimToken);
    const db = getStore().db;
    expect(db.all(sql`PRAGMA foreign_key_list(job_claims)`)).toEqual([]);
    expect(db.all(sql`PRAGMA foreign_key_list(kernel_accepting_jobs)`)).toEqual([]);
    expect(db.all<{ name: string }>(sql`PRAGMA index_list(job_claims)`).some((i) =>
      db.all<{ name: string }>(sql.raw(`PRAGMA index_info('${i.name}')`)).some((c) => c.name === "lease_expires_at"))).toBe(true);
    expect(() => db.run(sql`INSERT INTO kernel_accepting_jobs VALUES ('invalid', 2, 'now')`)).toThrow();
  });
  it("CL2", async () => {
    const f = await fixture(); await claimed(f);
    const res = await poll(f); expect(res.statusCode).toBe(200);
    expect(res.json().jobs.map((j: { id: string }) => j.id)).not.toContain(f.jobId);
  });
  it("CL3", async () => {
    const f = await fixture(); const token = await claimed(f);
    const before = claimRow(f); const job = getRepos().jobs.findById(f.jobId);
    refused(await claim(f), 409, "not_claimable");
    refused(await claim(f, asAdmin()), 409, "not_claimable");
    expect(claimRow(f)).toEqual(before); expect(getRepos().jobs.findById(f.jobId)).toEqual(job);
    expect((await renew(f, token)).statusCode).toBe(200);
  });
  it("CL4", async () => {
    const f = await fixture(); const res = await Promise.all([claim(f), claim(f)]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    refused(res.find((r) => r.statusCode === 409)!, 409, "not_claimable");
    expect(getStore().db.all(sql`SELECT * FROM job_claims WHERE job_id = ${f.jobId}`)).toHaveLength(1);
  });
  it("CL5a", async () => {
    const f = await fixture();
    for (const kernelId of [undefined, "", null, 42, {}, []]) {
      const res = await claim(f, bearer("A"), app, kernelId === undefined ? null : kernelId);
      expect(res.statusCode).toBe(400); expect(res.json()).toEqual({ error: "kernelId must be a non-empty string" }); noClaim(f);
    }
    const res = await app.inject({ method: "POST", url: `/api/operator/jobs/${f.jobId}/claim`, headers: bearer("A"), payload: {} });
    expect(res.statusCode).toBe(400); expect(res.json()).toEqual({ error: "kernelId must be a non-empty string" }); noClaim(f);
  });
  it("CL5b", async () => {
    const f = await fixture(); refused(await claim({ ...f, jobId: `${f.jobId}-missing` }), 404, "job_not_found");
  });
  it("CL5c", async () => {
    const f = await fixture(); refused(await claim(f, bearer("B")), 403, "forbidden"); noClaim(f);
  });
  it("CL5d", async () => {
    const f = await fixture(); const b = await fixture("B");
    refused(await claim(f, bearer("A"), app, b.kernelId), 409, "kernel_mismatch"); noClaim(f);
  });
  it("CL6a", async () => {
    const f = await fixture(); refused(await claim(f, {}), 401, "api_key_required"); expect(statusOf(f)).toBe("queued");
  });
  it("CL6b", async () => {
    const f = await fixture(); const read = vi.spyOn(getRepos().jobs, "findById");
    const res = await claim({ ...f, jobId: `${f.jobId}-missing` }, {}, ungated);
    expect(res.statusCode).toBe(401); expect(res.json()).toEqual(AUTHENTICATION_REQUIRED); expect(read).not.toHaveBeenCalled();
  });
  it("CL6c", async () => {
    const f = await fixture(); const read = vi.spyOn(getRepos().jobs, "findById");
    const res = await renew({ ...f, jobId: `${f.jobId}-missing` }, OTHER_TOKEN, {}, ungated);
    expect(res.statusCode).toBe(401); expect(res.json()).toEqual(AUTHENTICATION_REQUIRED); expect(read).not.toHaveBeenCalled();
  });
  it("CL7", async () => {
    const f = await fixture(); await claimed(f); const before = claimRow(f);
    getStore().db.run(sql`UPDATE jobs SET status = 'queued' WHERE id = ${f.jobId}`);
    refused(await claim(f), 409, "not_claimable"); expect(statusOf(f)).toBe("queued"); expect(claimRow(f)).toEqual(before);
  });
  for (const [id, status] of [["CL8a", "pending"], ["CL8b", "paused"]]) it(id, async () => {
    const f = await fixture("A", status); refused(await claim(f), 409, "not_claimable"); noClaim(f, status);
  });
});

describe("Signer, stop and settlement checks", () => {
  it("SG1", async () => {
    const f = await fixture("A", "queued", false); const res = await claim(f);
    refused(res, 409, "kernel_signer_required"); expect(res.json().message).toContain("signing key"); noClaim(f);
  });
  it("SG2", async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, 10_000); const before = claimRow(f);
    getRepos().kernels.update(f.kernelId, { signingKeyAlgorithm: null, signingKeyPublicKey: null, signingAddress: null });
    refused(await renew(f, token), 409, "kernel_signer_required"); expect(claimRow(f)).toEqual(before); expect(statusOf(f)).toBe("in_progress");
  });
  for (const [id, stopped, status, error] of [["ES1a", true, 409, "stopped"], ["ES1b", false, 503, "stop_unavailable"]] as const) it(id, async () => {
    const f = await fixture(); setStop(f, stopped); refused(await claim(f), status, error); noClaim(f);
  });
  for (const [id, stopped, status, error] of [["ES2a", true, 409, "stopped"], ["ES2b", false, 503, "stop_unavailable"]] as const) it(id, async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, 10_000); const before = claimRow(f);
    setStop(f, stopped); refused(await renew(f, token), status, error); expect(claimRow(f)).toEqual(before); expect(statusOf(f)).toBe("in_progress");
  });
  it("PD1", async () => {
    const f = await fixture(); paid(f); refused(await claim(f), 409, "paid_job_not_claimable"); noClaim(f);
  });
});

describe("Renewable job lease", () => {
  it("RN1", async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, 10_000);
    const before = Date.now(); const res = await renew(f, token); const after = Date.now();
    expect(res.statusCode).toBe(200); expect(res.json()).toEqual({ renewed: true, jobId: f.jobId, leaseSeconds: 120 });
    const lease = Date.parse(claimRow(f)!.lease_expires_at);
    expect(lease).toBeGreaterThanOrEqual(before + 120_000); expect(lease).toBeLessThanOrEqual(after + 120_000);
  });
  it("RN2a", async () => {
    const f = await fixture();
    for (const token of ["abc", "AB".repeat(32), "a".repeat(63), "a".repeat(65), "a".repeat(64) + "\n", "g".repeat(64), null, 42]) {
      const res = await renew(f, token); refused(res, 400, "claim_token_required"); expect(res.json()).toEqual({ error: "claim_token_required" });
    }
    noClaim(f);
  });
  it("RN2b", async () => {
    const f = await fixture(); await claimed(f); const before = claimRow(f);
    refused(await renew(f, OTHER_TOKEN), 409, "token_mismatch"); expect(claimRow(f)).toEqual(before);
  });
  it("RN2c", async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, 10_000); const before = claimRow(f);
    refused(await renew(f, token, bearer("B")), 403, "forbidden"); expect(claimRow(f)).toEqual(before);
  });
  it("RN2d", async () => {
    const f = await fixture(); refused(await renew(f, OTHER_TOKEN), 409, "not_claimed"); noClaim(f);
  });
  it("RN2e", async () => {
    const f = await fixture(); refused(await renew({ ...f, jobId: `${f.jobId}-missing` }, OTHER_TOKEN), 404, "job_not_found");
  });
  it("RN3a", async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, -1000);
    refused(await renew(f, token), 409, "lease_expired"); expect(statusOf(f)).toBe("failed");
    expect(claimRow(f)).toMatchObject({ end_reason: "lease_expired", ended_at: expect.any(String) });
    refused(await claim(f), 409, "not_claimable");
  });
  it("RN3b", async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, -1000);
    const { sweepExpiredJobClaims } = await import("../services/job-claims.js");
    expect(sweepExpiredJobClaims(new Date())).toBeGreaterThanOrEqual(1);
    refused(await renew(f, token), 409, "lease_expired");
  });
  it("RN4a", async () => {
    for (const status of ["completed", "failed", "cancelled"]) {
      const f = await fixture(); const token = await claimed(f); const res = await jobStatus(f, status, token);
      expect(res.statusCode).toBe(200); expect(res.json().updated).toBe(true);
      expect(claimRow(f)).toMatchObject({ end_reason: status, ended_at: expect.any(String) });
      refused(await renew(f, token), 409, "claim_ended");
    }
  });
  it("RN4b", async () => {
    const f = await fixture(); const token = await claimed(f); expect((await patch(f, "cancelled")).statusCode).toBe(200);
    refused(await renew(f, token), 409, "claim_ended");
    expect(claimRow(f)).toMatchObject({ end_reason: "cancelled", ended_at: expect.any(String) });
  });
  it("RN4c", async () => {
    const f = await fixture(); const token = await claimed(f); expect((await jobStatus(f, "completed", token)).statusCode).toBe(200);
    const ended = claimRow(f)!.ended_at; setLease(f, -1000); refused(await renew(f, token), 409, "claim_ended");
    expect(statusOf(f)).toBe("completed"); expect(claimRow(f)).toMatchObject({ end_reason: "completed", ended_at: ended });
  });
  for (const [id, seconds, success] of [["RN5a", 90_001, false], ["RN5b", 89_940, true]] as const) it(id, async () => {
    const f = await fixture(); const token = await claimed(f);
    getStore().db.run(sql`UPDATE job_claims SET claimed_at = ${new Date(Date.now() - seconds * 1000).toISOString()} WHERE job_id = ${f.jobId}`);
    setLease(f, 10_000);
    const before = claimRow(f); const res = await renew(f, token);
    if (success) expect(res.statusCode).toBe(200);
    else { refused(res, 409, "hold_cap_reached"); expect(claimRow(f)).toEqual(before); }
  });
  it("RN6", async () => {
    const f = await fixture(); const token = await claimed(f);
    getStore().db.run(sql`UPDATE jobs SET status = 'queued' WHERE id = ${f.jobId}`);
    refused(await renew(f, token), 409, "claim_ended"); expect(claimRow(f)).toMatchObject({ end_reason: "queued", ended_at: expect.any(String) });
  });
  it("RN7", async () => {
    const f = await fixture(); const token = await claimed(f); const res = await jobStatus(f, "paused", token);
    expect(res.statusCode).toBe(200); expect(res.json().updated).toBe(true);
    expect((await renew(f, token)).statusCode).toBe(200); expect(claimRow(f)!.ended_at).toBeNull();
  });
});

describe("Lease expiry", () => {
  it("EX1", async () => {
    const f = await fixture(); const live = await fixture(); await claimed(f); await claimed(live);
    const now = new Date();
    getStore().db.run(sql`UPDATE job_claims SET lease_expires_at = ${now.toISOString()} WHERE job_id = ${f.jobId}`);
    const before = claimRow(live);
    const { sweepExpiredJobClaims, startJobClaimSweeper, stopJobClaimSweeper } = await import("../services/job-claims.js");
    expect(sweepExpiredJobClaims(now)).toBe(1); expect(statusOf(f)).toBe("failed");
    expect(claimRow(f)).toMatchObject({ end_reason: "lease_expired", ended_at: now.toISOString() });
    expect(statusOf(live)).toBe("in_progress"); expect(claimRow(live)).toEqual(before);
    expect(sweepExpiredJobClaims(now)).toBe(0);
    const interval = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    try {
      const first = startJobClaimSweeper(); const second = startJobClaimSweeper();
      expect(first.intervalSec).toBe(60); expect(second.intervalSec).toBe(60);
      expect(interval).toHaveBeenCalledTimes(1); expect(interval.mock.calls[0][1]).toBe(60_000);
      const timer = interval.mock.results[0].value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      stopJobClaimSweeper(); expect(clear).toHaveBeenCalledTimes(1);
      stopJobClaimSweeper(); expect(clear).toHaveBeenCalledTimes(1);
    } finally { stopJobClaimSweeper(); }
  });
  it("EX2", async () => {
    const f = await fixture(); await claimed(f); expect((await patch(f, "cancelled")).statusCode).toBe(200); setLease(f, -1000);
    const { sweepExpiredJobClaims } = await import("../services/job-claims.js"); sweepExpiredJobClaims(new Date());
    expect(statusOf(f)).toBe("cancelled"); expect(claimRow(f)).toMatchObject({ end_reason: "lease_expired", ended_at: expect.any(String) });
  });
  it("EX3", async () => {
    const f = await fixture(); const second = await fixture(); await claimed(f);
    getStore().db.run(sql`UPDATE jobs SET kernel_id = ${second.kernelId} WHERE id = ${f.jobId}`); setLease(f, -1000);
    const { sweepExpiredJobClaims } = await import("../services/job-claims.js"); sweepExpiredJobClaims(new Date());
    expect(statusOf(f)).toBe("in_progress"); expect(claimRow(f)).toMatchObject({ end_reason: "lease_expired", ended_at: expect.any(String) });
  });
  it("EX4", async () => {
    const { startJobClaimSweeper, stopJobClaimSweeper } = await import("../services/job-claims.js");
    const error = new Error("sweep store read failed");
    const interval = vi.spyOn(globalThis, "setInterval");
    const select = vi.spyOn(getStore().db, "select").mockImplementationOnce(() => { throw error; });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      startJobClaimSweeper();
      const callback = interval.mock.calls[0][0] as () => void;
      expect(() => callback()).not.toThrow();
      expect(log).toHaveBeenCalledWith("[job-claim-sweeper] sweep failed:", error);
    } finally {
      stopJobClaimSweeper();
      interval.mockRestore(); select.mockRestore(); log.mockRestore();
    }
  });
});

describe("Claim tokens on status and evidence", () => {
  it("TK1a", async () => {
    const f = await fixture(); await claimed(f);
    for (const token of [undefined, "abc", "AB".repeat(32), "a".repeat(65), "a".repeat(64) + "\n"]) {
      refused(await jobStatus(f, "completed", token), 409, "claim_token_required"); expect(statusOf(f)).toBe("in_progress");
    }
    expect(claimRow(f)!.ended_at).toBeNull();
  });
  it("TK1b", async () => {
    const f = await fixture(); await claimed(f); refused(await jobStatus(f, "completed", OTHER_TOKEN), 409, "token_mismatch");
    expect(statusOf(f)).toBe("in_progress"); expect(claimRow(f)!.ended_at).toBeNull();
  });
  it("TK1c", async () => {
    const f = await fixture(); const token = await claimed(f); const res = await jobStatus(f, "in_progress", token);
    expect(res.statusCode).toBe(200); expect(res.json().updated).toBe(true); expect(claimRow(f)!.ended_at).toBeNull();
  });
  it("TK2a", async () => {
    const f = await fixture(); await claimed(f);
    for (const token of [undefined, "abc", "AB".repeat(32), "a".repeat(65), "a".repeat(64) + "\n"]) {
      refused(await evidence(f, token), 409, "claim_token_required"); expect(bundles(f)).toHaveLength(0);
    }
  });
  it("TK2b", async () => {
    const f = await fixture(); await claimed(f); refused(await evidence(f, OTHER_TOKEN), 409, "token_mismatch"); expect(bundles(f)).toHaveLength(0);
  });
  it("TK2c", async () => {
    const f = await fixture(); const token = await claimed(f); const res = await evidence(f, token);
    expect(res.statusCode).toBe(200); expect(res.json().stored).toBe(true); expect(bundles(f)).toHaveLength(1); expect(claimRow(f)!.ended_at).toBeNull();
  });
  it("TK3a", async () => {
    const f = await fixture();
    for (const token of [undefined, "ignored-legacy-token"]) {
      const res = await jobStatus(f, "in_progress", token); expect(res.statusCode).toBe(200); expect(res.json().updated).toBe(true);
    }
  });
  it("TK3b", async () => {
    const f = await fixture();
    for (const token of [undefined, "ignored-legacy-token"]) {
      const res = await evidence(f, token); expect(res.statusCode).toBe(200); expect(res.json().stored).toBe(true);
    }
  });
  for (const [id, route] of [["TK4a", jobStatus], ["TK4b", evidence]] as const) it(id, async () => {
    const f = await fixture(); const token = await claimed(f); expect((await jobStatus(f, "completed", token)).statusCode).toBe(200);
    const before = claimRow(f);
    const send = (value: string) => route === evidence ? evidence(f, value) : jobStatus(f, "completed", value);
    refused(await send(token), 409, "claim_ended");
    // Token comparison precedes ended-state disclosure.
    refused(await send(OTHER_TOKEN), 409, "token_mismatch");
    expect(claimRow(f)).toEqual(before); if (route === evidence) expect(bundles(f)).toHaveLength(0);
  });
  for (const [id, useEvidence] of [["TK4c", false], ["TK4d", true]] as const) it(id, async () => {
    const f = await fixture(); const token = await claimed(f); setLease(f, -1000);
    const send = (value: string) => useEvidence ? evidence(f, value) : jobStatus(f, "in_progress", value);
    // A bad token cannot trigger lazy expiry.
    refused(await send(OTHER_TOKEN), 409, "token_mismatch"); expect(statusOf(f)).toBe("in_progress"); expect(claimRow(f)!.ended_at).toBeNull();
    refused(await send(token), 409, "lease_expired"); expect(statusOf(f)).toBe("failed");
    const before = claimRow(f); expect(before).toMatchObject({ end_reason: "lease_expired", ended_at: expect.any(String) });
    refused(await send(token), 409, "lease_expired"); expect(claimRow(f)).toEqual(before);
    if (useEvidence) expect(bundles(f)).toHaveLength(0);
  });
  it("TK5", async () => {
    const f = await fixture(); const token = await claimed(f); paid(f); const before = claimRow(f);
    refused(await jobStatus(f, "completed", token), 409, "settlement_owned_status"); expect(claimRow(f)).toEqual(before);
    expect((await renew(f, token)).statusCode).toBe(200); expect(claimRow(f)!.ended_at).toBeNull();
  });
});

describe("Claimed jobs never requeue", () => {
  it("RQ1", async () => {
    const f = await fixture(); const token = await claimed(f);
    refused(await jobStatus(f, "queued", token), 409, "claimed_job_not_requeued"); expect(statusOf(f)).toBe("in_progress");
  });
  it("RQ2", async () => {
    const f = await fixture(); await claimed(f);
    refused(await patch(f, "pending"), 409, "claimed_job_not_requeued"); expect(statusOf(f)).toBe("in_progress");
  });
  for (const [id, usePatch] of [["RQ3a", false], ["RQ3b", true]] as const) it(id, async () => {
    const f = await fixture(); getStore().db.run(sql`UPDATE jobs SET status = 'in_progress' WHERE id = ${f.jobId}`);
    const res = await (usePatch ? patch(f, "queued") : jobStatus(f, "queued")); expect(res.statusCode).toBe(200);
    if (!usePatch) expect(res.json().updated).toBe(true); expect(statusOf(f)).toBe("queued");
  });
  it("RQ4", async () => {
    const f = await fixture(); const second = await fixture(); await claimed(f);
    getStore().db.run(sql`UPDATE jobs SET kernel_id = ${second.kernelId} WHERE id = ${f.jobId}`); setLease(f, -1000);
    const { sweepExpiredJobClaims } = await import("../services/job-claims.js"); sweepExpiredJobClaims(new Date());
    expect(claimRow(f)!.end_reason).toBe("lease_expired");
    refused(await patch(f, "queued"), 409, "claimed_job_not_requeued"); expect(statusOf(f)).toBe("in_progress");
  });
});

describe("Heartbeat acceptance flag", () => {
  for (const [id, kernelRoute] of [["AF1a", false], ["AF1b", true]] as const) it(id, async () => {
    const f = await fixture(); const before = Date.now(); const hb = await heartbeat(f, { acceptingJobs: false }, kernelRoute);
    expect(hb.statusCode).toBe(200); expect(hb.json()).toMatchObject({ acknowledged: true, kernelId: f.kernelId });
    const row = getStore().db.get<{ accepting: number; updated_at: string }>(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${f.kernelId}`)!;
    expect(row.accepting).toBe(0); expect(new Date(row.updated_at).toISOString()).toBe(row.updated_at);
    expect(Date.parse(row.updated_at)).toBeGreaterThanOrEqual(before); expect(Date.parse(row.updated_at)).toBeLessThanOrEqual(Date.now());
    const res = await claim(f); refused(res, 409, "not_accepting_jobs"); expect(res.json().message).toContain("acceptingJobs"); noClaim(f);
  });
  for (const [id, fields] of [["AF2a", {}], ["AF2b", { acceptingJobs: "true" }]] as const) it(id, async () => {
    const f = await fixture(); expect((await heartbeat(f, { acceptingJobs: false })).statusCode).toBe(200);
    const before = getStore().db.get(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${f.kernelId}`);
    expect((await heartbeat(f, fields)).statusCode).toBe(200);
    expect(getStore().db.get(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${f.kernelId}`)).toEqual(before);
    refused(await claim(f), 409, "not_accepting_jobs"); noClaim(f);
  });
  it("AF2c", async () => {
    const f = await fixture(); expect((await heartbeat(f, { acceptingJobs: "false" })).statusCode).toBe(200);
    expect(getStore().db.get(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${f.kernelId}`)).toBeUndefined();
    expect((await claim(f)).statusCode).toBe(200);
  });
  it("AF3", async () => {
    const f = await fixture();
    for (const acceptingJobs of [false, true]) expect((await heartbeat(f, { acceptingJobs })).statusCode).toBe(200);
    expect(getStore().db.get<{ accepting: number }>(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${f.kernelId}`)!.accepting).toBe(1);
    expect((await claim(f)).statusCode).toBe(200);
  });
  it("AF4", async () => {
    const f = await fixture(); expect((await heartbeat(f)).statusCode).toBe(200);
    expect(getStore().db.get(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${f.kernelId}`)).toBeUndefined();
    expect((await claim(f)).statusCode).toBe(200);
    const missing = `${f.kernelId}-missing`;
    const res = await ungated.inject({ method: "POST", url: "/api/operator/heartbeat", headers: asAdmin(),
      payload: { kernelId: missing, acceptingJobs: false } });
    expect(res.statusCode).toBe(200);
    expect(getStore().db.get(sql`SELECT * FROM kernel_accepting_jobs WHERE kernel_id = ${missing}`)).toBeUndefined();
  });
  it("AF5", async () => {
    const f = await fixture(); const token = await claimed(f); expect((await heartbeat(f, { acceptingJobs: false })).statusCode).toBe(200);
    const edited = setLease(f, 10_000); expect((await renew(f, token)).statusCode).toBe(200);
    expect(claimRow(f)!.lease_expires_at > edited).toBe(true);
  });
});

describe("Poll and identifier compatibility", () => {
  it("ID1", async () => {
    const f = await fixture(); getRepos().jobs.insert({ ...getRepos().jobs.findById(f.jobId)!, id: "" });
    const res = await claim({ ...f, jobId: "" }); expect(res.statusCode).toBeGreaterThanOrEqual(400); expect(res.statusCode).toBeLessThan(500);
    expect(getRepos().jobs.findById("")!.status).toBe("queued");
  });
  for (const [id, stopped] of [["ST1a", false], ["ST1b", true]] as const) it(id, async () => {
    const f = await fixture(); if (stopped) setStop(f, true);
    const res = await poll(f); expect(res.statusCode).toBe(200); expect(res.json().emergencyStop).toBe(stopped ? "stopped" : "clear");
    expect(res.json().jobs.map((j: { id: string }) => j.id).includes(f.jobId)).toBe(!stopped);
  });
});
