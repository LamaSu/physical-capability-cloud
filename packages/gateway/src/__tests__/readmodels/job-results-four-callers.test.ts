/**
 * One made-up job walked with its buyer, the operator of the machine that produced its readings,
 * the administrator and a stranger: parameters are read by the buyer and the administrator,
 * results by the buyer, the operator and the administrator, and for the stranger the job does not
 * exist. Every reading keeps its source (device, simulated, unknown) whoever reads it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { schema } from "@pcc/store";
import { initStore, closeStore } from "../../db.js";
import { jobRoutes } from "../../routes/jobs.js";
import { provenWalletFor, SEED_OPERATORS } from "../helpers/job-read-party.js";

const BUYER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const STRANGER = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65"; // local chain 31337, account 4
const OPERATOR = SEED_OPERATORS["kernel-nyc"];
const ADMIN = `TEST_${randomUUID()}`;
const JOB = "job-TEST-four", MISSING = "job-TEST-four-missing", AT = "2026-10-01T10:00:00.000Z";
let app: FastifyInstance;
const savedEnv = { ...process.env };

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = ADMIN;
  delete process.env.TENANT_ENFORCE;
  const store = initStore({ seed: true });
  store.repos.jobs.insert({ id: JOB, stepId: "step-TEST", cwmId: "cwm-TEST", capabilityId: "cap-nyc-fdm", kernelId: "kernel-nyc",
    status: "executing", assignedDevices: [], startedAt: AT, parameters: { probe: "TEST_param" }, tenantId: null });
  store.db.insert(schema.negotiationSessions).values({ id: randomUUID(), jobId: JOB, userAgentId: BUYER, status: "committed",
    kernelId: "kernel-nyc", capabilityType: "fdm", operatorConstraints: {}, createdAt: AT, committedAt: AT, expiresAt: AT }).run();
  store.repos.evidence.insert({ id: "bundle-TEST-four", jobId: JOB, stepId: "step-TEST", kernelId: "kernel-nyc", assuranceTier: 2,
    bundleHash: `sha256:${"c".repeat(64)}`, kernelSignature: { signer: OPERATOR, algorithm: "ed25519", value: "TEST_sig" }, createdAt: AT });
  const sources = [{ simulated: false }, { simulated: true }, {}];
  sources.forEach((extra, i) => store.repos.evidence.insertEvent({
    id: `e-TEST-${i}`, bundleId: "bundle-TEST-four", type: "sensor_reading", timestamp: `2026-10-01T10:00:0${i}.000Z`, hash: `hash-TEST-${i}`,
    source: { deviceId: "dev-TEST", deviceType: "sensor", kernelId: "kernel-nyc", ...extra }, payload: { reading: `TEST_${i}` },
  }));
  app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const p = req.headers["x-test-principal"];
    if (typeof p === "string") (req as any).operatorId = p;
    req.provenWallet = provenWalletFor(req.headers["x-test-proven-wallet"], typeof p === "string" ? p : null);
    req.provenWalletCarrier = "key";
  });
  await app.register(jobRoutes);
  await app.ready();
});
afterAll(async () => { await app?.close(); closeStore(); process.env = savedEnv; });

const CALLERS = {
  buyer: { "x-test-principal": BUYER },
  operator: { "x-test-principal": OPERATOR },
  admin: { "x-admin-key": ADMIN },
  stranger: { "x-test-principal": STRANGER },
} as const;
const RULE = {
  parameters: { buyer: true, operator: false, admin: true, stranger: false },
  results: { buyer: true, operator: true, admin: true, stranger: false },
} as const;

describe("who reads a job's parameters and results", () => {
  it("one job, four callers: each reads what the rule gives, readings keep their source, and the rest is a job that does not exist", async () => {
    for (const route of ["parameters", "results"] as const) {
      for (const [who, headers] of Object.entries(CALLERS) as Array<[keyof typeof CALLERS, Record<string, string>]>) {
        const res = await app.inject({ method: "GET", url: `/api/jobs/${JOB}/${route}`, headers });
        if (!RULE[route][who]) {
          const missing = await app.inject({ method: "GET", url: `/api/jobs/${MISSING}/${route}`, headers });
          expect(res.statusCode, `${route} ${who}`).toBe(404);
          expect(res.body, `${route} ${who}`).toBe(missing.body.split(MISSING).join(JOB));
          continue;
        }
        expect(res.statusCode, `${route} ${who}`).toBe(200);
        if (route === "parameters") expect(res.json().parameters).toEqual({ probe: "TEST_param" });
        else expect(res.json().bundles[0].readings.map((r: { provenance: string }) => r.provenance), who).toEqual(["device", "simulated", "unknown"]);
      }
    }
  });
});
