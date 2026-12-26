/**
 * Log lines are joined by id on the telemetry page (server history and live stream), so two lines
 * logged in the same millisecond need two ids, or one of them is shown as the other.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StructuredLogger } from "../structured-logger.js";

afterEach(() => { vi.restoreAllMocks(); });

describe("structured log ids", () => {
  it("two lines in the same millisecond get two ids, and both are read back", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1, 10));
    const log = new StructuredLogger();
    log.info("TEST_first");
    log.info("TEST_second");
    const entries = log.getEntries(10);
    expect(entries.map((e) => e.message).sort()).toEqual(["TEST_first", "TEST_second"]);
    expect(new Set(entries.map((e) => e.id)).size).toBe(2);
  });
});
