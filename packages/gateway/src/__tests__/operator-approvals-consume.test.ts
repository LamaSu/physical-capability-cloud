/**
 * POST /api/operator/approvals/:id/consume: an approved approval moves to consumed once, for the
 * kernel's proven operator or the admin. An expired approval, a stopped kernel and an approval
 * that is not approved change nothing. A stranger's wallet gets the answer of a missing approval.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { schema, eq } from "@pcc/store";
import { ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { closeStore, getStore, initStore } from "../db.js";
import { operatorRoutes } from "../routes/operator.js";

const K = "TEST-k-consume";
let app: FastifyInstance;

beforeEach(async () => {
  app = await walkApp(operatorRoutes);
  seedKernel(K, OWNER);
});
afterEach(async () => { await closeWalkApp(app); });

async function approved(): Promise<string> {
  const res = await app.inject({
    method: "POST", url: "/api/operator/approvals", headers: ADMIN,
    payload: { kernelId: K, agentId: "TEST_agent", autoApprove: true, parameters: { task: "TEST_task" } },
  });
  expect(res.statusCode).toBe(200);
  return res.json().approval.id;
}
const statusOf = (id: string) =>
  getStore().db.select({ s: schema.pendingApprovals.status }).from(schema.pendingApprovals).where(eq(schema.pendingApprovals.id, id)).get()?.s;
const consume = (id: string, headers: Record<string, string>) =>
  app.inject({ method: "POST", url: `/api/operator/approvals/${id}/consume`, headers, payload: {} });
function setPolicy(policy: unknown) {
  const { db } = getStore();
  db.insert(schema.operatorPolicies).values({ kernelId: K, policy: policy as never, updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({ target: schema.operatorPolicies.kernelId, set: { policy: policy as never } }).run();
}

describe("POST /api/operator/approvals/:id/consume", () => {
  it("the kernel's proven operator consumes an approved approval once; the second try is 409 and the approved list drops it", async () => {
    const id = await approved();
    const first = await consume(id, PROVEN(OWNER));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ consumed: true, approvalId: id });
    expect(statusOf(id)).toBe("consumed");

    const second = await consume(id, PROVEN(OWNER));
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: "approval_not_consumable", status: "consumed" });

    const list = await app.inject({ method: "GET", url: `/api/operator/approvals?status=approved&kernelId=${K}`, headers: PROVEN(OWNER) });
    expect(list.json().approvals).toEqual([]);
  });

  it("the admin consumes too", async () => {
    const id = await approved();
    const res = await consume(id, ADMIN);
    expect(res.statusCode).toBe(200);
    expect(statusOf(id)).toBe("consumed");
  });

  it("a pending or rejected approval is not consumable and stays as it was", async () => {
    const pending = await app.inject({ method: "POST", url: "/api/operator/approvals", headers: ADMIN, payload: { kernelId: K, agentId: "TEST_agent" } });
    const pid = pending.json().approval.id;
    const res = await consume(pid, PROVEN(OWNER));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "approval_not_consumable", status: "pending" });
    expect(statusOf(pid)).toBe("pending");

    await app.inject({ method: "POST", url: `/api/operator/approvals/${pid}/reject`, headers: ADMIN, payload: {} });
    expect((await consume(pid, PROVEN(OWNER))).json()).toMatchObject({ error: "approval_not_consumable", status: "rejected" });
    expect(statusOf(pid)).toBe("rejected");
  });

  it("an expired approval, or one whose expiry cannot be read, is refused and stays approved", async () => {
    for (const expiresAt of [new Date(Date.now() - 1000).toISOString(), "TEST_not_a_date"]) {
      const id = await approved();
      getStore().db.update(schema.pendingApprovals).set({ expiresAt }).where(eq(schema.pendingApprovals.id, id)).run();
      const res = await consume(id, PROVEN(OWNER));
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe("approval_expired");
      expect(statusOf(id)).toBe("approved");
    }
  });

  it("a stopped kernel refuses with 409 kernel_emergency_stopped, and an unreadable policy with 503; nothing is consumed", async () => {
    const id = await approved();
    setPolicy({ emergencyStop: true });
    const stopped = await consume(id, PROVEN(OWNER));
    expect(stopped.statusCode).toBe(409);
    expect(stopped.json().error).toBe("kernel_emergency_stopped");
    expect(statusOf(id)).toBe("approved");

    setPolicy(["TEST_not_a_policy"]);
    const unreadable = await consume(id, ADMIN);
    expect(unreadable.statusCode).toBe(503);
    expect(unreadable.json().error).toBe("policy_unavailable");
    expect(statusOf(id)).toBe("approved");
  });

  it("an approval that was approved before an emergency stop is rejected by the stop and stays refused after the resume", async () => {
    const id = await approved();
    const stop = await app.inject({ method: "POST", url: "/api/operator/emergency-stop", headers: PROVEN(OWNER), payload: { kernelId: K, reason: "TEST_stop" } });
    expect(stop.statusCode).toBe(200);
    expect(statusOf(id)).toBe("rejected");
    const resume = await app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers: PROVEN(OWNER), payload: { kernelId: K } });
    expect(resume.statusCode).toBe(200);

    const list = await app.inject({ method: "GET", url: `/api/operator/approvals?status=approved&kernelId=${K}`, headers: PROVEN(OWNER) });
    expect(list.json().approvals).toEqual([]);
    const res = await consume(id, PROVEN(OWNER));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "approval_not_consumable", status: "rejected" });
  });

  it("a consumed approval is not touched by a later stop", async () => {
    const id = await approved();
    expect((await consume(id, PROVEN(OWNER))).statusCode).toBe(200);
    await app.inject({ method: "POST", url: "/api/operator/emergency-stop", headers: PROVEN(OWNER), payload: { kernelId: K } });
    expect(statusOf(id)).toBe("consumed");
  });

  it("a stranger's wallet, a key that only names the operator, and the sign-in cookie of a stranger get the answer of a missing approval", async () => {
    const id = await approved();
    const missing = await consume("TEST-approval-none", PROVEN(STRANGER));
    expect(missing.statusCode).toBe(404);
    for (const headers of [PROVEN(STRANGER), PROVEN(STRANGER, "cookie"), CLAIMED(OWNER)]) {
      const res = await consume(id, headers);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(missing.json());
    }
    expect(statusOf(id)).toBe("approved");
  });

  it("a stop that another connection commits while the consume waits for the write lock is seen, and nothing is consumed", async () => {
    // A file database, so a second connection on another thread can hold the write lock.
    const dir = mkdtempSync(join(tmpdir(), "consume-stop-"));
    closeStore();
    process.env.PCC_DB_PATH = join(dir, "TEST_consume.sqlite");
    initStore({ seed: false });
    try {
      seedKernel(K, OWNER);
      const id = await approved();
      setPolicy({ emergencyStop: false });
      const sqlitePath = createRequire(createRequire(import.meta.url).resolve("@pcc/store")).resolve("better-sqlite3");
      // The other connection takes the write lock, writes the stop, and commits a moment later.
      const other = new Worker(
        `const { parentPort, workerData } = require("node:worker_threads");
         const db = new (require(workerData.sqlitePath))(workerData.file);
         db.exec("BEGIN IMMEDIATE");
         db.prepare("UPDATE operator_policies SET policy = ? WHERE kernel_id = ?").run(JSON.stringify({ emergencyStop: true }), workerData.kernelId);
         parentPort.postMessage("locked");
         setTimeout(() => { db.exec("COMMIT"); db.close(); parentPort.postMessage("committed"); }, 300);`,
        { eval: true, workerData: { sqlitePath, file: process.env.PCC_DB_PATH, kernelId: K } },
      );
      const messages: string[] = [];
      const committed = new Promise<void>((resolve, reject) => {
        other.on("message", (m: string) => { messages.push(m); if (m === "committed") resolve(); });
        other.on("error", reject);
      });
      await new Promise<void>((resolve) => { const t = setInterval(() => { if (messages.includes("locked")) { clearInterval(t); resolve(); } }, 5); });

      const res = await consume(id, PROVEN(OWNER));
      await committed;
      await other.terminate();
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe("kernel_emergency_stopped");
      expect(statusOf(id)).toBe("approved");
    } finally {
      closeStore();
      process.env.PCC_DB_PATH = ":memory:";
      initStore({ seed: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the operator's sign-in cookie alone is refused with 403 explicit_credential_required and nothing is consumed", async () => {
    const id = await approved();
    const res = await consume(id, PROVEN(OWNER, "cookie"));
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("explicit_credential_required");
    expect(statusOf(id)).toBe("approved");
    expect((await consume(id, PROVEN(OWNER, "bearer-session"))).statusCode).toBe(200);
  });

  it("nobody signed in is 401 and nothing is consumed", async () => {
    const id = await approved();
    const res = await consume(id, NOBODY);
    expect(res.statusCode).toBe(401);
    expect(statusOf(id)).toBe("approved");
  });
});
