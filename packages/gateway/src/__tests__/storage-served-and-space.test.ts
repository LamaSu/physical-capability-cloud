/**
 * Stored files: how they are served, whose space they use, and who may remove them.
 *
 *   - A page or a program comes back as a download of unknown type, under a policy that runs nothing.
 *   - A harmless type keeps its type only when the file's bytes agree with it.
 *   - Each caller's share and the total are bounded; a missing setting refuses by name.
 *   - The in-memory backend never grows past the total.
 *   - A stranger and nobody signed in walk every route.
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
import { _resetForTests, LocalBlobBackend, StorachaBlobBackend, reserveStorageSpace, computeCid } from "../services/cid-blob-storage.js";
import { resolveSession } from "../auth/siwe-auth.js";

const mockSession = resolveSession as ReturnType<typeof vi.fn>;
const OWNER = "0x00000000000000000000000000000000000000a1";
const STRANGER = "0x00000000000000000000000000000000000000b2";
const ABSENT_CID = computeCid(new TextEncoder().encode("TEST never stored"));

let app: FastifyInstance;
let tmpDir: string;

async function upload(payload: Buffer | string, contentType: string, as: string | null = OWNER) {
  mockSession.mockReturnValue(as ? { address: as } : null);
  return app.inject({ method: "POST", url: "/api/storage", headers: { "content-type": contentType }, payload });
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  initStore({ seed: false });
  tmpDir = mkdtempSync(path.join(tmpdir(), "pcc-blob-served-"));
  _resetForTests(new LocalBlobBackend(tmpDir));
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  // As apiGate does for an API key: the key's record, and the identity the key only names.
  app.addHook("onRequest", async (req) => {
    const key = req.headers["x-test-key"];
    const named = req.headers["x-test-named"];
    if (typeof key === "string" && typeof named === "string") {
      (req as any).apiKeyId = key;
      (req as any).operatorId = named;
      req.userId = named as `0x${string}`;
    }
  });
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
});

beforeEach(() => {
  getStore().db.run(sql`DELETE FROM storage_blobs`);
  process.env.PCC_STORAGE_QUOTA_PER_CALLER_MB = "1";
  process.env.PCC_STORAGE_QUOTA_TOTAL_MB = "2";
});

describe("a stored file is served as a file", () => {
  it("an uploaded page comes back as a download of unknown type that runs nothing", async () => {
    const up = await upload("<html><script>TEST_page()</script></html>", "text/html");
    expect(up.statusCode).toBe(201);
    const res = await app.inject({ method: "GET", url: `/api/storage/${up.json().cid}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(res.headers["content-disposition"]).toBe("attachment");
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("an uploaded program comes back the same way, also for a byte range", async () => {
    const up = await upload("window.TEST_program = 1;", "application/javascript");
    const cid = up.json().cid;
    const full = await app.inject({ method: "GET", url: `/api/storage/${cid}` });
    expect(full.headers["content-type"]).toBe("application/octet-stream");
    expect(full.headers["content-disposition"]).toBe("attachment");
    const part = await app.inject({ method: "GET", url: `/api/storage/${cid}`, headers: { range: "bytes=0-5" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-type"]).toBe("application/octet-stream");
    expect(part.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
  });

  it("a page declared as an image is not served as an image", async () => {
    const up = await upload("<svg onload='TEST_x()'></svg>", "image/png");
    const res = await app.inject({ method: "GET", url: `/api/storage/${up.json().cid}` });
    expect(res.headers["content-type"]).toBe("application/octet-stream");
  });

  it("a real image and plain text keep their type", async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
    const img = await upload(png, "image/png");
    const imgRes = await app.inject({ method: "GET", url: `/api/storage/${img.json().cid}` });
    expect(imgRes.headers["content-type"]).toBe("image/png");
    expect(imgRes.headers["content-disposition"]).toBeUndefined();
    const txt = await upload("TEST plain words", "application/octet-stream");
    const txtRes = await app.inject({ method: "GET", url: `/api/storage/${txt.json().cid}` });
    expect(txtRes.headers["content-type"]).toBe("text/plain");
  });
});

describe("space has an owner and a limit", () => {
  it("a caller's upload past their share is refused, and another caller still stores", async () => {
    const big = Buffer.alloc(700 * 1024, 7);
    expect((await upload(big, "application/octet-stream")).statusCode).toBe(201);
    const over = await upload(Buffer.alloc(400 * 1024, 8), "application/octet-stream");
    expect(over.statusCode).toBe(507);
    expect(over.json().error).toBe("storage_quota_exceeded");
    expect((await upload(Buffer.alloc(400 * 1024, 9), "application/octet-stream", STRANGER)).statusCode).toBe(201);
  });

  it("a key that only names a wallet uses its own share, never that wallet's", async () => {
    const named = await app.inject({
      method: "POST",
      url: "/api/storage",
      headers: { "content-type": "application/octet-stream", "x-test-key": "TEST_key_names_owner", "x-test-named": OWNER },
      payload: Buffer.alloc(700 * 1024, 11),
    });
    expect(named.statusCode).toBe(201);
    expect((await upload(Buffer.alloc(700 * 1024, 12), "application/octet-stream")).statusCode).toBe(201);
    const again = await app.inject({
      method: "POST",
      url: "/api/storage",
      headers: { "content-type": "application/octet-stream", "x-test-key": "TEST_key_names_owner", "x-test-named": STRANGER },
      payload: Buffer.alloc(400 * 1024, 13),
    });
    expect(again.statusCode).toBe(507);
    expect(again.json().error).toBe("storage_quota_exceeded");
  });

  it("the total is bounded for all callers together", async () => {
    process.env.PCC_STORAGE_QUOTA_TOTAL_MB = "1";
    expect((await upload(Buffer.alloc(700 * 1024, 1), "application/octet-stream")).statusCode).toBe(201);
    const full = await upload(Buffer.alloc(400 * 1024, 2), "application/octet-stream", STRANGER);
    expect(full.statusCode).toBe(507);
    expect(full.json().error).toBe("storage_space_full");
  });

  it("deleting a file does not give its bytes back, since they stay stored, and the answer says so", async () => {
    const up = await upload(Buffer.alloc(700 * 1024, 3), "application/octet-stream");
    const del = await app.inject({ method: "DELETE", url: `/api/storage/${up.json().cid}` });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ status: "soft_deleted", bytes_still_stored: 700 * 1024, allowance_returned: false });
    expect(del.json().message).toMatch(/still count toward/);
    expect((await upload(Buffer.alloc(400 * 1024, 4), "application/octet-stream")).statusCode).toBe(507);
  });

  it("re-uploading bytes already stored takes no new space", async () => {
    const bytes = Buffer.alloc(700 * 1024, 5);
    expect((await upload(bytes, "application/octet-stream")).statusCode).toBe(201);
    const again = await upload(bytes, "application/octet-stream");
    expect(again.statusCode).toBe(200);
    expect(again.json().idempotent).toBe(true);
  });

  it("a missing space setting refuses by name and stores nothing", async () => {
    delete process.env.PCC_STORAGE_QUOTA_TOTAL_MB;
    const res = await upload("TEST bytes", "application/octet-stream");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "storage_space_not_configured", missing: ["PCC_STORAGE_QUOTA_TOTAL_MB"] });
    const rows = getStore().db.all(sql`SELECT cid FROM storage_blobs`);
    expect(rows).toHaveLength(0);
  });

  it("two uploads that arrive together cannot both take the last bytes of a share", () => {
    const limits = { ok: true as const, perCallerBytes: 100, totalBytes: 1000 };
    const first = reserveStorageSpace("TEST_owner", 60, { owner: 0, total: 0 }, limits);
    const second = reserveStorageSpace("TEST_owner", 60, { owner: 0, total: 0 }, limits);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (first.ok) first.release();
    expect(reserveStorageSpace("TEST_owner", 60, { owner: 0, total: 0 }, limits).ok).toBe(true);
  });

  it("the in-memory backend never holds more than the total", async () => {
    const mem = new StorachaBlobBackend({ mock: true, maxBytes: 10 });
    await mem.put(new Uint8Array(8).fill(1));
    await expect(mem.put(new Uint8Array(8).fill(2))).rejects.toThrow("storage_space_full");
    await mem.put(new Uint8Array(8).fill(1));
  });
});

describe("every route, as a stranger and as nobody", () => {
  it("nobody signed in is refused upload, private read, metadata and delete", async () => {
    const cid = (await upload("TEST private", "application/octet-stream")).json().cid;
    mockSession.mockReturnValue(null);
    expect((await upload("TEST anon", "application/octet-stream", null)).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/api/storage/${cid}` })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/api/storage/${cid}/meta` })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: `/api/storage/${cid}` })).statusCode).toBe(401);
  });

  it("a stranger's delete gets the not-found answer, and the file stays", async () => {
    const cid = (await upload("TEST owned", "application/octet-stream")).json().cid;
    mockSession.mockReturnValue({ address: STRANGER });
    const del = await app.inject({ method: "DELETE", url: `/api/storage/${cid}` });
    const absent = await app.inject({ method: "DELETE", url: `/api/storage/${ABSENT_CID}` });
    expect(del.statusCode).toBe(absent.statusCode);
    expect(del.json()).toEqual(absent.json());
    mockSession.mockReturnValue({ address: OWNER });
    expect((await app.inject({ method: "GET", url: `/api/storage/${cid}` })).statusCode).toBe(200);
  });

  it("a stranger cannot tell a removed file from one never stored", async () => {
    const cid = (await upload("TEST removed", "application/octet-stream")).json().cid;
    expect((await app.inject({ method: "DELETE", url: `/api/storage/${cid}` })).statusCode).toBe(200);
    mockSession.mockReturnValue({ address: STRANGER });
    const del = await app.inject({ method: "DELETE", url: `/api/storage/${cid}` });
    const absent = await app.inject({ method: "DELETE", url: `/api/storage/${ABSENT_CID}` });
    expect(del.statusCode).toBe(absent.statusCode);
    expect(del.json()).toEqual(absent.json());
    mockSession.mockReturnValue({ address: OWNER });
    expect((await app.inject({ method: "DELETE", url: `/api/storage/${cid}` })).statusCode).toBe(410);
  });
});
