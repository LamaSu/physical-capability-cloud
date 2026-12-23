/**
 * Capability Kit registry routes (kits K1 slice 1). The registry, its
 * write-once storage and its integrity rules live in services/kit-registry.ts.
 *
 *   GET  /api/kits                      list published kits (filters: csdUrl, deviceFamily, interface, q; limit, offset)
 *   GET  /api/kits/:digest              one verified kit: its manifest and publication time
 *   POST /api/kits                      publish a complete kit (an API key with a publishing scope; the principal is recorded, never shown)
 *   POST /api/kits/:digest/fork         publish a kit whose parentKitDigest is :digest (same rule)
 *   POST /api/kits/:digest/retire       the recorded publisher retires a version, optionally naming a successor
 *
 * The publishing role is checked HERE, not left to the scope-checker's
 * defaults (astra k1-511): issued scopes only — template_author, admin or *.
 * Self-service keys (operator:basic) and operator are refused until a later slice.
 * A SIWE session carries no scopes and is refused.
 *
 * There is no update or delete: a published version never changes, and an edit
 * is a new manifest. Retirement preserves the published bytes and existing
 * bindings. No response carries the publisher.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getCallerScopes } from "../middleware/scope-checker.js";
import { getKitRegistry, KitIntegrityError, KitRegistryError, type KitRegistry } from "../services/kit-registry.js";
import { KitBindings } from "../services/kit-bindings.js";
import { AUTHENTICATION_REQUIRED, authorityOf, isAnonymous } from "../auth/kernel-authority.js";

/** Issued scopes only: template_author, admin or *; self-service keys (operator:basic) and operator are refused until a later slice. */
export const KIT_PUBLISH_SCOPES: readonly string[] = ["*", "template_author", "admin"];

const ListQuerySchema = z
  .object({
    csdUrl: z.string().min(1).max(200).optional(),
    deviceFamily: z.string().min(1).max(120).optional(),
    interface: z.string().min(1).max(120).optional(),
    q: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

const RetireBodySchema = z.object({ successorKitDigest: z.string().optional() }).strict();

/** The authenticated principal, as the gateway's auth layer records it; null when there is none. */
function principalOf(req: FastifyRequest): string | null {
  const r = req as unknown as { operatorId?: unknown; userId?: unknown };
  const id = r.operatorId ?? r.userId;
  return typeof id === "string" && id.trim() !== "" ? id : null;
}

/**
 * Whether this caller may publish: an API key holding one of KIT_PUBLISH_SCOPES,
 * decided HERE (astra k1-511), so it holds for any deployment configuration.
 * A SIWE session carries no scopes, so it cannot show a publishing role and is
 * refused until sessions have one.
 */
function publishRefusal(
  req: FastifyRequest,
  callerScopes: (req: FastifyRequest) => string[],
): { status: number; error: string; message: string } | null {
  const r = req as unknown as { apiKeyId?: unknown };
  if (typeof r.apiKeyId !== "string" || r.apiKeyId === "") {
    return { status: 403, error: "kit_publish_requires_api_key", message: "publishing a kit needs an API key with a publishing scope; a wallet session has none" };
  }
  const scopes = callerScopes(req);
  if (!KIT_PUBLISH_SCOPES.some((s) => scopes.includes(s))) {
    return { status: 403, error: "insufficient_scope", message: `publishing a kit needs one of: ${KIT_PUBLISH_SCOPES.join(", ")}` };
  }
  return null;
}

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof KitRegistryError) {
    return reply.status(err.status).send({ error: err.code, message: err.message, ...err.details });
  }
  if (err instanceof KitIntegrityError) {
    reply.log?.error?.({ kitDigest: err.kitDigest }, "kit registry integrity failure");
    return reply.status(500).send({ error: err.code, message: "the stored kit failed verification and is not served" });
  }
  throw err;
}

export async function kitRoutes(
  app: FastifyInstance,
  opts: { registry?: KitRegistry; callerScopes?: (req: FastifyRequest) => string[] } = {},
): Promise<void> {
  const registry = (): KitRegistry => opts.registry ?? getKitRegistry();
  // The API key's scopes; injectable so route tests need no database.
  const callerScopes = opts.callerScopes ?? getCallerScopes;

  app.get("/api/kits", async (req, reply) => {
    const parsed = ListQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_query", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    try {
      return await registry().list(parsed.data);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { digest: string } }>("/api/kits/:digest", async (req, reply) => {
    try {
      const kit = await registry().get(req.params.digest);
      if (!kit) return reply.status(404).send({ error: "not_found", message: "no published kit has that digest" });
      return { kit, retirement: await registry().retirement(req.params.digest) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/kits", async (req, reply) => {
    const principal = principalOf(req);
    if (!principal) return reply.status(401).send({ error: "missing_identity", message: "publishing a kit needs an authenticated principal" });
    const refusal = publishRefusal(req, callerScopes);
    if (refusal) return reply.status(refusal.status).send({ error: refusal.error, message: refusal.message });
    try {
      const result = await registry().publish(req.body, principal);
      return reply.status(result.created ? 201 : 200).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { digest: string } }>("/api/kits/:digest/fork", async (req, reply) => {
    const principal = principalOf(req);
    if (!principal) return reply.status(401).send({ error: "missing_identity", message: "forking a kit needs an authenticated principal" });
    const refusal = publishRefusal(req, callerScopes);
    if (refusal) return reply.status(refusal.status).send({ error: refusal.error, message: refusal.message });
    try {
      const result = await registry().publish(req.body, principal, { forkOf: req.params.digest });
      return reply.status(result.created ? 201 : 200).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { digest: string } }>("/api/kits/:digest/retire", async (req, reply) => {
    const principal = principalOf(req);
    if (!principal) return reply.status(401).send({ error: "missing_identity", message: "retiring a kit needs an authenticated principal" });
    const refusal = publishRefusal(req, callerScopes);
    if (refusal) return reply.status(refusal.status).send({ error: refusal.error, message: refusal.message });
    const parsed = RetireBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_body", message: "retirement accepts only an optional successorKitDigest string" });
    }
    try {
      const result = await registry().retire(req.params.digest, principal, parsed.data);
      return reply.status(result.created ? 201 : 200).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** POST /api/kits/:digest/bindings — the current kernel owner binds a capability to a kit version. */
  app.post<{ Params: { digest: string } }>("/api/kits/:digest/bindings", async (req, reply) => {
    if (isAnonymous(authorityOf(req))) return reply.status(401).send(AUTHENTICATION_REQUIRED);
    try {
      const result = await new KitBindings(registry()).bind(req.params.digest, req.body, req);
      return reply.status(result.created ? 201 : 200).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** POST /api/kits/:digest/bindings/:bindingId/withdraw — the current owner withdraws a binding once. */
  app.post<{ Params: { digest: string; bindingId: string } }>("/api/kits/:digest/bindings/:bindingId/withdraw", async (req, reply) => {
    if (isAnonymous(authorityOf(req))) return reply.status(401).send(AUTHENTICATION_REQUIRED);
    try {
      return await new KitBindings(registry()).withdraw(req.params.digest, req.params.bindingId, req.body, req);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** GET /api/kits/:digest/operators — listPrice is the operator's recorded price on the bound capability; a job's quote is authoritative. */
  app.get<{ Params: { digest: string } }>("/api/kits/:digest/operators", async (req, reply) => {
    try {
      return await new KitBindings(registry()).hosts(req.params.digest, req.query);
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
