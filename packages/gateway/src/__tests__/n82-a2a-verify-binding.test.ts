/** N82: pcc-verify resolves its caller and uses the job read gate. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { schema } from "@pcc/store";
import { getStore } from "../db.js";
import { __resetA2ATasksForTest } from "../routes/a2a-tasks.js";
import { SEED_OPERATORS } from "./helpers/job-read-party.js";

const WA = `0x${"aa".repeat(20)}`, WB = `0x${"bb".repeat(20)}`;
const WO1 = SEED_OPERATORS["kernel-nyc"];
const A = "job-n82-binding", MISSING = "job-n82-binding-missing";
const HASH = `sha256:${"c".repeat(64)}`, BUNDLE = randomUUID(), ADMIN = randomUUID();
const savedEnv = { ...process.env };
let app: FastifyInstance;
let buyer: Record<string, string>, stranger: Record<string, string>, operator: Record<string, string>;
let keyOnly: Record<string, string>, admin: Record<string, string>;
let sequence = 0;
const ip = () => `10.82.1.${++sequence}`;
function siwe(wallet: string) {
  const token = randomUUID(), now = new Date();
  getStore().repos.sessions.insert({ id: randomUUID(), walletAddress: wallet, token, createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), lastActiveAt: now.toISOString() });
  return { authorization: `Bearer ${token}` };
}
async function verify(headers: Record<string, string>, jobId?: string, id = "rpc-n82") {
  const response = await app.inject({ method: "POST", url: "/a2a/tasks/send", headers: { ...headers, "x-forwarded-for": ip() },
    payload: { jsonrpc: "2.0", id, method: "tasks/send", params: { skill: "pcc-verify", params: jobId === undefined ? {} : { jobId } } } });
  expect(response.statusCode).toBe(200);
  return response.json();
}
beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:"; process.env.PCC_SEED_DATA = "true";
  process.env.PCC_ADMIN_KEY = ADMIN; process.env.MOCK_SETTLEMENT = "true";
  delete process.env.TENANT_ENFORCE; delete process.env.PCC_A2A_AUTH_DISABLED;
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
  const store = getStore(), now = new Date().toISOString();
  store.repos.jobs.insert({ id: A, stepId: "step-n82-binding", cwmId: "cwm-n82-binding", capabilityId: "cap-nyc-fdm",
    kernelId: "kernel-nyc", status: "executing", assignedDevices: [] });
  store.db.insert(schema.negotiationSessions).values({ id: "sess-n82-binding", jobId: A, userAgentId: WA,
    status: "committed", kernelId: "kernel-nyc", capabilityType: "fdm", operatorConstraints: {}, createdAt: now, expiresAt: now }).run();
  store.repos.evidence.insert({ id: "bundle-n82-binding", jobId: A, stepId: "step-n82-binding", kernelId: "kernel-nyc",
    assuranceTier: 1, bundleHash: HASH, createdAt: now, kernelSignature: { signer: WO1, algorithm: "ed25519", value: "signature" },
    sessionKeyAuthorization: { n82: BUNDLE } as never });
  buyer = siwe(WA); stranger = siwe(WB); operator = siwe(WO1);
  const provision = await app.inject({ method: "POST", url: "/api/auth/provision", headers: { "x-forwarded-for": ip() },
    payload: { email: "n82-binding@example.invalid", name: "N82 binding" } });
  expect(provision.statusCode).toBe(201);
  keyOnly = { authorization: `Bearer ${provision.json().api_key}` }; admin = { ...keyOnly, "x-admin-key": ADMIN };
}, 120_000);
afterEach(() => { vi.restoreAllMocks(); __resetA2ATasksForTest(); delete process.env.PCC_A2A_AUTH_DISABLED; });
afterAll(async () => { await app?.close(); process.env = savedEnv; });

describe("N82 pcc-verify binding", () => {
  it("B1a a non-party and a missing job receive the same empty refusal artifact", async () => {
    const a = await verify(stranger, A), missing = await verify(stranger, MISSING);
    for (const body of [a, missing]) {
      expect(body.result.state).toBe("COMPLETED");
      expect(body.result.artifacts).toHaveLength(1);
      expect(body.result.artifacts[0].type).toBe("pcc.evidence");
      expect(body.result.artifacts[0].data.error).toBe("not_found");
      expect(Object.keys(body.result.artifacts[0].data).sort()).toEqual(["error", "jobId", "message"]);
      const raw = JSON.stringify(body); for (const needle of [HASH, BUNDLE, "jobStatus", "bundleCount", "executing"]) expect(raw).not.toContain(needle);
    }
    expect(a.result.pccJobId).toBe(A); expect(missing.result.pccJobId).toBe(MISSING);
    expect(JSON.stringify(a.result.artifacts)).toBe(JSON.stringify(missing.result.artifacts).split(MISSING).join(A));
    expect(a.result.artifacts[0]).toEqual({ type: "pcc.evidence", description: `No evidence for job ${A} that this caller may read`,
      data: { jobId: A, error: "not_found", message: `job '${A}' not found` } });
  });
  it("B1b key-only identity is unverified for every job id", async () => {
    const a = await verify(keyOnly, A), missing = await verify(keyOnly, MISSING);
    expect(a).toEqual(missing); expect(a.error.code).toBe(-32001);
    expect(a.error.data).toEqual({ skill: "pcc-verify", reason: "identity_unverified" }); expect(a).not.toHaveProperty("result");
  });
  it("B1c buyer operator and admin retain the existing evidence artifact", async () => {
    for (const headers of [buyer, operator, admin]) {
      const body = await verify(headers, A); expect(body.result.state).toBe("COMPLETED"); expect(body.result.pccJobId).toBe(A);
      const artifact = body.result.artifacts[0]; expect(artifact.type).toBe("pcc.evidence");
      expect(artifact.description).toBe(`Evidence bundles for job ${A}`);
      expect(artifact.data.jobStatus).toBe("executing"); expect(artifact.data.bundleCount).toBe(1);
      expect(artifact.data.bundles[0].bundleHash).toBe(HASH); expect(artifact.data.bundles[0].sessionKeyAuthorization.n82).toBe(BUNDLE);
    }
  });
  it("B1d anonymous requests obey both the route auth and the job precheck", async () => {
    process.env.PCC_A2A_AUTH_DISABLED = "true";
    const a = await verify({}, A), missing = await verify({}, MISSING);
    expect(a).toEqual(missing); expect(a.error.code).toBe(-32001);
    expect(a.error.data).toEqual({ skill: "pcc-verify", reason: "unauthenticated" }); expect(a).not.toHaveProperty("result");
    delete process.env.PCC_A2A_AUTH_DISABLED;
    for (const jobId of [A, MISSING]) expect((await verify({}, jobId)).error.code).toBe(-32600);
  });
  it("B1e missing jobId precedes the job gate", async () => {
    process.env.PCC_A2A_AUTH_DISABLED = "true";
    for (const headers of [{}, keyOnly, stranger, buyer, operator, admin]) {
      const body = await verify(headers); expect(body.error.code).toBe(-32603); expect(body.error.message).toBe("jobId required for pcc-verify");
    }
  });
  it("B1f job store failure is unavailable without any evidence row", async () => {
    vi.spyOn(getStore().repos.jobs, "findById").mockImplementation(() => { throw new Error(BUNDLE); });
    const body = await verify(buyer, A); expect(body.error.code).toBe(-32603);
    expect(body.error.message).toBe("The job record could not be read. Try again shortly.");
    expect(body.error.data).toEqual({ skill: "pcc-verify", reason: "read_model_unavailable" });
    expect(body).not.toHaveProperty("result"); expect(JSON.stringify(body)).not.toContain(BUNDLE); expect(JSON.stringify(body)).not.toContain(HASH);
  });
});
