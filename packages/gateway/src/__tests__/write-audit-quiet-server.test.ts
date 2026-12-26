/**
 * The write audit's age job begins with the server, not with the first write: on a quiet server too it deletes
 * the rows past their age, keeps its hourly interval, and each pass writes one line with how many rows went
 * and how old the oldest kept row is. Without the setting nothing is deleted, and one line says so.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { initStore, closeStore, getRepos, getStore } from "../db.js";
import { sql } from "@pcc/store";
import { startWriteAuditRetention, __stopWriteAuditRetention } from "../services/write-audit-hook.js";

const DAY_MS = 86_400_000;

function addWriteRow(daysAgo: number, now = Date.now()) {
  getRepos().auditLog.insert({
    timestamp: new Date(now - daysAgo * DAY_MS).toISOString(),
    eventType: "http.write",
    actor: "TEST_actor",
    resourceType: "http",
    resourceId: null,
    action: "post",
    metadata: { url: "/api/TEST_route" },
    ip: null,
    userAgent: null,
  });
}

const writeRows = () =>
  (getStore().db.all(sql`SELECT timestamp FROM audit_log WHERE event_type = 'http.write'`) as unknown[]).length;

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
}

beforeAll(() => {
  process.env.DATABASE_URL = ":memory:";
  initStore({ seed: false });
});

afterAll(() => {
  closeStore();
  delete process.env.PCC_WRITE_AUDIT_MAX_AGE_DAYS;
});

afterEach(() => {
  __stopWriteAuditRetention();
  getStore().db.run(sql`DELETE FROM audit_log`);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the write audit's age job on a quiet server", () => {
  it("deletes the rows past their age when started, before any write, and writes one line about the pass", async () => {
    process.env.PCC_WRITE_AUDIT_MAX_AGE_DAYS = "30";
    addWriteRow(40);
    addWriteRow(35);
    addWriteRow(12);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    startWriteAuditRetention();
    await until(() => info.mock.calls.length > 0);
    expect(writeRows()).toBe(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toBe("[audit] Write audit age job: 2 rows deleted, the oldest kept row is 12 days old.");
  });

  it("keeps its hourly interval, one line per pass", async () => {
    process.env.PCC_WRITE_AUDIT_MAX_AGE_DAYS = "30";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    startWriteAuditRetention();
    await until(() => info.mock.calls.length === 1);
    expect(String(info.mock.calls[0][0])).toBe("[audit] Write audit age job: 0 rows deleted, no row is kept.");
    addWriteRow(31);
    vi.advanceTimersByTime(3_600_000);
    await until(() => info.mock.calls.length === 2);
    expect(String(info.mock.calls[1][0])).toBe("[audit] Write audit age job: 1 rows deleted, no row is kept.");
  });

  it("without the setting deletes nothing and says so in one line at the start", async () => {
    delete process.env.PCC_WRITE_AUDIT_MAX_AGE_DAYS;
    addWriteRow(4000);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    startWriteAuditRetention();
    startWriteAuditRetention();
    await new Promise((r) => setTimeout(r, 50));
    expect(writeRows()).toBe(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toBe("[audit] PCC_WRITE_AUDIT_MAX_AGE_DAYS is not set, so no write-audit row is deleted.");
  });
});
