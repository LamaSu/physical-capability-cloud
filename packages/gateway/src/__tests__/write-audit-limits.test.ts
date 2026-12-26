/**
 * The write audit records calls that matched a route, with the route's pattern,
 * a shortened program name and no query text; a job applies a configured age.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { closeStore, getRepos, initStore } from "../db.js";
import { auditService } from "../services/audit-service.js";
import {
  __stopWriteAuditRetention, pruneWriteAudit, writeAuditHook, writeAuditMaxAgeDays,
} from "../services/write-audit-hook.js";

let app: FastifyInstance;
const DAY = 86_400_000;

beforeAll(async () => {
  initStore({ seed: false });
  app = Fastify({ logger: false });
  app.addHook("onResponse", writeAuditHook);
  app.post("/api/TEST_thing/:id", async () => ({ ok: true }));
  await app.ready();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __stopWriteAuditRetention();
});

afterAll(async () => {
  await app.close();
  closeStore();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const writes = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((c) => c[0] as { eventType: string; metadata?: Record<string, unknown>; userAgent?: string })
    .filter((a) => a.eventType === "http.write");

describe("write audit rows", () => {
  it("records nothing for calls that matched no route, however long their query", async () => {
    const spy = vi.spyOn(auditService, "log").mockImplementation((() => true) as never);
    const query = "q=" + "x".repeat(10_000);
    for (let i = 0; i < 1000; i++) {
      await app.inject({ method: "POST", url: `/TEST_unmatched/${i}?${query}`, headers: { "user-agent": "u".repeat(8000) }, payload: {} });
    }
    await settle();
    expect(writes(spy)).toHaveLength(0);
  });

  it("keeps the route pattern, no query text and a program name of at most 200 characters", async () => {
    const spy = vi.spyOn(auditService, "log").mockImplementation((() => true) as never);
    await app.inject({
      method: "POST", url: "/api/TEST_thing/TEST_record?TEST_query=TEST_value",
      headers: { "user-agent": `TEST_agent/${"v".repeat(5000)}` }, payload: {},
    });
    await settle();
    const [row] = writes(spy);
    expect(row.metadata?.url).toBe("/api/TEST_thing/:id");
    expect(row.userAgent?.length).toBe(200);
    const text = JSON.stringify(spy.mock.calls);
    for (const leak of ["TEST_record", "TEST_query", "TEST_value"]) expect(text).not.toContain(leak);
  });
});

describe("write audit age", () => {
  function seed(ageDays: number, eventType = "http.write"): number {
    return getRepos().auditLog.insert({
      timestamp: new Date(Date.now() - ageDays * DAY).toISOString(),
      eventType, action: "post", actor: "TEST_actor", resourceType: null, resourceId: null, metadata: null, ip: null, userAgent: null,
    }).id;
  }
  const ids = () => new Set(getRepos().auditLog.query({ limit: 100_000 }).map((r) => r.id));

  it("reads the age setting and refuses a malformed one by name", () => {
    expect(writeAuditMaxAgeDays({})).toBeNull();
    expect(writeAuditMaxAgeDays({ PCC_WRITE_AUDIT_MAX_AGE_DAYS: "30" })).toBe(30);
    for (const bad of ["0", "-3", "TEST_days", "1.5"]) {
      expect(() => writeAuditMaxAgeDays({ PCC_WRITE_AUDIT_MAX_AGE_DAYS: bad })).toThrow(/PCC_WRITE_AUDIT_MAX_AGE_DAYS/);
    }
  });

  it("deletes only this hook's rows older than the age", async () => {
    const old = seed(40);
    const recent = seed(5);
    const otherOld = seed(40, "agent.report");
    expect(await pruneWriteAudit(30)).toBeGreaterThanOrEqual(1);
    const left = ids();
    expect(left.has(old)).toBe(false);
    expect(left.has(recent)).toBe(true);
    expect(left.has(otherOld)).toBe(true);
  });

  it("the job runs with the first audited call when an age is set, and deletes nothing without one", async () => {
    const kept = seed(400);
    await app.inject({ method: "POST", url: "/api/TEST_thing/a", payload: {} });
    await settle();
    expect(ids().has(kept)).toBe(true);
    __stopWriteAuditRetention();

    vi.stubEnv("PCC_WRITE_AUDIT_MAX_AGE_DAYS", "30");
    await app.inject({ method: "POST", url: "/api/TEST_thing/b", payload: {} });
    await vi.waitFor(() => expect(ids().has(kept)).toBe(false));
  });
});
