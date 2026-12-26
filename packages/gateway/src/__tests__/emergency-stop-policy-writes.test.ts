/**
 * PUT and PATCH /api/operator/policy/:kernelId never end an emergency stop. A program that read the policy before a
 * stop and writes it back afterwards would otherwise start the machine again without anybody meaning it. A write
 * that would leave a stopped kernel no longer stopped (emergencyStop false or missing) stores nothing and answers
 * 409 emergency_stop_kept, naming the resume route; that holds for the kernel's proven operator and for the admin.
 * A write that keeps the stop, sets it, or concerns a kernel that runs goes through, and a stop that another
 * connection writes between the route's read and its write is kept.
 *
 * Mounted behind the real gate on a database file, with a second connection to the same file. The operator's proven
 * wallet is set by a stand-in hook on the field the wallet proof sets.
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
const ADMIN = "TEST_estop_policy_admin";
const OPERATOR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // a public test account of the local chain 31337
const KERNEL = "TEST_kernel_estop_policy";
const dir = mkdtempSync(join(tmpdir(), "pcc-estop-policy-"));
const file = join(dir, "TEST_store.sqlite");

type Statement = { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown };
type Connection = { prepare: (sql: string) => Statement; exec: (sql: string) => void; close: () => void };

let app: FastifyInstance;
let other: Connection;
let client: Connection;
let operatorKey = "";

const asAdmin = () => ({ authorization: `Bearer ${operatorKey}`, "x-admin-key": ADMIN });
const asOperator = () => ({ authorization: `Bearer ${operatorKey}`, "x-test-proven-wallet": OPERATOR });
const callers = [["the operator's proven wallet", asOperator], ["the admin", asAdmin]] as const;

const storedRow = () =>
  getStore().db.select().from(schema.operatorPolicies).where(eq(schema.operatorPolicies.kernelId, KERNEL)).get();
const stopped = () => (storedRow()?.policy as { emergencyStop?: unknown } | undefined)?.emergencyStop;
const STOP_SQL = `UPDATE operator_policies SET policy = json_set(policy, '$.emergencyStop', json('true')) WHERE kernel_id = '${KERNEL}'`;

const put = (headers: Record<string, string>, payload: Record<string, unknown>) =>
  app.inject({ method: "PUT", url: `/api/operator/policy/${KERNEL}`, headers, payload });
const patch = (headers: Record<string, string>, payload: Record<string, unknown>) =>
  app.inject({ method: "PATCH", url: `/api/operator/policy/${KERNEL}`, headers, payload });
const post = (url: string) => app.inject({ method: "POST", url, headers: asAdmin(), payload: { kernelId: KERNEL } });

/** A stored policy with the stop set or clear, by the stop and resume routes. */
async function setStop(on: boolean) {
  expect((await post("/api/operator/emergency-stop")).statusCode).toBe(200);
  if (!on) expect((await post("/api/operator/emergency-resume")).statusCode).toBe(200);
  expect(stopped()).toBe(on);
}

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
  app.addHook("onRequest", async function STAND_IN_provenWallet(req) {
    const proven = req.headers["x-test-proven-wallet"];
    if (typeof proven === "string") {
      (req as unknown as { provenWallet: string }).provenWallet = proven;
      req.provenWalletCarrier = "key";
    }
  });
  await app.register(apiGate);
  await app.register(kernelRoutes);
  await app.register(operatorRoutes);
  await app.ready();
  operatorKey = provisionApiKey({ operatorId: OPERATOR, name: "TEST_estop_operator", scopes: ["*"] }).rawKey;
  const reg = await app.inject({
    method: "POST", url: "/api/kernels", headers: { authorization: `Bearer ${operatorKey}` },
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

describe.each(callers)("a stopped kernel's policy written by %s", (_who, as) => {
  const ending = [
    ["PUT emergencyStop false", () => put(as(), { version: 1, emergencyStop: false, maxConcurrentJobs: 4 })],
    ["PUT without emergencyStop", () => put(as(), { version: 1, maxConcurrentJobs: 4 })],
    ["PATCH emergencyStop false", () => patch(as(), { emergencyStop: false, maxConcurrentJobs: 4 })],
  ] as const;

  it.each(ending)("%s stores nothing and answers 409 emergency_stop_kept naming the resume route", async (_label, send) => {
    await setStop(true);
    const before = storedRow();
    const res = await send();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "emergency_stop_kept", resumeRoute: "POST /api/operator/emergency-resume" });
    expect(res.json().message).toContain("/api/operator/emergency-resume");
    expect(storedRow()).toStrictEqual(before);
    // The resume route still ends the stop afterwards.
    expect((await app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers: as(), payload: { kernelId: KERNEL } })).statusCode).toBe(200);
    expect(stopped()).toBe(false);
  });

  it("a write that keeps the stop goes through: PUT emergencyStop true, PATCH without emergencyStop", async () => {
    await setStop(true);
    expect((await put(as(), { version: 1, emergencyStop: true, maxConcurrentJobs: 5 })).statusCode).toBe(200);
    expect(storedRow()?.policy).toMatchObject({ emergencyStop: true, maxConcurrentJobs: 5 });
    expect((await patch(as(), { maxConcurrentJobs: 6 })).statusCode).toBe(200);
    expect(storedRow()?.policy).toMatchObject({ emergencyStop: true, maxConcurrentJobs: 6 });
  });

  it("a kernel that runs is written as before, and a write may set the stop", async () => {
    await setStop(false);
    expect((await put(as(), { version: 1, emergencyStop: false, maxConcurrentJobs: 7 })).statusCode).toBe(200);
    expect((await put(as(), { version: 1, maxConcurrentJobs: 8 })).statusCode).toBe(200);
    expect((await patch(as(), { emergencyStop: false, maxConcurrentJobs: 9 })).statusCode).toBe(200);
    expect(storedRow()?.policy).toMatchObject({ maxConcurrentJobs: 9 });
    expect(stopped()).toBe(false);
    expect((await patch(as(), { emergencyStop: true })).statusCode).toBe(200);
    expect(stopped()).toBe(true);
  });
});

describe("a stop that another connection writes while a policy write of a running kernel is under way", () => {
  it.each([
    ["PUT", () => put(asAdmin(), { version: 1, emergencyStop: false, maxConcurrentJobs: 11 })],
    ["PATCH", () => patch(asOperator(), { emergencyStop: false, maxConcurrentJobs: 11 })],
  ] as const)("%s: the stop lands after the write and is kept", async (_label, send) => {
    await setStop(false);
    let landedInside = false;
    let waited = false;
    const restore = afterPolicyRead(() => {
      try { other.exec(STOP_SQL); landedInside = true; } catch (err) {
        expect((err as { code?: string }).code).toBe("SQLITE_BUSY");
        waited = true;
      }
    });
    try {
      expect((await send()).statusCode).toBe(200);
    } finally {
      restore();
    }
    expect({ landedInside, waited }).toEqual({ landedInside: false, waited: true });
    other.exec(STOP_SQL);
    expect(storedRow()?.policy).toMatchObject({ emergencyStop: true, maxConcurrentJobs: 11 });
    // The next write that would end it is refused.
    const res = await patch(asAdmin(), { emergencyStop: false });
    expect(res.statusCode).toBe(409);
    expect(stopped()).toBe(true);
  });

  it("a stop written by another connection before the write is never ended by it", async () => {
    await setStop(false);
    other.exec(STOP_SQL);
    const res = await put(asAdmin(), { version: 1, emergencyStop: false });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("emergency_stop_kept");
    expect(stopped()).toBe(true);
  });
});
