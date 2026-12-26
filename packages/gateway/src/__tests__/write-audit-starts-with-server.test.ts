/**
 * The gateway's start begins the write audit's age job: rows past their age go without any request.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStore, closeStore, getRepos, getStore } from "../db.js";
import { sql } from "@pcc/store";

let app: FastifyInstance | undefined;
let dir: string;
const auditLines: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "pcc-audit-start-"));
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", path.join(dir, "TEST_pcc.sqlite"));
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("SERVE_DASHBOARD", "false");
  vi.stubEnv("PCC_WRITE_AUDIT_MAX_AGE_DAYS", "30");
  initStore({ seed: false });
  for (const daysAgo of [45, 3]) {
    getRepos().auditLog.insert({
      timestamp: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
      eventType: "http.write", actor: "TEST_actor", resourceType: "http", resourceId: null,
      action: "post", metadata: { url: "/api/TEST_route" }, ip: null, userAgent: null,
    });
  }
  closeStore();
  const info = console.info.bind(console);
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    if (String(args[0]).startsWith("[audit]")) auditLines.push(String(args[0]));
    else info(...args);
  });
  const server = await import("../server.js");
  app = (await server.createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 180_000);

afterAll(async () => {
  try { await app?.close(); } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the gateway's start", () => {
  it("runs the age job's first pass with no request made", async () => {
    for (let i = 0; i < 400 && auditLines.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(auditLines).toEqual(["[audit] Write audit age job: 1 rows deleted, the oldest kept row is 3 days old."]);
    const rows = getStore().db.all(sql`SELECT timestamp FROM audit_log WHERE event_type = 'http.write'`) as unknown[];
    expect(rows).toHaveLength(1);
  });
});
