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
 * Entries are JSON files under $RAILWAY_VOLUME_MOUNT_PATH/tool-catalog, or
 * ./data/tool-catalog for local development, loaded afresh on registration.
 * Production registration requires the durable volume. The served catalog
 * changes only after a temporary file is atomically renamed into place.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  ToolCatalogQuerySchema,
  ToolCatalogRegistrationSchema,
  TypeLevelBountyRequestSchema,
  type ToolCatalogEntry,
  type ToolCatalogListing,
  type TypeLevelBountyResponse,
} from "@pcc/spec";
import { ToolCatalogStore, ToolCatalogStoreError } from "../services/tool-catalog-store.js";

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

export async function toolCatalogRoutes(app: FastifyInstance, options: { rootDir?: string } = {}): Promise<void> {
  const catalog = new ToolCatalogStore(options.rootDir);
  await catalog.load((filename, err) => {
    app.log.warn({ filename, err }, "Skipping invalid tool catalog entry");
  });

  // POST /api/tool-catalog/register — register a new tool or update an existing one
  app.post("/api/tool-catalog/register", async (req, reply) => {
    const parsed = ToolCatalogRegistrationSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "validation_failed",
        message: "Invalid registration payload",
        details: parsed.error.format(),
      });
    }

    try {
      const { entry, created } = await catalog.register(parsed.data);
      return reply.code(created ? 201 : 200).send(entry);
    } catch (err) {
      if (err instanceof ToolCatalogStoreError) {
        return reply.code(err.status).send({ error: err.code, message: err.message });
      }
      req.log.error({ err }, "Failed to persist tool catalog entry");
      return reply.code(500).send({ error: "catalog_write_failed", message: "Failed to store tool catalog entry" });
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
    const all = Array.from(catalog.values());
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
      const all = Array.from(catalog.values());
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

    const all = Array.from(catalog.values());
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
