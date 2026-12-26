/**
 * The owner's own machines (a printer, a plate reader, a robot) run on keys made long ago:
 * some name an e-mail address, some only name a wallet that was never proven. For both, each
 * step of a machine's day works as it does today: the heartbeat, the announcement of its
 * capabilities, the poll for queued jobs, the claim of a job, its progress and its result.
 * Mounted as production mounts it: the API gate, then the routes.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { schema, eq } from "@pcc/store";
import { apiGate } from "../middleware/api-gate.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRelayRoutes } from "../routes/operator-relay.js";
import { jobRoutes } from "../routes/jobs.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { initStore, closeStore, getStore, getRepos } from "../db.js";

const PREV_DB = process.env.PCC_DB_PATH;
const KINDS = {
  email: { identity: "TEST_owner@example.com", kernel: "TEST_kernel_email_key", job: "TEST_job_email_key" },
  wallet: { identity: "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65", kernel: "TEST_kernel_named_wallet", job: "TEST_job_named_wallet" },
} as const;
type Kind = keyof typeof KINDS;
const keys: Record<Kind, string> = { email: "", wallet: "" };

let app: FastifyInstance;
const headers = (kind: Kind) => ({ authorization: `Bearer ${keys[kind]}` });
const kernelRow = (id: string) => getStore().db.select().from(schema.shopKernels).where(eq(schema.shopKernels.id, id)).get();

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  closeStore();
  initStore({ seed: true });
  const repos = getRepos();
  const kernel = repos.kernels.findAll()[0]!;
  const capability = repos.capabilities.findAll()[0]!;
  const job = repos.jobs.findAll()[0]!;
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const k = KINDS[kind];
    // A key as it was made long ago: it names its identity, and nothing proves a wallet for it.
    keys[kind] = provisionApiKey({ operatorId: k.identity, name: `TEST_${kind}_machine`, scopes: ["*"] }).rawKey;
    repos.kernels.insert({ ...kernel, id: k.kernel, operatorAddress: k.identity, lastHeartbeat: "2020-01-01T00:00:00.000Z" });
    repos.capabilities.insert({ ...capability, id: `TEST_cap_${kind}`, kernelId: k.kernel });
    repos.jobs.insert({
      ...job, id: k.job, kernelId: k.kernel, capabilityId: `TEST_cap_${kind}`, cwmId: `TEST_cwm_${kind}`,
      status: "queued", progress: 0, completedAt: null, evidenceBundleId: null,
    });
  }
  app = Fastify({ logger: false });
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(operatorRelayRoutes);
  await app.register(jobRoutes);
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app.close();
  closeStore();
  if (PREV_DB === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = PREV_DB;
});

/** Each step of a machine's day, in order, with what it leaves behind. */
const STEPS: Array<{ step: string; run: (kind: Kind) => Promise<{ statusCode: number; json: () => any }>; leaves: (kind: Kind, body: any) => void }> = [
  {
    step: "heartbeat (POST /api/operator/heartbeat)",
    run: (kind) => app.inject({ method: "POST", url: "/api/operator/heartbeat", headers: headers(kind), payload: { kernelId: KINDS[kind].kernel, status: "online" } }),
    leaves: (kind) => expect(kernelRow(KINDS[kind].kernel)?.lastHeartbeat).not.toBe("2020-01-01T00:00:00.000Z"),
  },
  {
    step: "heartbeat (POST /api/kernels/:kernelId/heartbeat)",
    run: (kind) => app.inject({ method: "POST", url: `/api/kernels/${KINDS[kind].kernel}/heartbeat`, headers: headers(kind), payload: { status: "online" } }),
    leaves: (kind) => expect(kernelRow(KINDS[kind].kernel)?.status).toBe("online"),
  },
  {
    step: "announcement (POST /api/kernels/:kernelId/capabilities)",
    run: (kind) => app.inject({ method: "POST", url: `/api/kernels/${KINDS[kind].kernel}/capabilities`, headers: headers(kind), payload: { capabilities: [{ type: `TEST_announced_${kind}`, name: "TEST announced" }] } }),
    leaves: (kind, body) => expect(body).toMatchObject({ acknowledged: true, kernelId: KINDS[kind].kernel, capabilitiesReceived: 1 }),
  },
  {
    step: "poll (GET /api/operator/jobs)",
    run: (kind) => app.inject({ method: "GET", url: `/api/operator/jobs?kernelId=${KINDS[kind].kernel}&status=queued`, headers: headers(kind) }),
    leaves: (kind, body) => {
      expect(body.emergencyStop).toBe("clear");
      expect(body.jobs.map((j: { id: string }) => j.id)).toEqual([KINDS[kind].job]);
    },
  },
  {
    step: "claim (PATCH /api/jobs/:jobId/status running)",
    run: (kind) => app.inject({ method: "PATCH", url: `/api/jobs/${KINDS[kind].job}/status`, headers: headers(kind), payload: { status: "running" } }),
    leaves: (kind) => expect(getRepos().jobs.findById(KINDS[kind].job)?.status).toBe("in_progress"),
  },
  {
    step: "progress (PATCH /api/jobs/:jobId/status running, 50)",
    run: (kind) => app.inject({ method: "PATCH", url: `/api/jobs/${KINDS[kind].job}/status`, headers: headers(kind), payload: { status: "running", progress: 50 } }),
    leaves: (kind) => {
      const row = getRepos().jobs.findById(KINDS[kind].job);
      expect(row?.status).toBe("in_progress");
      expect(row?.progress).toBe(50);
    },
  },
  {
    step: "result (POST /api/operator/job-status completed)",
    run: (kind) => app.inject({ method: "POST", url: "/api/operator/job-status", headers: headers(kind), payload: { jobId: KINDS[kind].job, kernelId: KINDS[kind].kernel, status: "completed" } }),
    leaves: (kind) => expect(getRepos().jobs.findById(KINDS[kind].job)?.status).toBe("completed"),
  },
];

describe.each(Object.keys(KINDS) as Kind[])("a machine whose old key names %s", (kind) => {
  it.each(STEPS.map((s) => [s.step, s] as const))("%s works as today", async (_step, s) => {
    const res = await s.run(kind);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    s.leaves(kind, res.json());
  });
});
