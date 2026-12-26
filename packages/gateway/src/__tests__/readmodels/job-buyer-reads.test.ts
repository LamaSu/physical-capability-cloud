/**
 * A job's parameters and results, walked with the buyer, another buyer, the kernel's operator, a
 * stranger's wallet and nobody signed in: the buyer (and the admin) reads the parameters, the job's
 * parties read the results, and everyone else gets the answer for a job that does not exist.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { schema } from "@pcc/store";
import { initStore, closeStore, getStore } from "../../db.js";
import { jobRoutes } from "../../routes/jobs.js";
import { provenWalletFor, SEED_OPERATORS } from "../helpers/job-read-party.js";

const MIXED_WA = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // local chain 31337, account 1 (checksummed)
const WA = MIXED_WA.toLowerCase();
const WB = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65"; // local chain 31337, account 4
const WC = "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc"; // local chain 31337, account 5
const WO1 = SEED_OPERATORS["kernel-nyc"];
const WO2 = SEED_OPERATORS["kernel-sf"];
const ADMIN = `TEST_${randomUUID()}`;
const PARAM = `TEST_${randomUUID()}`, READING = `TEST_${randomUUID()}`, READING_B = `TEST_${randomUUID()}`;
const PARAM_D = `TEST_${randomUUID()}`, PARAM_G = `TEST_${randomUUID()}`, SIGNATURE = `TEST_${randomUUID()}`;
const SENTINELS = [PARAM, READING, READING_B, PARAM_D, PARAM_G, SIGNATURE];
const SA = "2026-10-01T10:00:00.000Z", CA = "2026-10-01T09:00:00.000Z";
const A = "job-TEST-a", B = "job-TEST-b", C = "job-TEST-c", D = "job-TEST-d";
const E = "job-TEST-e", F = "job-TEST-f", G = "job-TEST-g", MISSING = "job-TEST-missing";
const principal = (wallet: string) => ({ "x-test-principal": wallet });
const admin = { "x-admin-key": ADMIN };
let app: FastifyInstance;
const savedEnv = { ...process.env };

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_ADMIN_KEY = ADMIN;
  delete process.env.TENANT_ENFORCE;
  const store = initStore({ seed: true });
  for (const [id, parameters] of [[A, { probe: PARAM }], [B, null], [C, null], [D, { probe: PARAM_D }],
    [E, null], [F, null], [G, { probe: PARAM_G }]] as const) {
    store.repos.jobs.insert({ id, stepId: `step-${id}`, cwmId: `cwm-${id}`, capabilityId: "cap-nyc-fdm",
      kernelId: "kernel-nyc", status: "executing", assignedDevices: [], startedAt: SA,
      parameters, tenantId: id === A ? "tenant-TEST-t1" : null });
  }
  for (const [jobId, wallets] of [[A, [MIXED_WA]], [B, [WB]], [C, [WA, WC]], [E, [WA]],
    [F, ["TEST_buyer@example.invalid"]], [G, [WO1]]] as const) {
    for (const userAgentId of wallets) store.db.insert(schema.negotiationSessions).values({
      id: randomUUID(), jobId, userAgentId, status: "committed", kernelId: "kernel-nyc", capabilityType: "fdm",
      operatorConstraints: {}, createdAt: CA, committedAt: jobId === A ? CA : null, expiresAt: SA,
    }).run();
  }
  for (const jobId of [A, B]) {
    const bundleId = `bundle-${jobId}`;
    store.repos.evidence.insert({ id: bundleId, jobId, stepId: `step-${jobId}`, kernelId: "kernel-nyc",
      assuranceTier: 2, bundleHash: `sha256:${(jobId === A ? "a" : "b").repeat(64)}`,
      kernelSignature: { signer: WO1, algorithm: "ed25519", value: SIGNATURE },
      sessionKeyAuthorization: { TEST_signature: SIGNATURE } as never, tenantId: "tenant-TEST-t1", createdAt: CA });
    for (const n of jobId === A ? [4, 3, 2, 1] : [1]) store.repos.evidence.insertEvent({
      id: `${jobId}-e${n}`, bundleId, type: "sensor_reading",
      timestamp: `2026-10-01T10:00:0${n === 3 ? 2 : n}.000Z`, hash: `hash-${jobId}-${n}`,
      source: { deviceId: "dev-TEST", deviceType: "sensor", kernelId: "kernel-nyc",
        ...(n === 2 ? { simulated: true } : n >= 3 ? { simulated: false } : {}) },
      payload: jobId === B ? { reading: READING_B } : n === 1 ? { reading: READING } : n === 3 ? { mock: true } : {},
    });
  }
  app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const p = req.headers["x-test-principal"];
    if (typeof p === "string") (req as any).operatorId = p;
    req.provenWallet = provenWalletFor(req.headers["x-test-proven-wallet"], typeof p === "string" ? p : null);
    req.provenWalletCarrier = "key";
    const tenant = req.headers["x-test-tenant"];
    if (typeof tenant === "string") req.tenantId = tenant;
  });
  await app.register(jobRoutes);
  await app.ready();
});
afterEach(() => { vi.restoreAllMocks(); delete process.env.TENANT_ENFORCE; });
afterAll(async () => { await app?.close(); closeStore(); process.env = savedEnv; });

for (const route of ["parameters", "results"] as const) describe(`GET /api/jobs/:jobId/${route}`, () => {
  const get = (id: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url: `/api/jobs/${id}/${route}`, headers });
  const noSentinel = (body: string) => { for (const needle of SENTINELS) expect(body).not.toContain(needle); };
  const refused = async (id: string, headers: Record<string, string>) => {
    const response = await get(id, headers), missing = await get(MISSING, headers);
    expect(response.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(response.body).toBe(missing.body.split(MISSING).join(id));
    noSentinel(response.body);
  };
  it("anonymous precheck precedes every job lookup", async () => {
    const spy = vi.spyOn(getStore().repos.jobs, "findById");
    const a = await get(A), missing = await get(MISSING);
    expect(a.statusCode).toBe(401); expect(missing.statusCode).toBe(401);
    expect(a.json().error).toBe("unauthenticated"); expect(a.body).toBe(missing.body);
    expect(spy).not.toHaveBeenCalled(); noSentinel(a.body);
  });
  it("an unproven credential is refused before any job lookup", async () => {
    const spy = vi.spyOn(getStore().repos.jobs, "findById");
    const headers = { ...principal(WA), "x-test-proven-wallet": "none" };
    const a = await get(A, headers), missing = await get(MISSING, headers);
    expect(a.statusCode).toBe(403); expect(missing.statusCode).toBe(403);
    expect(a.json().error).toBe("identity_unverified"); expect(a.body).toBe(missing.body);
    expect(spy).not.toHaveBeenCalled(); noSentinel(a.body);
  });
  it("the buyer reads only the job's stored values", async () => {
    const before = Date.now(), res = await get(A, principal(WA)), after = Date.now();
    expect(res.statusCode).toBe(200); expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json(); expect(body.jobId).toBe(A); expect(body.readAs).toBe("buyer");
    expect(Date.parse(body.asOf)).toBeGreaterThanOrEqual(before); expect(Date.parse(body.asOf)).toBeLessThanOrEqual(after);
    if (route === "parameters") {
      expect(body.parameters).toEqual({ probe: PARAM }); expect(body.source).toBe("jobs.parameters"); expect(body.recordedAt).toBe(CA);
    } else {
      expect(body.bundles).toHaveLength(1);
      const bundle = body.bundles[0];
      expect(Object.keys(bundle).sort()).toEqual(["assuranceTier", "bundleHash", "bundleId", "createdAt", "readings"]);
      expect(bundle.bundleId).toBe(`bundle-${A}`); expect(bundle.bundleHash).toBe(`sha256:${"a".repeat(64)}`);
      expect(bundle.assuranceTier).toBe(2); expect(bundle.createdAt).toBe(CA);
      expect(bundle.readings.map((r: { eventId: string }) => r.eventId)).toEqual([1, 2, 3, 4].map(n => `${A}-e${n}`));
      expect(bundle.readings[0]).toEqual({ eventId: `${A}-e1`, type: "sensor_reading", timestamp: "2026-10-01T10:00:01.000Z",
        hash: `hash-${A}-1`, provenance: "unknown", payload: { reading: READING } });
      expect(res.body).not.toContain(READING_B); expect(res.body).not.toContain(SIGNATURE);
    }
  });
  it("the buyer of A cannot read B", async () => { await refused(B, principal(WA)); });
  it("the buyer of B cannot read A", async () => { await refused(A, principal(WB)); });
  it("another kernel's operator cannot read A", async () => { await refused(A, principal(WO2)); });
  it("the kernel operator reads results and cannot read buyer parameters", async () => {
    if (route === "parameters") await refused(A, principal(WO1));
    else { const res = await get(A, principal(WO1)); expect(res.statusCode).toBe(200); expect(res.json().readAs).toBe("kernel_operator"); }
  });
  it("the operator who is also buyer has the route's proper readAs", async () => {
    const res = await get(G, principal(WO1)); expect(res.statusCode).toBe(200);
    expect(res.json().readAs).toBe(route === "parameters" ? "buyer" : "kernel_operator");
    if (route === "parameters") expect(res.json().parameters).toEqual({ probe: PARAM_G });
  });
  it("tenant enforcement applies to the buyer", async () => {
    process.env.TENANT_ENFORCE = "true";
    await refused(A, { ...principal(WA), "x-test-tenant": "tenant-TEST-t2" });
    expect((await get(A, { ...principal(WA), "x-test-tenant": "tenant-TEST-t1" })).statusCode).toBe(200);
  });
  it("admins read the recorded commit time and sessionless empty results", async () => {
    const a = await get(A, admin), d = await get(D, admin);
    for (const res of [a, d]) { expect(res.statusCode).toBe(200); expect(res.json().readAs).toBe("admin"); }
    if (route === "parameters") {
      expect(a.json().recordedAt).toBe(CA); expect(a.json().recordedAt).not.toBe(SA);
      expect(d.json().parameters).toEqual({ probe: PARAM_D }); expect(d.json().recordedAt).toBeNull();
      const c = await get(C, admin), e = await get(E, admin);
      expect(c.json().recordedAt).toBeNull(); expect(e.json().recordedAt).toBeNull(); expect(e.json().parameters).toBeNull();
    } else expect(d.json().bundles).toEqual([]);
  });
  it("tenant enforcement applies to admins", async () => {
    process.env.TENANT_ENFORCE = "true";
    await refused(A, { ...admin, "x-test-tenant": "tenant-TEST-t2" });
  });
  it("two sessions record no single buyer", async () => { for (const wallet of [WA, WC]) await refused(C, principal(wallet)); });
  it("a checksum buyer matches and an email buyer never matches a wallet", async () => {
    expect((await get(A, principal(WA))).statusCode).toBe(200);
    for (const wallet of [WA, WB]) await refused(F, principal(wallet));
    expect((await get(F, admin)).statusCode).toBe(200);
  });
  it("any required store failure returns unavailable without partial values", async () => {
    const store = getStore();
    const check = async () => {
      const res = await get(A, principal(WA)); expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: "read_model_unavailable", message: "The job record could not be read. Try again shortly." });
      noSentinel(res.body);
    };
    vi.spyOn(store.repos.jobs, "findById").mockImplementation(() => { throw new Error(READING); });
    await check(); vi.restoreAllMocks();
    vi.spyOn(store.repos.kernels, "findAll").mockImplementation(() => { throw new Error(READING); });
    await check(); vi.restoreAllMocks();
    if (route === "results") {
      vi.spyOn(store.repos.evidence, "findEventsByBundle").mockImplementation(() => { throw new Error(READING); });
      await check(); vi.restoreAllMocks();
      vi.spyOn(store.repos.evidence, "findByJob").mockImplementation(() => { throw new Error(READING); });
      await check();
    } else {
      const select = store.db.select.bind(store.db);
      vi.spyOn(store.db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
        if (fields && "committedAt" in fields) throw new Error(READING);
        return select(fields as never);
      }) as unknown as typeof store.db.select);
      await check();
    }
  });
  it("refusals cost the same reads for existing and missing jobs", async () => {
    const repos = getStore().repos;
    const jobs = vi.spyOn(repos.jobs, "findById"), kernels = vi.spyOn(repos.kernels, "findAll"), evidence = vi.spyOn(repos.evidence, "findByJob");
    for (const [wallet, id] of [[WA, B], [WB, A], [WO2, A]]) {
      const counts: number[][] = [];
      for (const jobId of [id, MISSING]) {
        jobs.mockClear(); kernels.mockClear(); evidence.mockClear();
        expect((await get(jobId, principal(wallet))).statusCode).toBe(404);
        counts.push([jobs.mock.calls.length, kernels.mock.calls.length, evidence.mock.calls.length]);
      }
      expect(counts[0]).toEqual([1, 1, 0]); expect(counts[1]).toEqual(counts[0]);
    }
  });
  it("empty results and provenance preserve explicit fabrication claims", async () => {
    const e = await get(E, principal(WA)); expect(e.statusCode).toBe(200);
    if (route === "results") {
      expect(e.json().bundles).toEqual([]);
      const a = await get(A, principal(WA));
      expect(a.json().bundles[0].readings.map((r: { provenance: string }) => r.provenance)).toEqual(["unknown", "simulated", "simulated", "device"]);
    } else { expect(e.json().parameters).toBeNull(); expect(e.json().recordedAt).toBeNull(); }
  });
});
