/**
 * The agents' interface (/a2a/tasks/send), walked with a stranger's wallet and with nobody
 * signed in: a job's evidence follows the job read gate, a task is read and cancelled only by
 * the caller who started it, and registering a kernel makes the caller its operator.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { a2aTasksRoutes, __resetA2ATasksForTest, a2aCallerOf } from "../routes/a2a-tasks.js";
import type { FastifyRequest } from "fastify";
import { initStore, closeStore, getStore, getRepos } from "../db.js";
import { schema, eq } from "@pcc/store";

const TEST_OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"; // local chain 31337, account 0
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const KERNEL = "kernel-TEST-a2a-owner";
const JOB = "job-TEST-a2a-owner";

function siweSession(wallet: string) {
  const token = randomUUID();
  const now = new Date();
  getRepos().sessions.insert({
    id: randomUUID(), walletAddress: wallet, token, createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), lastActiveAt: now.toISOString(),
  });
  return { authorization: `Bearer ${token}` };
}

let app: FastifyInstance;
let asOwner: Record<string, string>;
let asStranger: Record<string, string>;
let savedAuthDisabled: string | undefined;

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  savedAuthDisabled = process.env.PCC_A2A_AUTH_DISABLED;
  delete process.env.PCC_A2A_AUTH_DISABLED;
  initStore({ seed: true });
  const { db } = getStore();
  const now = new Date().toISOString();
  db.insert(schema.shopKernels).values({
    id: KERNEL, name: "TEST kernel", operatorAddress: TEST_OWNER, location: { lat: 0, lng: 0 }, physicalAddress: "TEST",
    maxAssuranceTier: 2, publicKey: "TEST-key", reputation: 0, totalJobsCompleted: 0, status: "online",
    registeredAt: now, lastHeartbeat: now, version: "1.0.0",
  } as any).run();
  db.insert(schema.capabilities).values({
    id: "cap-TEST-a2a-owner", kernelId: KERNEL, type: "fdm", name: "TEST FDM", description: "TEST", materials: ["PLA"],
    assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "10", minimum: "5" }, location: { lat: 0, lng: 0 },
    queueDepth: 0, availability: { timezone: "UTC", windows: {} },
  } as any).run();
  db.insert(schema.jobs).values({
    id: JOB, stepId: "step-TEST", cwmId: "cwm-TEST", capabilityId: "cap-TEST-a2a-owner", kernelId: KERNEL,
    status: "completed", assignedDevices: [],
  } as any).run();
  db.insert(schema.evidenceBundles).values({
    id: "bundle-TEST-a2a-owner", jobId: JOB, stepId: "step-TEST", kernelId: KERNEL, assuranceTier: 0,
    bundleHash: "TEST-hash", kernelSignature: { signer: "TEST", algorithm: "TEST", value: "TEST" }, createdAt: now,
  } as any).run();
  asOwner = siweSession(TEST_OWNER);
  asStranger = siweSession(TEST_STRANGER);
  app = Fastify({ logger: false });
  await app.register(a2aTasksRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeStore();
  if (savedAuthDisabled === undefined) delete process.env.PCC_A2A_AUTH_DISABLED;
  else process.env.PCC_A2A_AUTH_DISABLED = savedAuthDisabled;
});

beforeEach(() => __resetA2ATasksForTest());

const rpc = (method: string, params: Record<string, unknown>, headers: Record<string, string>) =>
  app.inject({
    method: "POST",
    url: "/a2a/tasks/send",
    headers: { "content-type": "application/json", ...headers },
    payload: { jsonrpc: "2.0", id: "TEST", method, params },
  });

const verify = (jobId: string, headers: Record<string, string>) =>
  rpc("tasks/send", { skill: "verify_evidence", params: { jobId } }, headers);

describe("A2A evidence follows the job read gate", () => {
  it("shows the kernel's operator the job's bundles", async () => {
    const res = (await verify(JOB, asOwner)).json();
    expect(res.result.artifacts[0].data.bundleCount).toBe(1);
  });

  it("answers a stranger's wallet as for a job that does not exist", async () => {
    const real = (await verify(JOB, asStranger)).json().result.artifacts[0].data;
    const missing = (await verify("job-TEST-missing", asStranger)).json().result.artifacts[0].data;
    expect(real).toEqual({ jobId: JOB, jobStatus: "unknown", bundleCount: 0, bundles: [] });
    expect({ ...missing, jobId: JOB }).toEqual(real);
  });

  it("refuses nobody signed in", async () => {
    const res = (await verify(JOB, {})).json();
    expect(res.result).toBeUndefined();
    expect(res.error.code).toBe(-32600);
  });
});

describe("an A2A task is its starter's", () => {
  for (const [who, headers, code] of [["a stranger's wallet", () => asStranger, -32001], ["nobody signed in", () => ({}), -32600]] as const) {
    it(`answers ${who} on tasks/get and tasks/cancel as for a missing task, and changes nothing`, async () => {
      const sent = (await rpc("tasks/send", { skill: "pcc-quote", params: { userAgentId: TEST_OWNER, kernelId: KERNEL, capabilityType: "fdm", selections: { quantity: 1 } } }, asOwner)).json();
      const taskId = sent.result.id as string;
      const stateBefore = sent.result.state;
      for (const method of ["tasks/get", "tasks/cancel"]) {
        const res = (await rpc(method, { id: taskId }, headers())).json();
        const missing = (await rpc(method, { id: "a2a-task-TEST-missing" }, headers())).json();
        expect(res.result, method).toBeUndefined();
        expect(res.error.code).toBe(code);
        expect(res.error.message.replace(taskId, "ID")).toBe(missing.error.message.replace("a2a-task-TEST-missing", "ID"));
      }
      const own = (await rpc("tasks/get", { id: taskId }, asOwner)).json();
      expect(own.result.state).toBe(stateBefore);
      expect(own.result.state).not.toBe("CANCELED");
      const session = getStore().db.select().from(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, own.result.pccSessionId)).get();
      expect(session?.status).not.toBe("cancelled");
    });
  }

  it("lets the starter read and cancel the task", async () => {
    const sent = (await rpc("tasks/send", { skill: "pcc-quote", params: { userAgentId: TEST_OWNER, kernelId: KERNEL, capabilityType: "fdm", selections: { quantity: 1 } } }, asOwner)).json();
    expect((await rpc("tasks/get", { id: sent.result.id }, asOwner)).json().result.id).toBe(sent.result.id);
    expect((await rpc("tasks/cancel", { id: sent.result.id }, asOwner)).json().result.state).toBe("CANCELED");
  });
});

describe("registering a kernel through A2A", () => {
  it("makes the caller its operator, whatever operatorAddress the params name", async () => {
    const res = (await rpc("tasks/send", { skill: "pcc-author-integration", params: { name: "TEST stranger kernel", type: "fdm", operatorAddress: TEST_OWNER } }, asStranger)).json();
    const kernelId = res.result.artifacts[0].data.kernelId as string;
    const row = getStore().db.select().from(schema.shopKernels).where(eq(schema.shopKernels.id, kernelId)).get();
    expect(row?.operatorAddress.toLowerCase()).toBe(TEST_STRANGER);
  });

  it("refuses nobody signed in", async () => {
    const res = (await rpc("tasks/send", { skill: "pcc-author-integration", params: { name: "TEST anon kernel", type: "fdm", operatorAddress: TEST_OWNER } }, {})).json();
    expect(res.error.code).toBe(-32600);
  });
});

describe("the caller's session carrier on the agents' interface", () => {
  const fakeReq = (headers: Record<string, string>) => ({ headers, cookies: {} }) as unknown as FastifyRequest;
  it("names a session that came in the Authorization header a bearer session", () => {
    const caller = a2aCallerOf(fakeReq({ authorization: "Bearer TEST_token" }), null, { address: TEST_OWNER, token: "TEST_token" });
    expect((caller.view as unknown as { provenWalletCarrier: string }).provenWalletCarrier).toBe("bearer-session");
  });
  it("names a session that came only in the sign-in cookie a cookie session", () => {
    const caller = a2aCallerOf(fakeReq({}), null, { address: TEST_OWNER, token: "TEST_token" });
    expect((caller.view as unknown as { provenWalletCarrier: string }).provenWalletCarrier).toBe("cookie");
  });
});
