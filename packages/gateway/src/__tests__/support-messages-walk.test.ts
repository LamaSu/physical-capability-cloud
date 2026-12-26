/**
 * Every support-thread route, walked with the kernel's own key, its proven operator, a
 * stranger's proven wallet and nobody signed in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp } from "./helpers/caller-walk.js";
import { _clearSupportThreadsForTests, supportMessageRoutes } from "../routes/support-messages.js";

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

  it("a key that only names the operator's wallet creates a thread, but reads and answers none", async () => {
    // Anyone can get a key that names a wallet; the operator's wallet is public.
    const asClaimed = [
      { method: "GET" as const, url: `/api/operator/support/mine?kernelId=${K}` },
      { method: "GET" as const, url: `/api/operator/support/${threadId}` },
      { method: "POST" as const, url: `/api/operator/support/${threadId}/reply`, payload: { message: "TEST_ claimed reply" } },
    ];
    for (const r of asClaimed) {
      const res = await app.inject({ ...r, headers: CLAIMED(OWNER) });
      expect(res.statusCode, `${r.method} ${r.url}: ${res.body}`).toBe(404);
      expect(res.body).not.toContain(CODE);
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
});
