/**
 * Vitest global setup.
 *
 * Sets in-memory SQLite paths BEFORE any test file's imports execute. This is
 * required because some gateway modules (e.g. activities/escrow.ts) eagerly
 * open SQLite stores via @pcc/workflow at module-load time — once an import
 * graph reaches them, it is too late for an individual test to set
 * WORKFLOW_DB_PATH itself (ES-module imports are hoisted above top-level
 * statements). vitest invokes setupFiles before any test module is parsed.
 *
 * Tests that need a real DB path can override these in their own beforeAll.
 */

process.env.PCC_DB_PATH = process.env.PCC_DB_PATH ?? ":memory:";
process.env.WORKFLOW_DB_PATH = process.env.WORKFLOW_DB_PATH ?? ":memory:";
process.env.PCC_TRUSTED_PROXY_HOPS = process.env.PCC_TRUSTED_PROXY_HOPS ?? "1"; // production must set it (middleware/rate-limiter.ts)

// Existing route suites predate deploy-off key minting and may replace the store.
// Install before test imports/beforeAll; N400 suites unmock this module to exercise
// the real read, seed and persistence without a production test-mode branch.
import { vi } from "vitest";
vi.mock("./src/services/feature-switches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./src/services/feature-switches.js")>();
  return { ...actual, isFeatureEnabled: () => true };
});
