/**
 * The operator policy routes that read a kernel's policy and write it back (PATCH /api/operator/policy/:kernelId,
 * POST /api/operator/emergency-stop and /emergency-resume) do both inside one transaction that holds the write
 * lock from the start. So a write by another connection to the same database (another process, the kernel's own
 * tools) lands before the read or after the write, and is never overwritten with what the route read before it.
 *
 * The store runs on a database file; a second connection writes at the moment the route has read the policy.
 * With the lock held, that connection is told the database is busy and writes once the route is done.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, eq } from "@pcc/store";
import { apiGate } from "../middleware/api-gate.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRoutes } from "../routes/operator.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { initStore, closeStore, getStore } from "../db.js";

const PREV_DB = process.env.PCC_DB_PATH;
const PREV_ADMIN = process.env.PCC_ADMIN_KEY;
const ADMIN = "TEST_operator_policy_lock_admin";
const KERNEL = "TEST_kernel_policy_lock";
const dir = mkdtempSync(join(tmpdir(), "pcc-operator-policy-lock-"));
const file = join(dir, "TEST_store.sqlite");

type Statement = { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown };
type Connection = { prepare: (sql: string) => Statement; exec: (sql: string) => void; close: () => void };

let app: FastifyInstance;
let headers: Record<string, string> = {};
let other: Connection;
let client: Connection;

const setSql = (path: string, json: string) =>
  `UPDATE operator_policies SET policy = json_set(policy, '${path}', json('${json}')) WHERE kernel_id = '${KERNEL}'`;
const storedPolicy = () =>
  getStore().db.select().from(schema.operatorPolicies).where(eq(schema.operatorPolicies.kernelId, KERNEL)).get()?.policy as
    | Record<string, unknown>
    | undefined;

/** Runs `land` right after the store's connection has read the kernel's policy row, once. */
function afterPolicyRead(land: () => void): () => void {
  const prepare = client.prepare.bind(client);
  let pending = true;
  client.prepare = (sql: string) => {
    const stmt = prepare(sql);
    if (!pending || !/^select/i.test(sql.trim()) || !sql.includes(`"operator_policies"`)) return stmt;
    for (const name of ["get", "all"] as const) {
      const original = stmt[name].bind(stmt);
      stmt[name] = (...args: unknown[]) => {
        const out = original(...args);
        if (pending) { pending = false; land(); }
        return out;
      };
    }
    return stmt;
  };
  return () => { client.prepare = prepare; };
}

/** Sends the request while another connection writes `sql` right after the route's read; returns how it landed. */
async function withWriteAfterRead(sql: string, request: () => Promise<{ statusCode: number }>) {
  let landedInside = false;
  let waited = false;
  const restore = afterPolicyRead(() => {
    try { other.exec(sql); landedInside = true; } catch (err) {
      expect((err as { code?: string }).code).toBe("SQLITE_BUSY");
      waited = true;
    }
  });
  try {
    expect((await request()).statusCode).toBe(200);
  } finally {
    restore();
  }
  // The other write waited for the lock; it is written now, after the route's write.
  if (waited) other.exec(sql);
  return { landedInside, waited };
}

async function storeBasePolicy(): Promise<void> {
  // A stop left by an earlier case ends only through the resume route; a policy write would be refused.
  if (storedPolicy()?.emergencyStop === true) {
    const resumed = await app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers, payload: { kernelId: KERNEL } });
    expect(resumed.statusCode).toBe(200);
  }
  const res = await app.inject({
    method: "PUT", url: `/api/operator/policy/${KERNEL}`, headers,
    payload: { version: 1, emergencyStop: false, requireApproval: false, maxConcurrentJobs: 1 },
  });
  expect(res.statusCode).toBe(200);
}

beforeAll(async () => {
  process.env.PCC_DB_PATH = file;
  process.env.PCC_ADMIN_KEY = ADMIN;
  closeStore();
  initStore({ seed: false });
  client = (getStore().db as unknown as { $client: Connection }).$client;
  const Ctor = (client as unknown as { constructor: new (path: string, opts: { timeout: number }) => Connection }).constructor;
  other = new Ctor(file, { timeout: 0 });
  app = Fastify({ logger: false });
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(operatorRoutes);
  await app.ready();
  const key = provisionApiKey({ operatorId: "TEST_policy_lock_admin", name: "TEST_policy_lock_admin", scopes: ["*"] }).rawKey;
  headers = { authorization: `Bearer ${key}`, "x-admin-key": ADMIN };
  const reg = await app.inject({
    method: "POST", url: "/api/kernels", headers,
    payload: { id: KERNEL, name: "TEST kernel", location: { lat: 1, lng: 1 }, physicalAddress: "TEST_address" },
  });
  expect(reg.statusCode).toBe(201);
}, 60_000);

afterAll(async () => {
  other?.close();
  await app?.close();
  closeStore();
  rmSync(dir, { recursive: true, force: true });
  if (PREV_DB === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = PREV_DB;
  if (PREV_ADMIN === undefined) delete process.env.PCC_ADMIN_KEY;
  else process.env.PCC_ADMIN_KEY = PREV_ADMIN;
});

describe("a policy read and written back while another connection writes", () => {
  it("PATCH keeps an emergency stop written between its read and its write", async () => {
    await storeBasePolicy();
    const landed = await withWriteAfterRead(setSql("$.emergencyStop", "true"), () =>
      app.inject({ method: "PATCH", url: `/api/operator/policy/${KERNEL}`, headers, payload: { maxConcurrentJobs: 3 } }));
    expect(landed).toEqual({ landedInside: false, waited: true });
    expect(storedPolicy()).toMatchObject({ emergencyStop: true, maxConcurrentJobs: 3 });
  });

  it("an emergency stop keeps a change written between its read and its write", async () => {
    await storeBasePolicy();
    const landed = await withWriteAfterRead(setSql("$.maxConcurrentJobs", "5"), () =>
      app.inject({ method: "POST", url: "/api/operator/emergency-stop", headers, payload: { kernelId: KERNEL, reason: "TEST_reason" } }));
    expect(landed).toEqual({ landedInside: false, waited: true });
    expect(storedPolicy()).toMatchObject({ emergencyStop: true, maxConcurrentJobs: 5 });
  });

  it("a resume keeps a change written between its read and its write", async () => {
    await storeBasePolicy();
    other.exec(setSql("$.emergencyStop", "true"));
    const landed = await withWriteAfterRead(setSql("$.maxConcurrentJobs", "6"), () =>
      app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers, payload: { kernelId: KERNEL } }));
    expect(landed).toEqual({ landedInside: false, waited: true });
    expect(storedPolicy()).toMatchObject({ emergencyStop: false, maxConcurrentJobs: 6 });
  });
});
