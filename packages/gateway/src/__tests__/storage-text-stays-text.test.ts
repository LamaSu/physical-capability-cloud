/**
 * A stored note stays text: valid UTF-8 without control characters (but tab and line ends) is served as text
 * from one byte on, in any language. What is uncertain stays a download, and what is served as a page or a
 * picture does not grow.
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
import { _resetForTests, LocalBlobBackend, detectMediaType } from "../services/cid-blob-storage.js";
import { resolveSession } from "../auth/siwe-auth.js";

const mockSession = resolveSession as ReturnType<typeof vi.fn>;
const OWNER = "0x00000000000000000000000000000000000000a1";

let app: FastifyInstance;
let tmpDir: string;
let backend: LocalBlobBackend;

async function storeAndFetch(payload: Buffer | string, contentType = "application/octet-stream") {
  mockSession.mockReturnValue({ address: OWNER });
  const up = await app.inject({ method: "POST", url: "/api/storage", headers: { "content-type": contentType }, payload });
  expect(up.statusCode).toBe(201);
  return app.inject({ method: "GET", url: `/api/storage/${up.json().cid}` });
}

/**
 * A file recorded with a text type. Uploads declared as text or JSON are read by the server's own body parsers
 * and refused as not binary, so such a row comes from the server itself (as the evidence archive writes one).
 */
async function recordAndFetch(payload: Buffer | string, mediaType: string) {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const meta = await backend.put(new Uint8Array(bytes), { mediaType });
  getStore().db.run(sql`INSERT INTO storage_blobs (cid, size_bytes, media_type, backend, uploaded_by, created_at)
    VALUES (${meta.cid}, ${bytes.length}, ${mediaType}, ${"local"}, ${OWNER}, ${new Date().toISOString()})`);
  mockSession.mockReturnValue({ address: OWNER });
  return app.inject({ method: "GET", url: `/api/storage/${meta.cid}` });
}

function expectProtected(res: { headers: Record<string, unknown> }) {
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  initStore({ seed: false });
  tmpDir = mkdtempSync(path.join(tmpdir(), "pcc-blob-text-"));
  backend = new LocalBlobBackend(tmpDir);
  _resetForTests(backend);
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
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

describe("text stays text", () => {
  it("a two-letter note is text", async () => {
    const res = await storeAndFetch("OK");
    expect(res.headers["content-type"]).toBe("text/plain");
    expect(res.headers["content-disposition"]).toBeUndefined();
    expectProtected(res);
    expect(detectMediaType(new TextEncoder().encode("K"))).toBe("text/plain");
  });

  it("a note with a degree sign and Chinese letters is text", async () => {
    const res = await storeAndFetch(Buffer.from("Temperature 21°C, 温度", "utf8"));
    expect(res.headers["content-type"]).toBe("text/plain");
    expect(res.headers["content-disposition"]).toBeUndefined();
  });

  it("JSON with umlauts keeps its type", async () => {
    const res = await recordAndFetch('{"TEST_ort":"Müllerstraße","TEST_note":"größer"}', "application/json");
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.headers["content-disposition"]).toBeUndefined();
  });

  it("a head that ends inside a sign is still text when the file goes on", async () => {
    // 62 ASCII bytes, then a three-byte sign: the 64-byte head cuts it after its second byte.
    const file = Buffer.from("T".repeat(62) + "温度 TEST after the head", "utf8");
    expect(file.length).toBeGreaterThan(64);
    const res = await storeAndFetch(file);
    expect(res.headers["content-type"]).toBe("text/plain");
    expect(detectMediaType(file.subarray(0, 64), file.length)).toBe("text/plain");
  });

  it("a file that ends inside a sign is broken UTF-8 and a download", async () => {
    const whole = Buffer.from("TEST 温", "utf8").subarray(0, 7);
    expect(detectMediaType(whole)).toBe("application/octet-stream");
    const res = await storeAndFetch(whole);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(res.headers["content-disposition"]).toBe("attachment");
  });

  it("broken UTF-8 is a download", async () => {
    const res = await storeAndFetch(Buffer.from([0x54, 0x45, 0x53, 0x54, 0xc3, 0x28, 0x20, 0x6f, 0x6b]));
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(res.headers["content-disposition"]).toBe("attachment");
  });

  it("a file with a zero byte is a download, also when declared as text", async () => {
    const zero = Buffer.from("TEST\u0000words", "utf8");
    const res = await storeAndFetch(zero);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(res.headers["content-disposition"]).toBe("attachment");
    const declared = await recordAndFetch("TEST\u0000other", "text/plain");
    expect(declared.headers["content-type"]).toBe("application/octet-stream");
  });

  it("a page declared as text is served as plain text under the same protective headers", async () => {
    const res = await recordAndFetch("<html><script>TEST_page()</script></html>", "text/plain");
    expect(res.headers["content-type"]).toBe("text/plain");
    expectProtected(res);
  });

  it("three bytes that begin a picture are no picture", () => {
    expect(detectMediaType(new Uint8Array([0xff, 0xd8, 0xff]))).toBe("application/octet-stream");
  });
});
