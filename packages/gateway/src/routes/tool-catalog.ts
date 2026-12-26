/**
 * Tool Catalog routes — registry of adapter/kernel packages independent of
 * live operator instances. Companion to /api/capabilities (operator-bound)
 * and /api/marketplace (live offerings).
 *
 * POST /api/tool-catalog/bounty accepts a capability-type-level demand signal
 * but stores, funds and routes NOTHING and notifies nobody: it answers 200 with
 * an ephemeral, unresolvable reference and notified/persisted/funded = false.
 * Durable, funded demand is the kit-build job offer path (kits K2).
 *
 * Entries live in $RAILWAY_VOLUME_MOUNT_PATH/tool-catalog, or ./data/tool-catalog
 * locally. The folder is read once when these routes register. Each JSON file
 * is capped at 256 KiB; package/URL/maintainer/capability-type fields at 512
 * characters. Callers may create 20 entries per rolling 24 hours, with at most
 * 1,000 entries total. Owner updates preserve the original id and registration
 * time and do not consume quota. Production writes require the durable volume.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ToolCatalogQuerySchema,
  TypeLevelBountyRequestSchema,
  type ToolCatalogEntry,
  type ToolCatalogListing,
  type TypeLevelBountyResponse,
} from "@pcc/spec";
import {
  CatalogRegistrationSchema,
  ToolCatalogStore,
  ToolCatalogStoreError,
} from "../services/tool-catalog-store.js";
import { provenIdentityOf } from "../auth/api-key-auth.js";

/**
 * The entry owner is the caller's proven identity: a proven wallet, or its key's own sign-up handle.
 * An API key's operator id that only names a wallet or an e-mail address owns nothing here.
 */
function principalOf(req: FastifyRequest): string | null {
  return provenIdentityOf(req);
}

function filterEntries(
  entries: ToolCatalogEntry[],
  q: {
    capabilityType?: string;
    status?: string;
    language?: string;
    search?: string;
  },
): ToolCatalogEntry[] {
  let out = entries;
  if (q.capabilityType) {
    out = out.filter((e) => e.capabilityTypes.includes(q.capabilityType!));
  }
  if (q.status) {
    out = out.filter((e) => e.status === q.status);
  }
  if (q.language) {
    out = out.filter((e) => e.language === q.language);
  }
  if (q.search) {
    const needle = q.search.toLowerCase();
    out = out.filter(
      (e) =>
        e.name.toLowerCase().includes(needle) ||
        e.description.toLowerCase().includes(needle) ||
        (e.tags ?? []).some((t) => t.toLowerCase().includes(needle)),
    );
  }
  return out;
}

export async function toolCatalogRoutes(
  app: FastifyInstance,
  opts: { rootDir?: string } = {},
): Promise<void> {
  const catalog = new ToolCatalogStore({ rootDir: opts.rootDir, log: app.log });
  await catalog.load();

  // POST /api/tool-catalog/register — register a new tool or update an existing one
  app.post("/api/tool-catalog/register", async (req, reply) => {
    const principal = principalOf(req);
    if (principal === null) {
      return reply.code(401).send({
        error: "missing_identity",
        message: "registering a tool needs a proven identity: a wallet sign-in (SIWE), or a key whose own operator id it registers. An operator id that only names a wallet or an e-mail address is not proof.",
      });
    }
    const parsed = CatalogRegistrationSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "validation_failed",
        message: "Invalid registration payload",
        details: parsed.error.format(),
      });
    }

    try {
      const { entry, created } = await catalog.register(parsed.data, principal);
      return reply.code(created ? 201 : 200).send(entry);
    } catch (error) {
      if (error instanceof ToolCatalogStoreError) {
        return reply.code(error.status).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  // GET /api/tool-catalog — paginated list with filters
  app.get("/api/tool-catalog", async (req, reply) => {
    const parsed = ToolCatalogQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "validation_failed",
        message: "Invalid query parameters",
        details: parsed.error.format(),
      });
    }

    const q = parsed.data;
    const all = catalog.entries();
    const filtered = filterEntries(all, q);
    const slice = filtered.slice(q.offset, q.offset + q.limit);

    const response: ToolCatalogListing = {
      entries: slice,
      total: filtered.length,
      offset: q.offset,
      limit: q.limit,
    };
    return reply.send(response);
  });

  // GET /api/tool-catalog/by-type/:type — quick lookup of tools implementing a capability type
  app.get<{ Params: { type: string } }>(
    "/api/tool-catalog/by-type/:type",
    async (req, reply) => {
      const all = catalog.entries();
      const matches = all.filter((e) =>
        e.capabilityTypes.includes(req.params.type),
      );
      return reply.send({
        capabilityType: req.params.type,
        tools: matches,
        count: matches.length,
      });
    },
  );

  // GET /api/tool-catalog/:id — single entry detail (by id or packageName)
  app.get<{ Params: { id: string } }>(
    "/api/tool-catalog/:id",
    async (req, reply) => {
      const direct = catalog.get(req.params.id);
      if (direct) return reply.send(direct);
      const byPkg = catalog.findByPackageName(req.params.id);
      if (byPkg) return reply.send(byPkg);
      return reply.code(404).send({
        error: "not_found",
        message: `No tool registered with id or packageName: ${req.params.id}`,
      });
    },
  );

  // POST /api/tool-catalog/bounty — type-level demand signal
  //
  // Computes the maintainers whose tools implement capabilityType. It persists,
  // funds and notifies nothing, and the response states that explicitly
  // (notified/persisted/funded: false, 200 rather than 201). The durable,
  // escrow-backed replacement is the kit-build offer (ledger R7/R45).
  app.post("/api/tool-catalog/bounty", async (req, reply) => {
    const parsed = TypeLevelBountyRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "validation_failed",
        message: "Invalid bounty payload",
        details: parsed.error.format(),
      });
    }
    const b = parsed.data;

    const all = catalog.entries();
    let matches = all.filter((e) =>
      e.capabilityTypes.includes(b.capabilityType),
    );
    if (b.preferredMaintainers && b.preferredMaintainers.length > 0) {
      const allow = new Set(b.preferredMaintainers);
      matches = matches.filter((e) => allow.has(e.maintainerDid));
    }

    const expiresAt =
      b.deadline ??
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const bountyId = `bty_${randomUUID()}`;
    const response: TypeLevelBountyResponse = {
      bountyId,
      capabilityType: b.capabilityType,
      matchingToolsNotified: 0,
      matchingTools: matches.map((e) => ({
        id: e.id,
        name: e.name,
        maintainerDid: e.maintainerDid,
      })),
      expiresAt,
      notified: false,
      persisted: false,
      funded: false,
    };

    return reply.code(200).send(response);
  });
}
