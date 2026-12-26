/**
 * The administrator's answer about stored space counts what the limit counts: for the whole and for each owner,
 * the visible bytes, the deleted bytes that stay stored, the bytes counted against the limit and the limit.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("../auth/siwe-auth.js", () => ({ resolveSession: vi.fn() }));

import { initStore, closeStore, getStore } from "../db.js";
import { sql } from "@pcc/store";
import { storageRoutes } from "../routes/storage.js";
import { _resetForTests, LocalBlobBackend } from "../services/cid-blob-storage.js";
import { resolveSession } from "../auth/siwe-auth.js";

const mockSession = resolveSession as ReturnType<typeof vi.fn>;
const OWNER = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000b2";
const ADMIN = { "x-admin-key": "TEST_space_admin_key_long_enough" };
const MB = 1024 * 1024;

let app: FastifyInstance;
let tmpDir: string;

async function upload(payload: Buffer, as: string) {
  mockSession.mockReturnValue({ address: as });
  const res = await app.inject({ method: "POST", url: "/api/storage", headers: { "content-type": "application/octet-stream" }, payload });
  expect(res.statusCode).toBe(201);
  return res.json().cid as string;
}

async function space(headers: Record<string, string> = ADMIN) {
  mockSession.mockReturnValue(null);
  return app.inject({ method: "GET", url: "/api/storage/space", headers });
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  initStore({ seed: false });
  tmpDir = mkdtempSync(path.join(tmpdir(), "pcc-blob-space-"));
  _resetForTests(new LocalBlobBackend(tmpDir));
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  app.addHook("onRequest", async (req) => {
    const key = req.headers["x-test-key-id"];
    if (typeof key === "string") req.apiKeyId = key;
    const tenant = req.headers["x-test-tenant"];
    if (typeof tenant === "string") (req as any).tenantId = tenant;
  });
  getStore().repos.apiKeys.insert({ id: "TEST_admin_scope_key", keyHash: "TEST_hash", keyPrefix: "TEST_prefix", operatorId: "TEST_operator",
    name: null, description: null, scopes: JSON.stringify(["admin"]), rateLimit: "1000/hour", usageCount: "0",
    createdAt: new Date().toISOString(), expiresAt: null, metadata: null, publicKey: null } as any);
  await app.register(storageRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeStore();
  _resetForTests();
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.PCC_STORAGE_QUOTA_PER_CALLER_MB;
  delete process.env.PCC_STORAGE_QUOTA_TOTAL_MB;
  delete process.env.PCC_ADMIN_KEY;
  delete process.env.TENANT_ENFORCE;
});

beforeEach(() => {
  getStore().db.run(sql`DELETE FROM storage_blobs`);
  process.env.PCC_STORAGE_QUOTA_PER_CALLER_MB = "1";
  process.env.PCC_STORAGE_QUOTA_TOTAL_MB = "2";
  process.env.PCC_ADMIN_KEY = ADMIN["x-admin-key"];
});

describe("the administrator's answer about stored space", () => {
  it("deleted bytes stay counted, for the owner and in all, and the counted sum is the one uploads are checked with", async () => {
    await upload(Buffer.alloc(700 * 1024, 1), OWNER);
    const gone = await upload(Buffer.alloc(200 * 1024, 2), OWNER);
    await upload(Buffer.alloc(100 * 1024, 3), OTHER);
    mockSession.mockReturnValue({ address: OWNER });
    expect((await app.inject({ method: "DELETE", url: `/api/storage/${gone}` })).statusCode).toBe(200);

    const res = await space();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toEqual({
      visible_bytes: 800 * 1024,
      deleted_kept_bytes: 200 * 1024,
      counted_bytes: 1000 * 1024,
      limit_bytes: 2 * MB,
    });
    expect(body.owners).toEqual([
      { owner: OWNER, visible_bytes: 700 * 1024, deleted_kept_bytes: 200 * 1024, counted_bytes: 900 * 1024, limit_bytes: MB },
      { owner: OTHER, visible_bytes: 100 * 1024, deleted_kept_bytes: 0, counted_bytes: 100 * 1024, limit_bytes: MB },
    ]);
    expect(body.limits_missing).toBeUndefined();

    // What the answer counts is what the limit refuses on: 900 KiB counted, so 200 KiB more passes 1 MiB.
    mockSession.mockReturnValue({ address: OWNER });
    const over = await app.inject({ method: "POST", url: "/api/storage", headers: { "content-type": "application/octet-stream" }, payload: Buffer.alloc(200 * 1024, 4) });
    expect(over.statusCode).toBe(507);
    expect(over.json().error).toBe("storage_quota_exceeded");
  });

  it("without the space settings the limit is null and the missing settings are named", async () => {
    delete process.env.PCC_STORAGE_QUOTA_TOTAL_MB;
    const body = (await space()).json();
    expect(body.total.limit_bytes).toBeNull();
    expect(body.limits_missing).toEqual(["PCC_STORAGE_QUOTA_TOTAL_MB"]);
  });

  it("a tenant-scoped administrator's key gets the totals but not the owners, whose rows carry no tenant", async () => {
    await upload(Buffer.alloc(100 * 1024, 5), OTHER);
    process.env.TENANT_ENFORCE = "true";
    try {
      const scoped = await space({ "x-test-key-id": "TEST_admin_scope_key", "x-test-tenant": "TEST_t1" });
      expect(scoped.statusCode).toBe(200);
      const body = scoped.json();
      expect(body.total.counted_bytes).toBe(100 * 1024);
      expect(body.owners).toBeUndefined();
      expect(body.owners_withheld).toBe("Stored files carry no tenant, so the owners of every tenant are not listed for a tenant-scoped caller.");
      expect(scoped.body).not.toContain(OTHER);

      // The same key without a tenant, and the admin secret, still list the owners.
      const unscoped = await space({ "x-test-key-id": "TEST_admin_scope_key" });
      expect(unscoped.json().owners.map((o: { owner: string }) => o.owner)).toEqual([OTHER]);
      expect((await space()).json().owners.map((o: { owner: string }) => o.owner)).toEqual([OTHER]);
    } finally {
      delete process.env.TENANT_ENFORCE;
    }
  });

  it("a signed-in owner and nobody are refused", async () => {
    mockSession.mockReturnValue({ address: OWNER });
    const owner = await app.inject({ method: "GET", url: "/api/storage/space" });
    expect(owner.statusCode).toBe(403);
    expect(owner.json().error).toBe("admin_required");
    expect((await space({})).statusCode).toBe(403);
  });
});
