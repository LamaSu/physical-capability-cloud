/**
 * /api/storage — generic CID blob storage routes.
 *
 *   POST   /api/storage           upload bytes, returns CID + metadata
 *   GET    /api/storage/:cid      retrieve blob (auth-gated unless public+offer-linked)
 *   GET    /api/storage/:cid/meta metadata only (no bytes)
 *   DELETE /api/storage/:cid      owner-only soft-delete
 *
 * Substrate primitive for binary artifacts that 6 PCC categories cannot
 * ship without:
 *   - C.4  manufacturing (STL, gcode, photo evidence)
 *   - C.5  lab (raw .d files, instrument outputs)
 *   - C.10 brokerage (booking confirmations)
 *   - C.14 sensory (drone imagery, sensor data)
 *   - C.15 creative (portfolio samples, WIP, final deliverables)
 *   - cross-cutting photo evidence for ANY category
 *
 * The gateway does NOT interpret the bytes. It stores, addresses, and
 * retrieves them. Downstream consumers (e.g. @pcc/evidence-judge VLM)
 * fetch by CID and do interpretation.
 *
 * Upload protocol: raw binary in the request body. Content-Type is the
 * declared media type (auto-detected from magic bytes if absent).
 * Optional label / category / related_offer_id passed via query string.
 *
 * Author: implementer-foxtrot-cid-storage
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { sql } from "@pcc/store";
import { getStore } from "../db.js";
import { requireAuth } from "../auth/require-auth.js";
import {
  getCidBlobStorage,
  isValidCid,
  detectMediaType,
  computeCid,
  reserveStorageSpace,
  servedMediaType,
  storageSpaceLimits,
} from "../services/cid-blob-storage.js";
import { authorityOf } from "../auth/kernel-authority.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { tenantOpts } from "../config/tenant-enforce.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MAX_UPLOAD_MB = 100;
const MAX_UPLOAD_BYTES =
  Number(process.env["STORAGE_MAX_UPLOAD_MB"] ?? DEFAULT_MAX_UPLOAD_MB) * 1024 * 1024;

/**
 * Every stored file is served under this policy: the browser runs nothing in it, loads nothing
 * from it, and treats it as its own unique origin.
 */
const SERVED_FILE_POLICY = "sandbox; default-src 'none'";

// ---------------------------------------------------------------------------
// DB helpers (raw SQL — same pattern as device-relay.ts)
// ---------------------------------------------------------------------------

interface StorageBlobRow {
  cid: string;
  size_bytes: number;
  media_type: string;
  backend: string;
  uploaded_by: string;
  uploaded_by_agent_id: string | null;
  related_offer_id: string | null;
  label: string | null;
  category: string | null;
  public_read: number | null;
  created_at: string;
  deleted_at: string | null;
}

function findBlob(cid: string): StorageBlobRow | undefined {
  const db = getStore().db;
  const rows = db.all(
    sql`SELECT * FROM storage_blobs WHERE cid = ${cid} LIMIT 1`,
  ) as StorageBlobRow[];
  return rows[0];
}

function insertBlobRow(row: Omit<StorageBlobRow, "deleted_at">): void {
  const db = getStore().db;
  db.run(sql`
    INSERT INTO storage_blobs (
      cid, size_bytes, media_type, backend, uploaded_by,
      uploaded_by_agent_id, related_offer_id, label, category, public_read, created_at
    ) VALUES (
      ${row.cid},
      ${row.size_bytes},
      ${row.media_type},
      ${row.backend},
      ${row.uploaded_by},
      ${row.uploaded_by_agent_id},
      ${row.related_offer_id},
      ${row.label},
      ${row.category},
      ${row.public_read ?? 0},
      ${row.created_at}
    )
  `);
}

/** Bytes stored for one owner and in all. Soft-deleted rows count: their bytes stay stored. */
function storedBytes(owner: string): { owner: number; total: number } {
  const db = getStore().db;
  const mine = db.all(sql`SELECT COALESCE(SUM(size_bytes), 0) AS n FROM storage_blobs WHERE uploaded_by = ${owner}`) as Array<{ n: number }>;
  const all = db.all(sql`SELECT COALESCE(SUM(size_bytes), 0) AS n FROM storage_blobs`) as Array<{ n: number }>;
  return { owner: Number(mine[0]?.n ?? 0), total: Number(all[0]?.n ?? 0) };
}

/**
 * May this caller delete a stored file? The admin secret; a wallet the caller proved (a SIWE
 * session or a key minted from one) that is the recorded uploader; or the same API key that
 * uploaded it. An identity a key merely names is not proof.
 */
function mayDeleteBlob(req: FastifyRequest, row: StorageBlobRow): boolean {
  const a = authorityOf(req);
  if (a.admin) return true;
  const recorded = row.uploaded_by.trim().toLowerCase();
  const wallet = (a.provenWallet ?? a.sessionIdentity ?? "").toLowerCase();
  if (wallet !== "" && wallet === recorded) return true;
  return a.apiKeyId !== null && a.apiKeyId !== undefined && row.uploaded_by_agent_id === a.apiKeyId;
}

/** The headers every served stored file carries. */
function servedFileHeaders(reply: FastifyReply, type: string): FastifyReply {
  reply
    .header("Content-Type", type)
    .header("X-Content-Type-Options", "nosniff")
    .header("Content-Security-Policy", SERVED_FILE_POLICY);
  if (type === "application/octet-stream") reply.header("Content-Disposition", "attachment");
  return reply;
}

function softDeleteBlob(cid: string, when: string): void {
  const db = getStore().db;
  db.run(sql`UPDATE storage_blobs SET deleted_at = ${when} WHERE cid = ${cid}`);
}

/**
 * The owner whose share an upload uses, from what the caller proved: a proven wallet, a signed-in
 * session's wallet, or else the API key itself ("key:" and its record id). The identity a key only
 * names never decides, so a key that names somebody's wallet uses its own share.
 */
function spaceOwner(req: FastifyRequest): string | null {
  const a = authorityOf(req);
  if (a.provenWallet) return a.provenWallet.toLowerCase();
  if (a.sessionIdentity) return a.sessionIdentity;
  if (a.apiKeyId) return "key:" + a.apiKeyId;
  return null;
}

// ---------------------------------------------------------------------------
// Auth helper — figure out caller identity from req (Bearer + SIWE)
// ---------------------------------------------------------------------------

/** The API key record that uploaded a file, kept beside the owner. */
function callerKeyId(req: FastifyRequest): string | null {
  return authorityOf(req).apiKeyId ?? null;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function storageRoutes(app: FastifyInstance): Promise<void> {
  // Register a wildcard content-type parser that returns the raw body as a
  // Buffer for any non-JSON content-type a client sends to /api/storage.
  // Fastify's default JSON parser still wins for application/json on other
  // routes (decided when a specific parser matches). The "*" parser only
  // fires for content-types that have no registered parser.
  app.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES },
    (_req, body, done) => {
      done(null, body);
    },
  );

  // POST /api/storage — upload
  app.post<{
    Querystring: {
      label?: string;
      category?: string;
      related_offer_id?: string;
      public?: string;
    };
    Body: Buffer | unknown;
  }>(
    "/api/storage",
    {
      preHandler: [requireAuth],
      bodyLimit: MAX_UPLOAD_BYTES,
    },
    async (req, reply) => {
      const body = req.body;

      if (!body || !(body instanceof Buffer)) {
        return reply.code(400).send({
          error: "invalid_body",
          message:
            "Request body must be binary. POST the raw bytes as the request body with a binary Content-Type (e.g. application/octet-stream).",
        });
      }

      if (body.length === 0) {
        return reply.code(400).send({ error: "empty_body", message: "Empty upload not allowed." });
      }

      if (body.length > MAX_UPLOAD_BYTES) {
        return reply.code(413).send({
          error: "payload_too_large",
          message: `Upload exceeds STORAGE_MAX_UPLOAD_MB (${MAX_UPLOAD_BYTES} bytes).`,
        });
      }

      const bytes = new Uint8Array(body);
      const declared = (req.headers["content-type"] ?? "").toString().split(";")[0]?.trim();
      const mediaType =
        declared && declared !== "application/octet-stream"
          ? declared
          : detectMediaType(bytes);

      const agentId = callerKeyId(req);
      const owner = spaceOwner(req);
      if (owner === null) return reply.code(401).send({ error: "Authentication required" });

      // Bytes already stored under this content address take no new space.
      let release = () => {};
      if (!findBlob(computeCid(bytes))) {
        const space = reserveStorageSpace(owner, bytes.length, storedBytes(owner));
        if (!space.ok) {
          const status = space.refusal.error === "storage_space_not_configured" ? 503 : 507;
          return reply.code(status).send(space.refusal);
        }
        release = space.release;
      }

      try {
      const storage = await getCidBlobStorage();
      let meta;
      try {
        meta = await storage.put(bytes, { mediaType });
      } catch (err) {
        req.log.error({ err }, "[storage] backend put failed");
        return reply.code(500).send({ error: "storage_backend_error" });
      }

      const existing = findBlob(meta.cid);
      const isPublicFlag = req.query.public === "true" ? 1 : 0;

      if (existing && !existing.deleted_at) {
        // Idempotent re-upload — do not re-insert. What the first uploader set (label, category, offer, when,
        // whether it is public) goes only to that uploader and the administrator, the same callers who may remove
        // it; anybody else holding the same bytes reads what the bytes show and that they were stored already.
        if (!mayDeleteBlob(req, existing)) {
          return reply.code(200).send({
            cid: existing.cid,
            size_bytes: existing.size_bytes,
            media_type: existing.media_type,
            backend: existing.backend,
            idempotent: true,
          });
        }
        return reply.code(200).send({
          cid: existing.cid,
          size_bytes: existing.size_bytes,
          media_type: existing.media_type,
          backend: existing.backend,
          stored_at_iso: existing.created_at,
          label: existing.label,
          category: existing.category,
          related_offer_id: existing.related_offer_id,
          public_read: !!existing.public_read,
          idempotent: true,
        });
      }

      const nowIso = new Date().toISOString();

      // Either an undeleted row exists (handled above) or no row exists.
      // For a soft-deleted row, we revive it by inserting a fresh one — but
      // PRIMARY KEY conflict on cid would block that, so first clear the
      // tombstone if present.
      if (existing && existing.deleted_at) {
        const db = getStore().db;
        db.run(sql`DELETE FROM storage_blobs WHERE cid = ${meta.cid}`);
      }

      insertBlobRow({
        cid: meta.cid,
        size_bytes: meta.sizeBytes,
        media_type: mediaType,
        backend: meta.backend,
        uploaded_by: owner,
        uploaded_by_agent_id: agentId,
        related_offer_id: req.query.related_offer_id ?? null,
        label: req.query.label ?? null,
        category: req.query.category ?? null,
        public_read: isPublicFlag,
        created_at: nowIso,
      });

      return reply.code(201).send({
        cid: meta.cid,
        size_bytes: meta.sizeBytes,
        media_type: mediaType,
        backend: meta.backend,
        stored_at_iso: nowIso,
        label: req.query.label ?? null,
        category: req.query.category ?? null,
        related_offer_id: req.query.related_offer_id ?? null,
        public_read: !!isPublicFlag,
        idempotent: false,
      });
      } finally {
        release();
      }
    },
  );

  // Shared helper to decide whether a GET can proceed without auth.
  function canPublicRead(
    row: StorageBlobRow,
    req: FastifyRequest,
  ): boolean {
    if (!row.public_read) return false;
    if (!row.related_offer_id) return false;
    // For now the public-read flag plus an offer linkage is sufficient.
    // A follow-up will verify the offer is actually publicly visible — for
    // v0.1 the operator marks at upload time and that is the gate.
    if (req.query && (req.query as any).public === "true") return true;
    return false;
  }

  // GET /api/storage/:cid — retrieve bytes
  app.get<{
    Params: { cid: string };
    Querystring: { range?: string; public?: string };
  }>(
    "/api/storage/:cid",
    { config: { cspOwnPolicy: true } },
    async (req, reply) => {
      const cid = req.params.cid;
      if (!isValidCid(cid)) {
        return reply.code(400).send({ error: "invalid_cid" });
      }

      const row = findBlob(cid);
      if (!row) {
        return reply.code(404).send({ error: "not_found" });
      }

      if (row.deleted_at) {
        return reply.code(410).send({ error: "gone", message: "Blob was soft-deleted." });
      }

      // Auth gating
      const publicAllowed = canPublicRead(row, req);
      if (!publicAllowed) {
        // Run requireAuth manually since route doesn't preHandler — we need
        // to permit unauthenticated public reads above.
        await requireAuth(req, reply);
        if (reply.sent) return;
      }

      const storage = await getCidBlobStorage();
      let bytes: Uint8Array;
      let head: Uint8Array;
      try {
        head = await storage.getRange(cid, 0, Math.min(63, Math.max(0, row.size_bytes - 1)));
      } catch (err) {
        req.log.error({ err }, "[storage] backend getRange failed");
        return reply.code(404).send({ error: "not_found_in_backend" });
      }
      const servedType = servedMediaType(row.media_type, head, row.size_bytes);

      // Range support — single contiguous range only.
      const rangeStr = req.query.range ?? (req.headers["range"] as string | undefined);
      if (rangeStr) {
        const match = /bytes[= ](\d+)-(\d+)/i.exec(rangeStr.toString().trim());
        if (match) {
          const start = parseInt(match[1]!, 10);
          const end = Math.min(parseInt(match[2]!, 10), row.size_bytes - 1);
          if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end < start) {
            return reply.code(416).send({ error: "range_not_satisfiable" });
          }
          try {
            bytes = await storage.getRange(cid, start, end);
          } catch (err) {
            req.log.error({ err }, "[storage] backend getRange failed");
            return reply.code(500).send({ error: "storage_backend_error" });
          }
          servedFileHeaders(reply.code(206), servedType)
            .header("Content-Length", String(bytes.length))
            .header("Content-Range", `bytes ${start}-${end}/${row.size_bytes}`)
            .header("Accept-Ranges", "bytes");
          return reply.send(Buffer.from(bytes));
        }
      }

      try {
        bytes = await storage.get(cid);
      } catch (err) {
        req.log.error({ err }, "[storage] backend get failed");
        return reply.code(404).send({ error: "not_found_in_backend" });
      }

      servedFileHeaders(reply, servedType)
        .header("Content-Length", String(bytes.length))
        .header("Accept-Ranges", "bytes");
      return reply.send(Buffer.from(bytes));
    },
  );

  // GET /api/storage/:cid/meta — metadata only
  app.get<{ Params: { cid: string }; Querystring: { public?: string } }>(
    "/api/storage/:cid/meta",
    async (req, reply) => {
      const cid = req.params.cid;
      if (!isValidCid(cid)) {
        return reply.code(400).send({ error: "invalid_cid" });
      }
      const row = findBlob(cid);
      if (!row) return reply.code(404).send({ error: "not_found" });
      if (row.deleted_at) return reply.code(410).send({ error: "gone" });

      const publicAllowed = canPublicRead(row, req);
      if (!publicAllowed) {
        await requireAuth(req, reply);
        if (reply.sent) return;
      }

      // What the uploader set goes to the uploader, the administrator, and a public read the uploader opened;
      // a signed-in caller who only holds the bytes (and so the cid) reads what the bytes show, as on a re-upload.
      if (!publicAllowed && !mayDeleteBlob(req, row)) {
        return { cid: row.cid, size_bytes: row.size_bytes, media_type: row.media_type, backend: row.backend };
      }
      return {
        cid: row.cid,
        size_bytes: row.size_bytes,
        media_type: row.media_type,
        backend: row.backend,
        stored_at_iso: row.created_at,
        label: row.label,
        category: row.category,
        related_offer_id: row.related_offer_id,
        public_read: !!row.public_read,
      };
    },
  );

  // GET /api/storage/space — the administrator's view of stored space: for the whole and for each owner, the visible
  // bytes, the deleted bytes that stay stored, the bytes counted against the limit (storedBytes, the very sum that
  // uploads are checked with) and the limit (storageSpaceLimits).
  app.get("/api/storage/space", { exposeHeadRoute: false }, async (req, reply) => {
    if (!isAdminCaller(req)) {
      return reply.code(403).send({ error: "admin_required", message: "Only the administrator may read the stored space of every owner." });
    }
    const limits = storageSpaceLimits();
    // Stored files carry no tenant: a tenant-scoped caller gets the totals, never the owners of every tenant.
    const withheld = !!tenantOpts(req)?.tenantId;
    const db = getStore().db;
    const rows = db.all(sql`
      SELECT uploaded_by AS owner,
             COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN size_bytes ELSE 0 END), 0) AS visible,
             COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 0 ELSE size_bytes END), 0) AS deleted
      FROM storage_blobs GROUP BY uploaded_by
    `) as Array<{ owner: string; visible: number; deleted: number }>;
    const owners = rows.map((r) => ({
      owner: r.owner,
      visible_bytes: Number(r.visible),
      deleted_kept_bytes: Number(r.deleted),
      counted_bytes: storedBytes(r.owner).owner,
      limit_bytes: limits.ok ? limits.perCallerBytes : null,
    })).sort((a, b) => b.counted_bytes - a.counted_bytes);
    return {
      total: {
        visible_bytes: owners.reduce((n, o) => n + o.visible_bytes, 0),
        deleted_kept_bytes: owners.reduce((n, o) => n + o.deleted_kept_bytes, 0),
        counted_bytes: storedBytes("").total,
        limit_bytes: limits.ok ? limits.totalBytes : null,
      },
      ...(withheld
        ? { owners_withheld: "Stored files carry no tenant, so the owners of every tenant are not listed for a tenant-scoped caller." }
        : { owners }),
      ...(limits.ok ? {} : { limits_missing: limits.missing }),
    };
  });

  // DELETE /api/storage/:cid — soft-delete (owner only). The bytes stay stored, so they keep
  // counting toward the owner's allowance and the total (storedBytes); the answer says so.
  app.delete<{ Params: { cid: string } }>(
    "/api/storage/:cid",
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const cid = req.params.cid;
      if (!isValidCid(cid)) {
        return reply.code(400).send({ error: "invalid_cid" });
      }

      const row = findBlob(cid);
      if (!row || !mayDeleteBlob(req, row)) {
        // A stranger gets the answer for a file that is not stored, also for a removed one.
        return reply.code(404).send({ error: "not_found" });
      }
      if (row.deleted_at) return reply.code(410).send({ error: "already_deleted" });

      const nowIso = new Date().toISOString();
      softDeleteBlob(cid, nowIso);
      return {
        status: "soft_deleted",
        cid,
        deleted_at: nowIso,
        bytes_still_stored: row.size_bytes,
        allowance_returned: false,
        message: "The file is no longer served. Its bytes stay stored, so they still count toward your storage allowance and the server's total.",
      };
    },
  );
}
