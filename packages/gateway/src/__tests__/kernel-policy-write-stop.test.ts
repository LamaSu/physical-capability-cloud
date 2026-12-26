/**
 * The agent package's tool configuration is written into the kernel's operator policy. Its read and its write are
 * one transaction that holds the write lock from the start (writeKernelPolicy), so an emergency stop written by
 * another connection to the same database lands before the read or after the write, and is never overwritten.
 *
 * The store runs on a database file; a second connection to the same file writes the stop at the moment the route
 * has read the policy. With the lock held, that connection is told the database is busy and writes the stop once
 * the route is done; the stop and the tool configuration are both kept.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, eq } from "@pcc/store";
import { apiGate } from "../middleware/api-gate.js";
import { kernelRoutes } from "../routes/kernels.js";
import { kernelAgentPackageRoutes } from "../routes/kernel-agent-package.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { initStore, closeStore, getStore } from "../db.js";
import { writeKernelPolicy, KernelPolicyStopKept } from "../services/kernel-policy-write.js";

const PREV_DB = process.env.PCC_DB_PATH;
const PREV_ADMIN = process.env.PCC_ADMIN_KEY;
const ADMIN = "TEST_policy_write_admin";
const KERNEL = "kernel-policy-write";
const dir = mkdtempSync(join(tmpdir(), "pcc-policy-write-"));
const file = join(dir, "TEST_store.sqlite");

type Statement = { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown; raw: (on?: boolean) => Statement };
type Connection = { prepare: (sql: string) => Statement; exec: (sql: string) => void; close: () => void };

let app: FastifyInstance;
let adminKey = "";
let other: Connection;
let client: Connection;

const STOP_SQL = `UPDATE operator_policies SET policy = json_set(policy, '$.emergencyStop', json('true')) WHERE kernel_id = '${KERNEL}'`;
const storedPolicy = () =>
  getStore().db.select().from(schema.operatorPolicies).where(eq(schema.operatorPolicies.kernelId, KERNEL)).get()?.policy as
    | { emergencyStop?: unknown; toolConfig?: unknown }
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
  await app.register(kernelAgentPackageRoutes);
  await app.ready();
  adminKey = provisionApiKey({ operatorId: "TEST_policy_admin", name: "TEST_policy_admin", scopes: ["*"] }).rawKey;
  const reg = await app.inject({
    method: "POST",
    url: "/api/kernels",
    headers: { authorization: `Bearer ${adminKey}`, "x-admin-key": ADMIN },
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

describe("the tool configuration and an emergency stop written at the same moment", () => {
  it("keeps a stop that another connection writes between the route's read and its write", async () => {
    // A stored policy without a stop, written the way the route writes it.
    const first = await app.inject({
      method: "PUT",
      url: `/api/kernels/${KERNEL}/agent-package/configure`,
      headers: { authorization: `Bearer ${adminKey}`, "x-admin-key": ADMIN },
      payload: { enabledTools: ["TEST_tool_a"] },
    });
    expect(first.statusCode).toBe(200);
    expect(storedPolicy()?.emergencyStop).toBeFalsy();

    let landedInside = false;
    let waited = false;
    const restore = afterPolicyRead(() => {
      try { other.exec(STOP_SQL); landedInside = true; } catch (err) {
        expect((err as { code?: string }).code).toBe("SQLITE_BUSY");
        waited = true;
      }
    });
    try {
      const res = await app.inject({
        method: "PUT",
        url: `/api/kernels/${KERNEL}/agent-package/configure`,
        headers: { authorization: `Bearer ${adminKey}`, "x-admin-key": ADMIN },
        payload: { enabledTools: ["TEST_tool_b"] },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      restore();
    }
    // The stop waited for the lock; it is written now, after the route's write.
    if (waited) other.exec(STOP_SQL);
    expect({ landedInside, waited }).toEqual({ landedInside: false, waited: true });
    const policy = storedPolicy();
    expect(policy?.emergencyStop).toBe(true);
    expect(policy?.toolConfig).toEqual({ enabledTools: ["TEST_tool_b"] });
  });

  it("refuses a policy write that would clear a stop, and writes nothing", () => {
    expect(storedPolicy()?.emergencyStop).toBe(true);
    const { db } = getStore();
    expect(() =>
      writeKernelPolicy(KERNEL, () => {
        db.update(schema.operatorPolicies)
          .set({ policy: { toolConfig: { enabledTools: ["TEST_tool_c"] }, emergencyStop: false } })
          .where(eq(schema.operatorPolicies.kernelId, KERNEL))
          .run();
      }),
    ).toThrow(KernelPolicyStopKept);
    expect(storedPolicy()).toMatchObject({ emergencyStop: true, toolConfig: { enabledTools: ["TEST_tool_b"] } });
  });
});
