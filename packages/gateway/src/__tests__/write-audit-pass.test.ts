import { afterEach, describe, expect, it, vi } from "vitest";
import { runWriteAuditPass } from "../services/write-audit-hook.js";

afterEach(() => vi.restoreAllMocks());

/** A database whose delete removes a full batch twice, then fewer; it records the order of work. */
function STAND_IN_HANDLE(order: string[], opts: { fail?: boolean } = {}) {
  let calls = 0;
  return {
    prepare: () => ({
      run: () => {
        if (opts.fail) throw new Error("TEST_disk_failed");
        calls++;
        order.push(`batch${calls}`);
        return { changes: calls < 3 ? 5_000 : 1 };
      },
      get: () => ({ oldest: null }),
    }),
  };
}

describe("write audit age job: one pass", () => {
  it("gives way to other work between batches", async () => {
    const order: string[] = [];
    const pass = runWriteAuditPass(30, STAND_IN_HANDLE(order));
    setImmediate(() => order.push("other"));
    await pass;
    expect(order.filter((x) => x.startsWith("batch"))).toHaveLength(3);
    expect(order.indexOf("other")).toBeGreaterThan(order.indexOf("batch1"));
    expect(order.indexOf("other")).toBeLessThan(order.indexOf("batch3"));
  });

  it("a failed pass writes one line with its reason, and the next pass runs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await runWriteAuditPass(30, STAND_IN_HANDLE([], { fail: true }));
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain("TEST_disk_failed");
    const order: string[] = [];
    await runWriteAuditPass(30, STAND_IN_HANDLE(order));
    expect(order).toEqual(["batch1", "batch2", "batch3"]);
  });

  it("never runs two passes at once", async () => {
    const first: string[] = [];
    const second: string[] = [];
    const a = runWriteAuditPass(30, STAND_IN_HANDLE(first));
    const b = runWriteAuditPass(30, STAND_IN_HANDLE(second));
    await Promise.all([a, b]);
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(0);
  });
});
