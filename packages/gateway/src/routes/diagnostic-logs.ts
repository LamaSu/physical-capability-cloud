/**
 * Diagnostic log collection endpoints.
 *
 * Operators upload encrypted diagnostic bundles via pcc-node.
 * Admin retrieves and decrypts them using the retrieval code
 * the operator shares.
 *
 *   POST /api/operator/diagnostics       — upload encrypted diagnostic bundle
 *   GET  /api/operator/diagnostics       — list recent diagnostic uploads (admin)
 *   GET  /api/operator/diagnostics/:id   — get a specific upload by ID
 *   POST /api/operator/diagnostics/decrypt — decrypt a bundle with retrieval code
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { v4 as uuidv4 } from "uuid";
import { offerCaller } from "../services/job-offer-event-rules.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { authorityOf, refuseKernelAction } from "../auth/kernel-authority.js";

// In-memory store (backed by audit log for persistence across restarts).
// For a production system you'd use the DB, but this keeps it simple
// and avoids schema migrations.
interface DiagnosticUpload {
  id: string;
  kernelId: string;
  encrypted: {
    ciphertext_b64: string;
    iv_b64: string;
    salt_b64: string;
    tag_b64: string;
  };
  bundleHash: string;
  bundleSize: number;
  logLineCount: number;
  systemPlatform: string;
  collectedAt: string;
  uploadedAt: string;
  expiresAt: string;
  ip: string;
  /** The proven identity that uploaded it (a wallet, or an API key record); never from the body. */
  owner: string;
  /** Wrong retrieval codes tried so far. */
  failedDecrypts: number;
}

// At most 100 diagnostic uploads are held in memory for all owners together.
const MAX_UPLOADS = 100;
const EXPIRY_HOURS = 72; // bundles expire after 72 hours
const uploads: DiagnosticUpload[] = [];

/** Settings that bound each owner's places and the retrieval-code guesses per bundle. */
export const DIAGNOSTIC_ENV = {
  perOwner: "PCC_DIAGNOSTIC_BUNDLES_PER_OWNER",
  decryptAttempts: "PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS",
} as const;

/** The names of the diagnostic settings that are missing, whose routes answer 503 (diagnostic_setting_missing). */
export function missingDiagnosticSettings(): string[] {
  return Object.values(DIAGNOSTIC_ENV).filter((name) => positiveSetting(name) === null);
}

function positiveSetting(name: string): number | null {
  const raw = process.env[name];
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const settingMissing = (name: string) => ({
  error: "diagnostic_setting_missing",
  message: `This server holds no diagnostic bundles until ${name} is set.`,
  missing: [name],
});

/** The caller's proven identity: a proven wallet, or its API key record. Null for nobody. */
function ownerOf(req: FastifyRequest): string | null {
  return offerCaller(req as unknown as { provenWallet?: unknown; provenWalletVia?: unknown; apiKeyId?: unknown })?.identity ?? null;
}

const NOT_FOUND = { error: "diagnostic upload not found or expired" };

/** The upload with this id, when this caller is its owner or the admin. */
function uploadFor(req: FastifyRequest, id: string): DiagnosticUpload | undefined {
  const upload = uploads.find((u) => u.id === id);
  if (!upload) return undefined;
  return isAdminCaller(req) || upload.owner === ownerOf(req) ? upload : undefined;
}

function pruneExpired(): void {
  const now = Date.now();
  let i = 0;
  while (i < uploads.length) {
    if (new Date(uploads[i].expiresAt).getTime() < now) {
      uploads.splice(i, 1);
    } else {
      i++;
    }
  }
}

export async function diagnosticLogRoutes(app: FastifyInstance) {
  /**
   * POST /api/operator/diagnostics
   *
   * Receive an encrypted diagnostic bundle from an operator node.
   * The bundle is encrypted client-side with the retrieval code as
   * the passphrase — the gateway never sees the plaintext.
   *
   * Body: {
   *   kernelId: string,
   *   encrypted: { ciphertext_b64, iv_b64, salt_b64, tag_b64 },
   *   bundleHash: string,
   *   bundleSize: number,
   *   logLineCount: number,
   *   systemPlatform: string,
   *   collectedAt: string,
   * }
   */
  app.post<{
    Body: {
      kernelId?: string;
      encrypted?: Record<string, string>;
      bundleHash?: string;
      bundleSize?: number;
      logLineCount?: number;
      systemPlatform?: string;
      collectedAt?: string;
    };
  }>("/api/operator/diagnostics", async (req, reply) => {
    const {
      kernelId,
      encrypted,
      bundleHash,
      bundleSize,
      logLineCount,
      systemPlatform,
      collectedAt,
    } = req.body ?? {};

    const owner = ownerOf(req);
    if (owner === null) {
      return reply.code(401).send({ error: "authentication_required", message: "Uploading a diagnostic bundle needs an API key or a signed-in wallet." });
    }
    const perOwner = positiveSetting(DIAGNOSTIC_ENV.perOwner);
    if (perOwner === null) return reply.code(503).send(settingMissing(DIAGNOSTIC_ENV.perOwner));

    // A bundle that names a registered kernel is filed under that kernel, so it needs the kernel's
    // operator ("operate": its own key, its proven wallet, or the admin). A bundle naming no kernel,
    // or one not registered yet (a node whose setup has not finished), is filed as "unknown".
    let filedKernel = "unknown";
    if (kernelId !== undefined && kernelId !== "unknown") {
      const refusal = refuseKernelAction(req, authorityOf(req), String(kernelId), "operate");
      if (refusal === null) filedKernel = String(kernelId);
      else if (refusal.status !== 404) return reply.code(refusal.status).send(refusal.body);
    }

    if (!encrypted?.ciphertext_b64) {
      return reply.code(400).send({ error: "encrypted payload required" });
    }

    // Validate encrypted payload has all required fields
    for (const field of ["ciphertext_b64", "iv_b64", "salt_b64", "tag_b64"]) {
      if (!encrypted[field]) {
        return reply.code(400).send({ error: `encrypted.${field} required` });
      }
    }

    // Size guard — reject bundles over 5MB encrypted
    const payloadSize = encrypted.ciphertext_b64.length;
    if (payloadSize > 5 * 1024 * 1024) {
      return reply.code(413).send({
        error: "diagnostic bundle too large",
        maxSize: "5MB",
      });
    }

    pruneExpired();

    // Each owner has places of their own: an owner at their share, or at a full store, gives up
    // their own oldest bundle. Nobody's upload ever removes another owner's bundle.
    const mine = uploads.filter((u) => u.owner === owner);
    if (mine.length >= perOwner || uploads.length >= MAX_UPLOADS) {
      if (mine.length === 0) {
        return reply.code(507).send({ error: "diagnostic_space_full", message: "The diagnostic store is full. Try again after older bundles expire." });
      }
      uploads.splice(uploads.indexOf(mine[0]!), 1);
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + EXPIRY_HOURS * 60 * 60 * 1000);
    const uploadId = `diag-${uuidv4().slice(0, 8)}`;

    const upload: DiagnosticUpload = {
      id: uploadId,
      kernelId: filedKernel,
      encrypted: encrypted as DiagnosticUpload["encrypted"],
      bundleHash: bundleHash ?? "",
      bundleSize: bundleSize ?? 0,
      logLineCount: logLineCount ?? 0,
      systemPlatform: systemPlatform ?? "unknown",
      collectedAt: collectedAt ?? now.toISOString(),
      uploadedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      ip: req.ip,
      owner,
      failedDecrypts: 0,
    };

    uploads.push(upload);

    app.log.info(
      `diagnostic-logs: received bundle ${uploadId} from kernel ${filedKernel} ` +
      `(${bundleSize ?? 0} bytes, ${logLineCount ?? 0} lines)`
    );

    return {
      uploadId,
      expiresAt: expiresAt.toISOString(),
      message: "Diagnostic bundle received. Share the retrieval code with support.",
    };
  });

  /**
   * GET /api/operator/diagnostics
   *
   * List recent diagnostic uploads (metadata only, no encrypted payloads).
   * Intended for admin/support use.
   */
  app.get("/api/operator/diagnostics", async (req, _reply) => {
    pruneExpired();

    // The admin lists every upload; any other caller lists only the uploads it owns.
    const isAdmin = isAdminCaller(req);
    const owner = ownerOf(req);
    const filtered = isAdmin ? uploads : uploads.filter((u) => owner !== null && u.owner === owner);

    return {
      uploads: filtered.map((u) => ({
        id: u.id,
        kernelId: u.kernelId,
        bundleHash: u.bundleHash,
        bundleSize: u.bundleSize,
        logLineCount: u.logLineCount,
        systemPlatform: u.systemPlatform,
        collectedAt: u.collectedAt,
        uploadedAt: u.uploadedAt,
        expiresAt: u.expiresAt,
        // Strip IP for non-admin callers
        ...(isAdmin ? { ip: u.ip } : {}),
      })),
      total: filtered.length,
      scoped: !isAdmin,
    };
  });

  /**
   * GET /api/operator/diagnostics/:id
   *
   * Get a specific diagnostic upload by ID.
   * Returns the full encrypted payload for decryption.
   */
  app.get<{
    Params: { id: string };
  }>("/api/operator/diagnostics/:id", async (req, reply) => {
    pruneExpired();

    const upload = uploadFor(req, req.params.id);
    if (!upload) return reply.code(404).send(NOT_FOUND);

    return {
      id: upload.id,
      kernelId: upload.kernelId,
      encrypted: upload.encrypted,
      bundleHash: upload.bundleHash,
      bundleSize: upload.bundleSize,
      logLineCount: upload.logLineCount,
      systemPlatform: upload.systemPlatform,
      collectedAt: upload.collectedAt,
      uploadedAt: upload.uploadedAt,
      expiresAt: upload.expiresAt,
    };
  });

  /**
   * POST /api/operator/diagnostics/decrypt
   *
   * Server-side decryption of a diagnostic bundle.
   * Uses the retrieval code the operator shared.
   *
   * Body: { uploadId: string, retrievalCode: string }
   *
   * This endpoint performs decryption on the server so you don't need
   * Python/crypto locally. The retrieval code is NOT stored.
   */
  app.post<{
    Body: { uploadId?: string; retrievalCode?: string };
  }>("/api/operator/diagnostics/decrypt", async (req, reply) => {
    const { uploadId, retrievalCode } = req.body ?? {};

    if (!uploadId || !retrievalCode) {
      return reply.code(400).send({ error: "uploadId and retrievalCode required" });
    }

    pruneExpired();

    const upload = uploadFor(req, uploadId);
    if (!upload) return reply.code(404).send(NOT_FOUND);

    // Wrong codes are counted per bundle; past the setting the bundle takes no more guesses.
    const attempts = positiveSetting(DIAGNOSTIC_ENV.decryptAttempts);
    if (attempts === null) return reply.code(503).send(settingMissing(DIAGNOSTIC_ENV.decryptAttempts));
    if (upload.failedDecrypts >= attempts) {
      return reply.code(429).send({ error: "retrieval_code_attempts_used", message: "This bundle takes no more retrieval-code attempts." });
    }
    // The attempt is taken before the key is derived, so guesses sent together all count; a
    // right code gives it back.
    upload.failedDecrypts += 1;
    const refuseWrongCode = () => {
      return reply.code(403).send({
        error: "invalid_retrieval_code",
        message: "The retrieval code is incorrect or the bundle is corrupted.",
      });
    };

    try {
      const crypto = await import("node:crypto");

      const salt = Buffer.from(upload.encrypted.salt_b64, "base64");
      const iv = Buffer.from(upload.encrypted.iv_b64, "base64");
      const ciphertext = Buffer.from(upload.encrypted.ciphertext_b64, "base64");
      const tag = Buffer.from(upload.encrypted.tag_b64, "base64");

      // Derive key with PBKDF2 (must match Python side: sha256, 100k iterations)
      const key = await new Promise<Buffer>((resolve, reject) =>
        crypto.pbkdf2(retrievalCode, salt, 100_000, 32, "sha256", (err, derived) => (err ? reject(err) : resolve(derived))),
      );

      // Try AES-256-GCM first (matches Python `cryptography` path)
      try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]);
        const bundle = JSON.parse(decrypted.toString("utf-8"));
        upload.failedDecrypts -= 1;
        return { decrypted: true, bundle };
      } catch {
        // Try HMAC-XOR fallback (matches Python stdlib path)
        const expectedTag = crypto
          .createHmac("sha256", key)
          .update(ciphertext)
          .digest()
          .subarray(0, 16);

        if (tag.length !== expectedTag.length || !crypto.timingSafeEqual(tag, expectedTag)) {
          return refuseWrongCode();
        }

        // XOR stream decryption
        let stream = Buffer.alloc(0);
        let counter = 0;
        while (stream.length < ciphertext.length) {
          const counterBuf = Buffer.alloc(4);
          counterBuf.writeUInt32BE(counter);
          const block = crypto
            .createHmac("sha256", key)
            .update(Buffer.concat([iv, counterBuf]))
            .digest();
          stream = Buffer.concat([stream, block]);
          counter++;
        }

        const plaintext = Buffer.alloc(ciphertext.length);
        for (let i = 0; i < ciphertext.length; i++) {
          plaintext[i] = ciphertext[i] ^ stream[i];
        }

        const bundle = JSON.parse(plaintext.toString("utf-8"));
        upload.failedDecrypts -= 1;
        return { decrypted: true, bundle };
      }
    } catch {
      return reply.code(403).send({
        error: "decryption_failed",
        message: "Invalid retrieval code or corrupted bundle.",
      });
    }
  });
}

/** Empty the in-memory store. Test helper. */
export function _clearDiagnosticUploadsForTests(): void {
  uploads.length = 0;
}
