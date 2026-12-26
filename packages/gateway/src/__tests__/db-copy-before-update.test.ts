/**
 * The gateway hands the commit recorded in the image to createStore, so a version that opens the database for the
 * first time copies it beside itself; without a known commit nothing is copied. While the server runs, copies older
 * than 30 days go once a day.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STAND_IN_buildInfo = vi.hoisted(() => ({ commit: null as string | null }));
vi.mock("../build-info.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../build-info.js")>();
  return {
    ...actual,
    readBuildInfo: () => ({ ...actual.readBuildInfo({ readFile: () => null }), commit: STAND_IN_buildInfo.commit }),
  };
});

import { createStore } from "@pcc/store";
import { COPY_CHECK_INTERVAL_MS, closeStore, initStore } from "../db.js";

const TEST_COMMIT = "e".repeat(40);
let work: string;
let dbPath: string;

/** A file with tables that no version handing in its commit has opened yet. */
function earlierDatabase(): void {
  createStore({ dbPath, seed: false }).close();
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "pcc-gateway-copy-"));
  dbPath = join(work, "pcc.db");
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  closeStore();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  STAND_IN_buildInfo.commit = null;
  rmSync(work, { recursive: true, force: true });
});

describe("the gateway's database start", () => {
  it("copies the file before the update with the commit recorded in the image", () => {
    earlierDatabase();
    STAND_IN_buildInfo.commit = TEST_COMMIT;
    initStore({ seed: false });
    expect(existsSync(`${dbPath}.before-${TEST_COMMIT.slice(0, 12)}`)).toBe(true);
  });

  it("copies nothing when the image records no commit", () => {
    earlierDatabase();
    initStore({ seed: false });
    expect(readdirSync(work).filter((n) => n.includes(".before-"))).toEqual([]);
  });

  it("removes a copy older than 30 days at the daily check while the server runs", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    initStore({ seed: false });
    const old = `${dbPath}.before-0123456789ab`;
    writeFileSync(old, "TEST_old_copy");
    const t = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(old, t, t);
    vi.advanceTimersByTime(COPY_CHECK_INTERVAL_MS - 1);
    expect(existsSync(old)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(existsSync(old)).toBe(false);
  });
});
