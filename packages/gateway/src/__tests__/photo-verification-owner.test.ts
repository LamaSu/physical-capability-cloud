/**
 * Stored photo records belong to the caller that stored them: found by their whole id, by that
 * caller only; anyone else gets the answer a missing id gets. The store is bounded in entries,
 * bytes and time, and keeps only the documented capture fields.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { actAsJobParty } from "./helpers/job-read-party.js";

vi.setConfig({ testTimeout: 60_000 });

const OWNER = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x9999999999999999999999999999999999999999";

let app: FastifyInstance;
let photos: typeof import("../routes/photo-verification.js");

const as = (wallet: string) => ({ "x-test-principal": wallet });
const image = (tag: string) => Buffer.from(`TEST_image_${tag}`).toString("base64");
const upload = (headers: Record<string, string>, imageBase64: string, metadata?: unknown) =>
  app.inject({ method: "POST", url: "/api/photo/upload", headers, payload: { imageBase64, ...(metadata ? { metadata } : {}) } });
const read = (headers: Record<string, string>, cid: string) =>
  app.inject({ method: "GET", url: `/api/photo/${encodeURIComponent(cid)}`, headers });

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  const db = await import("../db.js");
  db.initStore({ seed: false });
  photos = await import("../routes/photo-verification.js");
  app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
  actAsJobParty(app, null);
  await app.register(photos.photoVerificationRoutes);
  await app.ready();
});
beforeEach(() => photos.__resetPhotoStoreForTest());
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await app?.close(); });

describe("a stored photo record", () => {
  it("is read by its whole id, by the caller that stored it only", async () => {
    const stored = await upload(as(OWNER), image("a"), { deviceId: "TEST_device", expectedLocation: { lat: 1, lng: 2, radiusM: 3 } });
    expect(stored.statusCode, stored.body).toBe(200);
    const cid: string = stored.json().cid;
    const mine = await read(as(OWNER), cid);
    expect(mine.statusCode).toBe(200);
    expect(mine.json().photo.metadata).toEqual({ deviceId: "TEST_device", expectedLocation: { lat: 1, lng: 2, radiusM: 3 } });

    const missing = await read(as(STRANGER), "photo:TEST_missing");
    for (const response of [await read(as(STRANGER), cid), await read({}, cid)]) {
      expect(response.statusCode).toBe(404);
      expect(Object.keys(response.json())).toEqual(Object.keys(missing.json()));
      expect(response.json().error).toBe("not_found");
    }
    // A part of the id finds nothing, not even for its owner.
    for (const part of [cid.slice(-1), cid.slice(-6), cid.slice(0, -1), "photo:"]) {
      expect((await read(as(OWNER), part)).statusCode).toBe(404);
    }
    expect((await app.inject({ method: "GET", url: "/api/photo/%E0%A4%A", headers: as(OWNER) })).statusCode).not.toBe(500);
  });

  it("is refused to nobody signed in, and stores only the documented capture fields", async () => {
    const nobody = await upload({}, image("b"));
    expect(nobody.statusCode).toBe(401);
    const stored = await upload(as(OWNER), image("c"), { deviceId: "TEST_d", extra: "e".repeat(500_000), maxAgeSeconds: 60 });
    expect(stored.statusCode).toBe(200);
    const record = (await read(as(OWNER), stored.json().cid)).json().photo;
    expect(record.metadata).toEqual({ deviceId: "TEST_d", maxAgeSeconds: 60 });
    expect(photos.__photoStoreSizeForTest().bytes).toBeLessThan(10_000);
  });

  it("refuses one record past its byte limit", async () => {
    const res = await upload(as(OWNER), image("d"), { deviceId: "d".repeat(photos.PHOTO_RECORD_MAX_BYTES) });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe("photo_record_too_large");
    expect(photos.__photoStoreSizeForTest().entries).toBe(0);
  });

  it("keeps the store within its entries and bytes, and one owner within a quarter of it", async () => {
    const owners = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444", "0x5555555555555555555555555555555555555555"];
    const firstOwnerCids: string[] = [];
    for (let i = 0; i < 1_100; i++) {
      const owner = i < 400 ? owners[0] : owners[1 + (i % 4)];
      const res = await upload(as(owner), image(`bulk_${i}`), { deviceId: "x".repeat(10_000) });
      expect(res.statusCode).toBe(200);
      if (i < 400) firstOwnerCids.push(res.json().cid);
    }
    let size = photos.__photoStoreSizeForTest();
    expect(size.entries).toBeLessThanOrEqual(photos.PHOTO_STORE_MAX_ENTRIES);
    expect(size.bytes).toBeLessThanOrEqual(photos.PHOTO_STORE_MAX_BYTES);
    // The first owner kept at most a quarter of the store; its oldest records went first.
    let kept = 0;
    for (const cid of firstOwnerCids) if ((await read(as(owners[0]), cid)).statusCode === 200) kept++;
    expect(kept).toBeLessThanOrEqual(photos.PHOTO_STORE_MAX_ENTRIES / 4);
    expect((await read(as(owners[0]), firstOwnerCids[0])).statusCode).toBe(404);
    expect((await read(as(owners[0]), firstOwnerCids[399])).statusCode).toBe(200);
    // Past the entry limit the oldest records of all go first.
    for (let i = 0; i < 300; i++) expect((await upload(as(owners[1]), image(`more_${i}`))).statusCode).toBe(200);
    size = photos.__photoStoreSizeForTest();
    expect(size.entries).toBe(photos.PHOTO_STORE_MAX_ENTRIES);
    expect(size.bytes).toBeLessThanOrEqual(photos.PHOTO_STORE_MAX_BYTES);
  });

  it("keeps the store within its bytes with large records", async () => {
    const owners = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444"];
    for (let i = 0; i < 140; i++) {
      expect((await upload(as(owners[i % 4]), image(`large_${i}`), { deviceId: "y".repeat(240_000) })).statusCode).toBe(200);
    }
    const size = photos.__photoStoreSizeForTest();
    expect(size.bytes).toBeLessThanOrEqual(photos.PHOTO_STORE_MAX_BYTES);
    expect(size.bytes).toBeGreaterThan(photos.PHOTO_STORE_MAX_BYTES - 2 * photos.PHOTO_RECORD_MAX_BYTES);
    expect(size.entries).toBeLessThan(140);
  });

  it("forgets a record after its time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.UTC(2026, 11, 1);
    vi.setSystemTime(t0);
    const cid = (await upload(as(OWNER), image("e"))).json().cid;
    vi.setSystemTime(t0 + photos.PHOTO_STORE_TTL_MS);
    expect((await read(as(OWNER), cid)).statusCode).toBe(200);
    vi.setSystemTime(t0 + photos.PHOTO_STORE_TTL_MS + 1);
    expect((await read(as(OWNER), cid)).statusCode).toBe(404);
    expect(photos.__photoStoreSizeForTest()).toEqual({ entries: 0, bytes: 0 });
  });
});

describe("a stranger and nobody signed in on the photo routes", () => {
  it("walks upload, compare and read", async () => {
    const cid = (await upload(as(OWNER), image("walk"))).json().cid;
    const img = image("cmp");
    for (const who of [as(STRANGER), {}]) {
      expect((await read(who, cid)).statusCode).toBe(404);
      // Without an image-model key the comparison is local and holds no record.
      const compared = await app.inject({ method: "POST", url: "/api/photo/compare", headers: who, payload: { capturedImageBase64: img, referenceImageBase64: img } });
      expect(compared.statusCode).not.toBe(429);
      expect(JSON.stringify(compared.json())).not.toContain(cid);
    }
    expect((await upload(as(STRANGER), image("walk"))).statusCode).toBe(200);
    expect((await upload({}, image("walk"))).statusCode).toBe(401);
    // The stranger's own copy of the same image is the stranger's; the owner's stays the owner's.
    expect((await read(as(OWNER), cid)).statusCode).toBe(200);
    expect((await read(as(STRANGER), cid)).statusCode).toBe(200);
  });
});
