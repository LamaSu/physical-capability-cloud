/**
 * The write-audit age job (PCC_WRITE_AUDIT_MAX_AGE_DAYS) deletes old write-audit rows and nothing
 * else: a job's evidence, however old, stays. The privacy page says so.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { pruneWriteAudit } from "../services/write-audit-hook.js";

const DAY = 86_400_000;
type Sqlite = { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown }; pragma?(s: string): unknown };
const sqlite = () => (getStore().db as unknown as { $client: Sqlite }).$client;

beforeAll(() => { initStore({ seed: false }); });
afterAll(() => { closeStore(); });

describe("write audit age job", () => {
  it("deletes an old write-audit row and leaves an old evidence record", async () => {
    const old = new Date(Date.now() - 400 * DAY).toISOString();
    const auditId = getRepos().auditLog.insert({
      timestamp: old, eventType: "http.write", action: "post", actor: "TEST_actor",
      resourceType: null, resourceId: null, metadata: null, ip: null, userAgent: null,
    }).id;
    // The evidence record stands alone: its job and kernel are not part of what is tested.
    sqlite().pragma?.("foreign_keys = OFF");
    sqlite().prepare(
      `INSERT INTO evidence_bundles (id, job_id, step_id, kernel_id, assurance_tier, bundle_hash, kernel_signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("TEST_bundle", "TEST_job", "TEST_step", "TEST_kernel", 1, "TEST_hash", JSON.stringify({ signer: "TEST_signer", algorithm: "ed25519", value: "TEST_sig" }), old);
    sqlite().pragma?.("foreign_keys = ON");

    expect(await pruneWriteAudit(30)).toBeGreaterThanOrEqual(1);

    expect(getRepos().auditLog.query({ limit: 100_000 }).some((r) => r.id === auditId)).toBe(false);
    expect(sqlite().prepare("SELECT id, created_at FROM evidence_bundles WHERE id = ?").get("TEST_bundle"))
      .toEqual({ id: "TEST_bundle", created_at: old });
  });
});
