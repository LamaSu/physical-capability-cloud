/**
 * Every support-thread route, walked with the kernel's own key, its proven operator, a
 * stranger's proven wallet and nobody signed in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { _clearSupportThreadsForTests, supportMessageRoutes } from "../routes/support-messages.js";
import { operatorRoutes } from "../routes/operator.js";
import { READ_NEEDS_OPERATOR_PROOF, SUPPORT_READ_NEEDS_OPERATOR_PROOF } from "../auth/kernel-authority.js";

const K = "TEST-k-owner";
const CODE = "TEST_retrieval_code_words";
let app: FastifyInstance;
let threadId: string;

// Each test runs eleven minutes after the last, so the five-per-ten-minutes creation limit
// counts the creations of one test only.
let STAND_IN_now = Date.now();
beforeEach(async () => {
  STAND_IN_now += 11 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(STAND_IN_now);
  _clearSupportThreadsForTests();
  app = await walkApp(supportMessageRoutes);
  seedKernel(K, OWNER);
  // The kernel's daemon posts with the key it was given at setup, which names the operator.
  const created = await app.inject({
    method: "POST", url: "/api/operator/support", headers: CLAIMED(OWNER),
    payload: { kernelId: K, message: "TEST_ the printer fails to home", retrievalCode: CODE },
  });
  expect(created.statusCode).toBe(200);
  threadId = created.json().threadId;
});
afterEach(async () => { await closeWalkApp(app); _clearSupportThreadsForTests(); vi.restoreAllMocks(); });

const routes = () => [
  { method: "POST" as const, url: "/api/operator/support", payload: { kernelId: K, message: "TEST_ appended" } },
  { method: "GET" as const, url: "/api/operator/support" },
  { method: "GET" as const, url: `/api/operator/support/mine?kernelId=${K}` },
  { method: "GET" as const, url: `/api/operator/support/${threadId}` },
  { method: "POST" as const, url: `/api/operator/support/${threadId}/reply`, payload: { message: "TEST_ reply" } },
  { method: "PATCH" as const, url: `/api/operator/support/${threadId}`, payload: { status: "closed" } },
];

describe("support threads belong to their kernel's operator", () => {
  it("a stranger's proven wallet reads, writes and changes nothing on any route", async () => {
    for (const r of routes()) {
      const res = await app.inject({ ...r, headers: PROVEN(STRANGER) });
      expect([403, 404], `${r.method} ${r.url}: ${res.body}`).toContain(res.statusCode);
      expect(res.body).not.toContain(CODE);
    }
    const thread = await app.inject({ method: "GET", url: `/api/operator/support/${threadId}`, headers: ADMIN });
    expect(thread.json().thread.messages).toHaveLength(1);
    expect(thread.json().thread.status).toBe("open");
  });

  it("a stranger gets the answer of a missing thread for another operator's thread", async () => {
    const foreign = await app.inject({ method: "GET", url: `/api/operator/support/${threadId}`, headers: PROVEN(STRANGER) });
    const missing = await app.inject({ method: "GET", url: "/api/operator/support/thread-TEST-none", headers: PROVEN(STRANGER) });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(missing.json());
  });

  it("nobody signed in gets 401 on every route", async () => {
    for (const r of routes()) {
      const res = await app.inject({ ...r, headers: NOBODY });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it("the operator reads and writes their own thread, without the sender's network address", async () => {
    const mine = await app.inject({ method: "GET", url: `/api/operator/support/mine?kernelId=${K}`, headers: PROVEN(OWNER) });
    expect(mine.json().threads[0].messages[0].retrievalCode).toBe(CODE);
    const one = await app.inject({ method: "GET", url: `/api/operator/support/${threadId}`, headers: PROVEN(OWNER) });
    expect(one.statusCode).toBe(200);
    expect(one.json().thread).not.toHaveProperty("operatorIp");
    const replied = await app.inject({ method: "POST", url: `/api/operator/support/${threadId}/reply`, payload: { message: "TEST_ more", from: "admin" }, headers: PROVEN(OWNER) });
    expect(replied.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: `/api/operator/support/${threadId}`, headers: ADMIN });
    expect(after.json().thread.messages[1].from).toBe("operator");
    expect(after.json().thread).toHaveProperty("operatorIp");
  });

  it("a key that may run the kernel but hasn't proven its operator answers its own thread; reading it or changing its state tells what is missing", async () => {
    // Anyone can get a key that names a wallet; the operator's wallet is public.
    const mine = await app.inject({ method: "GET", url: `/api/operator/support/mine?kernelId=${K}`, headers: CLAIMED(OWNER) });
    expect(mine.statusCode, mine.body).toBe(403);
    expect(mine.json()).toEqual({ error: "forbidden", reason: "operator_proof_required", message: SUPPORT_READ_NEEDS_OPERATOR_PROOF.message });
    expect(mine.json().message).toContain("proof that you control the kernel's operator wallet");
    expect(mine.body).not.toContain(CODE);
    expect(mine.body).not.toContain(OWNER);
    const replied = await app.inject({ method: "POST", url: `/api/operator/support/${threadId}/reply`, payload: { message: "TEST_ claimed reply", from: "admin" }, headers: CLAIMED(OWNER) });
    expect(replied.statusCode, replied.body).toBe(200);
    expect(replied.body).not.toContain(CODE);
    const asClaimed = [
      { method: "GET" as const, url: `/api/operator/support/${threadId}` },
      { method: "PATCH" as const, url: `/api/operator/support/${threadId}`, payload: { status: "closed" } },
    ];
    for (const r of asClaimed) {
      const res = await app.inject({ ...r, headers: CLAIMED(OWNER) });
      expect(res.statusCode, `${r.method} ${r.url}: ${res.body}`).toBe(403);
      expect(res.json()).toEqual(mine.json());
    }
    const thread = await app.inject({ method: "GET", url: `/api/operator/support/${threadId}`, headers: ADMIN });
    expect(thread.json().thread.messages).toHaveLength(2);
    expect(thread.json().thread.messages[1].from).toBe("operator");
    expect(thread.json().thread.status).toBe("open");
  });

  it("the refusal of reading the replies tells an older key's owner that messages still arrive and how to read them", async () => {
    const mine = await app.inject({ method: "GET", url: `/api/operator/support/mine?kernelId=${K}`, headers: CLAIMED(OWNER) });
    expect(mine.statusCode, mine.body).toBe(403);
    const message = String(mine.json().message);
    expect(message).toContain("Your messages still reach support.");
    expect(message).toContain("sign in with the operator wallet on the site and use the key it gives you (good for up to 12 hours)");
    expect(message).toContain("if the machine was registered with an e-mail address, ask the administrator of this server");
  });

  it("a key that may not run the kernel gets the answer of a missing thread on the thread's routes", async () => {
    const missing = await app.inject({ method: "GET", url: "/api/operator/support/thread-TEST-none", headers: CLAIMED(STRANGER) });
    for (const r of routes().slice(3)) {
      const res = await app.inject({ ...r, headers: CLAIMED(STRANGER) });
      expect(res.statusCode, `${r.method} ${r.url}: ${res.body}`).toBe(404);
      expect(res.json()).toEqual(missing.json());
    }
    const thread = await app.inject({ method: "GET", url: `/api/operator/support/${threadId}`, headers: ADMIN });
    expect(thread.json().thread.messages).toHaveLength(1);
  });

  it("lists, states and priorities are the admin's", async () => {
    const list = await app.inject({ method: "GET", url: "/api/operator/support", headers: PROVEN(OWNER) });
    expect(list.statusCode).toBe(403);
    const patch = await app.inject({ method: "PATCH", url: `/api/operator/support/${threadId}`, payload: { priority: "urgent" }, headers: PROVEN(OWNER) });
    expect(patch.statusCode).toBe(403);
    const adminList = await app.inject({ method: "GET", url: "/api/operator/support", headers: ADMIN });
    expect(adminList.json().threads.map((t: { id: string }) => t.id)).toEqual([threadId]);
    const adminPatch = await app.inject({ method: "PATCH", url: `/api/operator/support/${threadId}`, payload: { status: "closed" }, headers: ADMIN });
    expect(adminPatch.json().status).toBe("closed");
  });

  it("the approvals of a kernel: a caller who may run it but hasn't proven it gets 403 naming what is missing; others keep the 404", async () => {
    await closeWalkApp(app);
    app = await walkApp(operatorRoutes);
    seedKernel(K, OWNER);
    const url = `/api/operator/approvals?kernelId=${K}`;
    const claimed = await app.inject({ method: "GET", url, headers: CLAIMED(OWNER) });
    expect(claimed.statusCode, claimed.body).toBe(403);
    expect(claimed.json()).toMatchObject({ reason: "operator_proof_required", message: READ_NEEDS_OPERATOR_PROOF.message });
    expect(claimed.json().message).toContain("proof that you control the kernel's operator wallet");
    expect(claimed.json().message).not.toContain("support");
    const stranger = await app.inject({ method: "GET", url, headers: PROVEN(STRANGER) });
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json().error).toBe("kernel_not_found");
    const strangerKey = await app.inject({ method: "GET", url, headers: CLAIMED(STRANGER) });
    expect(strangerKey.statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url, headers: PROVEN(OWNER) })).statusCode).toBe(200);
  });
});
