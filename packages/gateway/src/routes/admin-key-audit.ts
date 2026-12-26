/**
 * GET /api/admin/keys/wildcard-audit: the administrator's list of unrevoked keys that hold "*".
 *
 * Such a key opens every route except the writes that move money, which need the settlement
 * scope or admin (middleware/scope-checker.ts). The list lets the administrator decide which of them
 * to narrow or revoke (services/wildcard-key-migration.ts, DELETE /api/auth/keys/:keyId). It names
 * each key by its id and never carries the key, its hash or its prefix.
 *
 * Only the administrator (auth/admin-caller.ts): the scope checker refuses every other key on
 * /api/admin/**, and the route checks again. Read-only.
 */

import type { FastifyInstance } from "fastify";
import { isAdminCaller } from "../auth/admin-caller.js";
import { parseStoredScopes } from "../auth/key-scopes.js";
import { getRepos } from "../db.js";
import { auditService } from "../services/audit-service.js";

export interface WildcardKeySummary {
  key_id: string;
  operator_id: string;
  name: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  expired: boolean;
  /** Minted by self-service sign-up (metadata source "landing-page"), the rows the boot migration narrows. */
  self_service: boolean;
  /** Listed in PCC_WILDCARD_KEY_KEEP_IDS, so the boot migration leaves it as it is. */
  kept_by_setting: boolean;
}

function sourceOf(metadata: string | null): string | null {
  try {
    const parsed = JSON.parse(metadata ?? "null");
    return parsed && typeof parsed === "object" && typeof parsed.source === "string" ? parsed.source : null;
  } catch {
    return null;
  }
}

export async function adminKeyAuditRoutes(app: FastifyInstance) {
  app.get("/api/admin/keys/wildcard-audit", { exposeHeadRoute: false }, async (req, reply) => {
    if (!isAdminCaller(req)) {
      return reply.status(403).send({ error: "admin_required", message: "Only the administrator may list the keys that hold \"*\"." });
    }
    const keep = new Set((process.env.PCC_WILDCARD_KEY_KEEP_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
    const now = Date.now();
    const active = getRepos().apiKeys.listActive();
    const wildcardKeys: WildcardKeySummary[] = active
      .filter((key) => parseStoredScopes(key.scopes).includes("*"))
      .map((key) => ({
        key_id: key.id,
        operator_id: key.operatorId,
        name: key.name ?? null,
        created_at: key.createdAt,
        last_used_at: key.lastUsedAt ?? null,
        expires_at: key.expiresAt ?? null,
        expired: key.expiresAt != null && !(Date.parse(key.expiresAt) > now),
        self_service: sourceOf(key.metadata ?? null) === "landing-page",
        kept_by_setting: keep.has(key.id),
      }));
    auditService.log({
      eventType: "admin.keys.wildcard_audit",
      actor: req.apiKeyId ?? "admin-key",
      action: "read",
      resourceType: "api_key",
      metadata: { wildcard_count: wildcardKeys.length },
    });
    return reply.header("cache-control", "no-store").send({
      active_keys: active.length,
      wildcard_count: wildcardKeys.length,
      wildcard_keys: wildcardKeys,
      note:
        "A key with \"*\" opens every route except the writes that move money, which need the settlement scope or admin. " +
        "Self-service ones are narrowed at boot with PCC_WILDCARD_KEY_MIGRATION=apply (PCC_WILDCARD_KEY_KEEP_IDS keeps listed ids); " +
        "DELETE /api/auth/keys/:keyId revokes one.",
    });
  });
}
