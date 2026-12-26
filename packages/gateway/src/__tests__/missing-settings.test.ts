import { afterEach, describe, expect, it, vi } from "vitest";
import { logMissingSettings, missingSettingsThatRefuse } from "../services/missing-settings.js";

const NAMES = [
  "PCC_SERVER_SPEND_PER_CALLER", "PCC_SERVER_SPEND_ALL", "PCC_SERVER_SPEND_WINDOW_MS",
  "PCC_STORAGE_QUOTA_PER_CALLER_MB", "PCC_STORAGE_QUOTA_TOTAL_MB",
  "PCC_DIAGNOSTIC_BUNDLES_PER_OWNER", "PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS",
];

const OTHER = ["LIT_API_KEY", "COINBASE_APP_ID", "DEPLOYER_PRIVATE_KEY", "EASYPOST_WEBHOOK_SECRET", "LOB_WEBHOOK_SECRET"];

function capture() {
  const lines: Array<{ level: string; message: string }> = [];
  return { lines, log: { info: (message: string) => lines.push({ level: "info", message }), warn: (message: string) => lines.push({ level: "warn", message }) } };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe("the start's line of missing settings", () => {
  it("names every missing setting whose routes answer 503, and writes no value", () => {
    for (const name of NAMES) vi.stubEnv(name, "");
    for (const name of OTHER) vi.stubEnv(name, "TEST_set");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PCC_PAYMENT_ENABLED", "true");
    vi.stubEnv("PCC_X402_LEGACY", "true");
    vi.stubEnv("PCC_TREASURY_ADDRESS", "");
    expect(missingSettingsThatRefuse()).toEqual([...NAMES, "PCC_TREASURY_ADDRESS"].sort());
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "TEST_9");
    vi.stubEnv("PCC_STORAGE_QUOTA_TOTAL_MB", "5");
    const { lines, log } = capture();
    logMissingSettings(log);
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe("warn");
    expect(lines[0].message).toContain("PCC_SERVER_SPEND_ALL");
    expect(lines[0].message).not.toContain("PCC_STORAGE_QUOTA_TOTAL_MB");
    expect(lines[0].message).not.toContain("TEST_9");
    expect(lines[0].message).toMatch(/answer 503/);
  });

  it("names the settings of the other routes that answer 503 without them", () => {
    for (const name of NAMES) vi.stubEnv(name, "10");
    vi.stubEnv("PCC_PAYMENT_ENABLED", "false");
    vi.stubEnv("PCC_X402_ENABLED", "false");
    for (const name of [...OTHER, "PCC_GATEWAY_PRIVATE_KEY", "LOB_API_KEY"]) vi.stubEnv(name, "");
    vi.stubEnv("NODE_ENV", "test");
    const missing = missingSettingsThatRefuse();
    for (const name of OTHER) expect(missing).toContain(name);
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "TEST_key");
    expect(missingSettingsThatRefuse()).not.toContain("DEPLOYER_PRIVATE_KEY");
    vi.stubEnv("NODE_ENV", "production");
    expect(missingSettingsThatRefuse()).toContain("EASYPOST_API_KEY");
  });

  it("says so when none is missing", () => {
    for (const name of NAMES) vi.stubEnv(name, "10");
    for (const name of OTHER) vi.stubEnv(name, "TEST_set");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PCC_PAYMENT_ENABLED", "false");
    vi.stubEnv("PCC_X402_ENABLED", "false");
    expect(missingSettingsThatRefuse()).toEqual([]);
    const { lines, log } = capture();
    logMissingSettings(log);
    expect(lines).toEqual([{ level: "info", message: "[settings] No setting that a route needs is missing." }]);
  });
});
