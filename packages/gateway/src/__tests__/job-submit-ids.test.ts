/**
 * POST /api/jobs/submit and PATCH /api/jobs/:jobId/status, walked with a stranger's wallet and
 * with nobody signed in: a submission never shows whether a job id exists, and a job's status is
 * moved only by its kernel's operator or the admin.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { jobSubmitRoutes } from "../routes/job-submit.js";
import { jobRoutes } from "../routes/jobs.js";
import { initStore, closeStore, getRepos } from "../db.js";

const TEST_ADMIN_KEY = "TEST_job_submit_ids_admin";
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const TEST_OPERATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // local chain 31337, account 2
const TEST_OWN_KERNEL = "kernel-TEST-own";

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  Object.assign(req, { provenWallet: wallet, provenWalletVia: "siwe-session", provenWalletCarrier: "bearer-session", userId: wallet, operatorId: wallet });
}

let app: FastifyInstance;
let takenJobId: string;
let kernelId: string;

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
  initStore({ seed: true });
  app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(jobSubmitRoutes);
  await app.register(jobRoutes);
  await app.ready();
  const first = await app.inject({ method: "POST", url: "/api/jobs/submit", headers: { "x-admin-key": TEST_ADMIN_KEY }, payload: { jobId: "job-TEST-taken", stepId: "step-TEST", kernelId: "kernel-nyc", queueOnly: true } });
  expect(first.statusCode, first.body).toBe(200);
  takenJobId = first.json().jobId;
  expect(takenJobId).toBe("job-TEST-taken");
  kernelId = getRepos().jobs.findById(takenJobId)!.kernelId;
  const repos = getRepos();
  repos.kernels.insert({ ...repos.kernels.findById(kernelId)!, id: TEST_OWN_KERNEL, operatorAddress: TEST_OPERATOR });
});

afterAll(async () => {
  await app.close();
  delete process.env.PCC_ADMIN_KEY;
  closeStore();
});

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

describe("a job submission never shows whether an id exists", () => {
  for (const [who, headers] of callers) {
    it(`gives ${who} a server id for a taken id and a free id alike, and leaves the taken job alone`, async () => {
      const before = getRepos().jobs.findById(takenJobId);
      const taken = await app.inject({ method: "POST", url: "/api/jobs/submit", headers, payload: { jobId: takenJobId, stepId: "step-TEST", kernelId, queueOnly: true } });
      const free = await app.inject({ method: "POST", url: "/api/jobs/submit", headers, payload: { jobId: "job-TEST-free", stepId: "step-TEST", kernelId, queueOnly: true } });
      expect(taken.statusCode, taken.body).toBe(200);
      expect(free.statusCode, free.body).toBe(200);
      expect(taken.json().jobId).not.toBe(takenJobId);
      expect(free.json().jobId).not.toBe("job-TEST-free");
      expect(Object.keys(taken.json()).sort()).toEqual(Object.keys(free.json()).sort());
      expect(getRepos().jobs.findById("job-TEST-free")).toBeUndefined();
      expect(getRepos().jobs.findById(takenJobId)).toEqual(before);
    });

    it(`answers ${who} moving a job's status as for a job that does not exist`, async () => {
      const real = await app.inject({ method: "PATCH", url: `/api/jobs/${takenJobId}/status`, headers, payload: { status: "failed" } });
      const missing = await app.inject({ method: "PATCH", url: "/api/jobs/job-TEST-missing/status", headers, payload: { status: "failed" } });
      expect(real.statusCode).toBe(404);
      expect(real.json()).toEqual(missing.json());
      expect(getRepos().jobs.findById(takenJobId)?.status).toBe("queued");
    });
  }

  it("gives the proven operator of their own kernel a server id for a taken id and a free id alike", async () => {
    const headers = { "x-test-wallet": TEST_OPERATOR };
    const before = getRepos().jobs.findById(takenJobId);
    const taken = await app.inject({ method: "POST", url: "/api/jobs/submit", headers, payload: { jobId: takenJobId, stepId: "step-TEST", kernelId: TEST_OWN_KERNEL, capabilityId: before!.capabilityId, queueOnly: true } });
    const free = await app.inject({ method: "POST", url: "/api/jobs/submit", headers, payload: { jobId: "job-TEST-free-own", stepId: "step-TEST", kernelId: TEST_OWN_KERNEL, capabilityId: before!.capabilityId, queueOnly: true } });
    expect(taken.statusCode, taken.body).toBe(200);
    expect(free.statusCode, free.body).toBe(200);
    expect(taken.json().jobId).not.toBe(takenJobId);
    expect(free.json().jobId).not.toBe("job-TEST-free-own");
    expect(getRepos().jobs.findById("job-TEST-free-own")).toBeUndefined();
    expect(getRepos().jobs.findById(takenJobId)).toEqual(before);
  });

  it("refuses the admin a jobId that is taken, without running anything", async () => {
    const res = await app.inject({ method: "POST", url: "/api/jobs/submit", headers: { "x-admin-key": TEST_ADMIN_KEY }, payload: { jobId: takenJobId, stepId: "step-TEST", kernelId, queueOnly: true } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("job_id_unavailable");
  });
});
