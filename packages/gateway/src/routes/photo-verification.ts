/**
 * Photo verification routes.
 *
 * POST /api/photo/upload   — accept base64-encoded image + metadata, run
 *                            PhotoCaptureService, return hash/cid/antiSpoofScore/exif
 * POST /api/photo/compare  — accept two base64 images, run GeminiComparisonService,
 *                            return ComparisonResult
 * GET  /api/photo/:cid     — return photo metadata the caller stored (or 404)
 *
 * A stored record belongs to the caller that stored it, as proven (paidCallCallerOf:
 * the admin, a proven wallet, an API key record, a wallet session). It is found by its
 * whole id and only by that caller; anyone else gets the 404 a missing id gets. The store
 * keeps at most PHOTO_STORE_MAX_ENTRIES records and PHOTO_STORE_MAX_BYTES, each for at
 * most PHOTO_STORE_TTL_MS, and one record is at most PHOTO_RECORD_MAX_BYTES. A comparison
 * that calls the image model is counted first in the shared paid-call budget.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { PhotoCaptureService, GeminiComparisonService } from "@pcc/kernel";
import { authorityOf, isAnonymous } from "../auth/kernel-authority.js";
import { paidCallCallerOf, spendPaidCall } from "../services/paid-call-budget.js";

// ---------------------------------------------------------------------------
// Singletons — created once, shared across all requests
// ---------------------------------------------------------------------------

const photoCaptureService = new PhotoCaptureService(/* no storage — CID via hashing only */);

// ---------------------------------------------------------------------------
// In-memory photo metadata store
// (A lightweight alternative to a full DB table; CID → metadata map)
// ---------------------------------------------------------------------------

interface PhotoMeta {
  imageHash: string;
  cid: string;
  rawSizeBytes: number;
  antiSpoofScore: number;
  antiSpoofChecks: Array<{ check: string; passed: boolean; detail: string }>;
  exif: {
    timestamp?: string;
    gps?: { lat: number; lng: number };
    device?: string;
    make?: string;
    model?: string;
  };
  uploadedAt: string;
  metadata?: Record<string, unknown>;
}

/** Records kept: the tool catalog's entry cap (services/tool-catalog-store.ts). */
export const PHOTO_STORE_MAX_ENTRIES = 1_000;
/** One record's serialized size: the tool catalog's per-entry cap. */
export const PHOTO_RECORD_MAX_BYTES = 256 * 1024;
/** All records together: the capture simulator's artefact cap (routes/capture-sim.ts). */
export const PHOTO_STORE_MAX_BYTES = 32 * 1024 * 1024;
/** How long a record is kept: the wizard session store's time (routes/wizard.ts). */
export const PHOTO_STORE_TTL_MS = 24 * 60 * 60 * 1000;
/** One owner's part of the store: a quarter, as in the paid-call budget. */
const PHOTO_STORE_OWNER_MAX_ENTRIES = PHOTO_STORE_MAX_ENTRIES / 4;

interface StoredPhoto {
  owner: string;
  photo: PhotoMeta;
  bytes: number;
  storedAt: number;
}

/** Keyed by owner and whole id; insertion order is age order. */
const photoStore = new Map<string, StoredPhoto>();
let photoStoreBytes = 0;

const photoKey = (owner: string, cid: string) => `${owner}\u0000${cid}`;

function dropPhoto(key: string): void {
  const entry = photoStore.get(key);
  if (!entry) return;
  photoStoreBytes -= entry.bytes;
  photoStore.delete(key);
}

function prunePhotos(now: number): void {
  for (const [key, entry] of photoStore) {
    if (now - entry.storedAt <= PHOTO_STORE_TTL_MS) break;
    dropPhoto(key);
  }
}

function storePhoto(owner: string, photo: PhotoMeta, bytes: number, now: number): void {
  const key = photoKey(owner, photo.cid);
  dropPhoto(key);
  prunePhotos(now);
  let owned = 0;
  for (const entry of photoStore.values()) if (entry.owner === owner) owned++;
  for (const [k, entry] of photoStore) {
    if (owned < PHOTO_STORE_OWNER_MAX_ENTRIES) break;
    if (entry.owner === owner) {
      dropPhoto(k);
      owned--;
    }
  }
  for (const k of photoStore.keys()) {
    if (photoStore.size < PHOTO_STORE_MAX_ENTRIES && photoStoreBytes + bytes <= PHOTO_STORE_MAX_BYTES) break;
    dropPhoto(k);
  }
  photoStore.set(key, { owner, photo, bytes, storedAt: now });
  photoStoreBytes += bytes;
}

/** The owner a record is stored for and read by: what the caller proved, or null. */
function photoOwnerOf(req: FastifyRequest): string | null {
  return isAnonymous(authorityOf(req)) ? null : paidCallCallerOf(req);
}

/** What the store holds now, for tests. */
export function __photoStoreSizeForTest(): { entries: number; bytes: number } {
  return { entries: photoStore.size, bytes: photoStoreBytes };
}

/** Test hook: empties the store. */
export function __resetPhotoStoreForTest(): void {
  photoStore.clear();
  photoStoreBytes = 0;
}

/** Only the documented capture fields are kept from the caller's metadata. */
function captureMetadataOf(raw: unknown): {
  deviceId?: string;
  expectedLocation?: { lat: number; lng: number; radiusM: number };
  maxAgeSeconds?: number;
} {
  if (!raw || typeof raw !== "object") return {};
  const m = raw as Record<string, unknown>;
  const out: ReturnType<typeof captureMetadataOf> = {};
  if (typeof m.deviceId === "string") out.deviceId = m.deviceId;
  const loc = m.expectedLocation as Record<string, unknown> | undefined;
  if (loc && typeof loc === "object" && [loc.lat, loc.lng, loc.radiusM].every((v) => typeof v === "number" && Number.isFinite(v))) {
    out.expectedLocation = { lat: loc.lat as number, lng: loc.lng as number, radiusM: loc.radiusM as number };
  }
  if (typeof m.maxAgeSeconds === "number" && Number.isFinite(m.maxAgeSeconds)) out.maxAgeSeconds = m.maxAgeSeconds;
  return out;
}

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export async function photoVerificationRoutes(app: FastifyInstance) {
  /**
   * POST /api/photo/upload
   *
   * Body (JSON):
   *   {
   *     imageBase64: string,          // base64-encoded image bytes (JPEG or PNG)
   *     metadata?: {                  // optional capture metadata
   *       deviceId?: string,
   *       expectedLocation?: { lat: number, lng: number, radiusM: number },
   *       maxAgeSeconds?: number,
   *     }
   *   }
   *
   * Response:
   *   { imageHash, cid, antiSpoofScore, exif, rawSizeBytes }
   */
  app.post<{
    Body: {
      imageBase64: string;
      metadata?: {
        deviceId?: string;
        expectedLocation?: { lat: number; lng: number; radiusM: number };
        maxAgeSeconds?: number;
      };
    };
  }>("/api/photo/upload", async (req, reply) => {
    const body = req.body as {
      imageBase64?: string;
      metadata?: Record<string, unknown>;
    };

    const owner = photoOwnerOf(req);
    if (owner === null) {
      return reply.code(401).send({ error: "unauthenticated", message: "Sign in or send an API key to store a photo." });
    }

    if (!body.imageBase64 || typeof body.imageBase64 !== "string") {
      return reply.code(400).send({
        error: "missing_image",
        message: "Request body must include imageBase64 (base64-encoded image bytes)",
      });
    }

    // Decode base64 → Uint8Array
    let imageBytes: Uint8Array;
    try {
      const buf = Buffer.from(body.imageBase64, "base64");
      imageBytes = new Uint8Array(buf);
    } catch {
      return reply.code(400).send({
        error: "invalid_base64",
        message: "imageBase64 could not be decoded as a base64 string",
      });
    }

    if (imageBytes.length === 0) {
      return reply.code(400).send({
        error: "empty_image",
        message: "Decoded image bytes are empty",
      });
    }

    // Run capture pipeline (hash + EXIF + anti-spoof)
    const meta = captureMetadataOf(body.metadata);

    let result;
    try {
      result = await photoCaptureService.capture(imageBytes, meta ?? {});
    } catch (err) {
      const message = err instanceof Error ? err.message : "Capture failed";
      return reply.code(500).send({ error: "capture_failed", message });
    }

    // Derive CID — prefer storageCid if a storage service is wired in,
    // otherwise use the hash-based identifier produced by the service
    const cid = result.storageCid || `photo:${result.imageHash}`;

    const photoMeta: PhotoMeta = {
      imageHash: result.imageHash,
      cid,
      rawSizeBytes: result.rawSizeBytes,
      antiSpoofScore: result.antiSpoofScore,
      antiSpoofChecks: result.antiSpoofChecks,
      exif: result.exif,
      uploadedAt: new Date().toISOString(),
      metadata: meta,
    };

    const bytes = Buffer.byteLength(JSON.stringify(photoMeta), "utf8");
    if (bytes > PHOTO_RECORD_MAX_BYTES) {
      return reply.code(413).send({
        error: "photo_record_too_large",
        message: `The photo record is ${bytes} bytes; the most one record may hold is ${PHOTO_RECORD_MAX_BYTES}.`,
      });
    }
    storePhoto(owner, photoMeta, bytes, Date.now());

    return {
      imageHash: result.imageHash,
      cid,
      antiSpoofScore: result.antiSpoofScore,
      antiSpoofChecks: result.antiSpoofChecks,
      exif: result.exif,
      rawSizeBytes: result.rawSizeBytes,
    };
  });

  /**
   * POST /api/photo/compare
   *
   * Body (JSON):
   *   {
   *     capturedImageBase64:  string,  // base64-encoded captured image
   *     referenceImageBase64: string,  // base64-encoded reference image/document
   *     context?: string,              // optional context hint for Gemini
   *   }
   *
   * Response: ComparisonResult
   *   { matchScore, verdict, discrepancies, reasoning, modelUsed, tokensUsed }
   */
  app.post<{
    Body: {
      capturedImageBase64: string;
      referenceImageBase64: string;
      context?: string;
    };
  }>("/api/photo/compare", async (req, reply) => {
    const body = req.body as {
      capturedImageBase64?: string;
      referenceImageBase64?: string;
      context?: string;
    };

    if (!body.capturedImageBase64 || typeof body.capturedImageBase64 !== "string") {
      return reply.code(400).send({
        error: "missing_captured_image",
        message: "Request body must include capturedImageBase64",
      });
    }
    if (!body.referenceImageBase64 || typeof body.referenceImageBase64 !== "string") {
      return reply.code(400).send({
        error: "missing_reference_image",
        message: "Request body must include referenceImageBase64",
      });
    }

    let capturedBytes: Uint8Array;
    let referenceBytes: Uint8Array;
    try {
      capturedBytes = new Uint8Array(Buffer.from(body.capturedImageBase64, "base64"));
      referenceBytes = new Uint8Array(Buffer.from(body.referenceImageBase64, "base64"));
    } catch {
      return reply.code(400).send({
        error: "invalid_base64",
        message: "One or both base64 strings could not be decoded",
      });
    }

    if (capturedBytes.length === 0 || referenceBytes.length === 0) {
      return reply.code(400).send({
        error: "empty_image",
        message: "One or both decoded images are empty",
      });
    }

    // With an image-model key the comparison is a paid call, counted before it is made;
    // without one it is the local comparison and costs nothing.
    const geminiService = new GeminiComparisonService(/* reads GEMINI_API_KEY from env */);
    if (process.env.GEMINI_API_KEY && !spendPaidCall(req, reply, "photo_compare")) return reply;

    try {
      const comparison = await geminiService.compare(
        capturedBytes,
        referenceBytes,
        body.context,
      );
      return comparison;
    } catch (err) {
      req.log.error({ err }, "photo comparison failed");
      return reply.code(500).send({ error: "comparison_failed", message: "The comparison failed. Try again shortly." });
    }
  });

  /**
   * GET /api/photo/:cid
   *
   * Returns photo metadata for the given CID (from a previous /api/photo/upload call).
   * Returns 404 if the CID is not found.
   */
  app.get<{ Params: { cid: string } }>("/api/photo/:cid", async (req, reply) => {
    // Fastify has already decoded the path parameter once (colons arrive as ":").
    const cid = req.params.cid;
    const owner = photoOwnerOf(req);
    prunePhotos(Date.now());
    const entry = owner === null ? undefined : photoStore.get(photoKey(owner, cid));
    if (!entry) {
      return reply.code(404).send({ error: "not_found", cid });
    }

    return { photo: entry.photo };
  });
}
