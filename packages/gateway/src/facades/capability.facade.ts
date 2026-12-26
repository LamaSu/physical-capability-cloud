/**
 * Capability Facade — discovery, SKU management, and technical specs.
 *
 * Maps to L1.2 (Capability Marketplace) in the standards taxonomy.
 * Replaces inline enrichment in routes/capabilities.ts with
 * standardized populator-based DTOs.
 */

import { type Result, ok, Errors, ID_PATTERN, isValidKernelId } from "@pcc/spec";
import type { ShopKernel } from "@pcc/spec";
import { BaseFacade } from "./base.facade.js";
import type {
  CapabilityDTO,
  CapabilitySearchCriteria,
  PopulationContext,
  AgentRole,
  PaginationParams,
  PaginatedResult,
} from "./types.js";
import {
  populateCapabilityDTO,
  populateCapabilityList,
} from "./populators/capability.populator.js";

/**
 * Filter expired rows out of a capability list (feat/ed25519-keys-and-kernel-ttl).
 *
 * A row is "expired" iff `validUntil` is set AND parses to a timestamp
 * strictly before `now`. NULL or empty `validUntil` is treated as
 * "no opinion" (legacy pre-migration rows stay visible until they get a
 * heartbeat). Unparseable timestamps also keep the row — we don't want
 * a corrupted column to silently DoS the catalog.
 */
export function filterCapabilitiesByTtl<
  T extends { validUntil?: string | null; valid_until?: string | null },
>(rows: T[], now: Date = new Date()): T[] {
  const nowMs = now.getTime();
  return rows.filter((r) => {
    const raw = r.validUntil ?? r.valid_until;
    if (raw == null || raw === "") return true;
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) return true;
    return parsed > nowMs;
  });
}

/** Public rows are visible to all; scoped rows only to their well-formed tenant. */
function filterVisibleCapabilities<
  T extends { tenantId?: string | null; tenant_id?: string | null },
>(rows: T[], tenantId?: string | null): T[] {
  return rows.filter((row) => {
    const tenant = row.tenantId ?? row.tenant_id;
    if (tenant == null) return true;
    return typeof tenant === "string" && ID_PATTERN.test(tenant) && tenant === tenantId;
  });
}

/**
 * Live capabilities visible to the caller, excluding invalid expiry dates.
 * Omitting a tenant lists public rows only.
 */
export function filterListedCapabilities<
  T extends {
    validUntil?: string | null;
    valid_until?: string | null;
    tenantId?: string | null;
    tenant_id?: string | null;
  },
>(rows: T[], opts?: { now?: Date; tenantId?: string | null }): T[] {
  const nowMs = (opts?.now ?? new Date()).getTime();
  return filterVisibleCapabilities(rows, opts?.tenantId).filter((row) => {
    const raw = row.validUntil ?? row.valid_until;
    return raw == null || raw === "" || Date.parse(raw) > nowMs;
  });
}

/** Input shape for creating a new capability instance */
export interface CreateCapabilityInput {
  id?: string;
  kernelId: string;
  type: string;
  name?: string;
  description?: string;
  location?: { lat: number; lng: number };
  pricing?: { currency: string; baseCost: string; perMinute?: string; minimum: string };
  materials?: string[];
  assuranceTiers?: number[];
  /** Human-node SLA — only set for human-operator capabilities. */
  sla?: {
    acceptanceWindowSec: number;
    completionDeadlineSec: number;
    presence?: "available" | "busy" | "offline";
    mode?: "on-demand" | "scheduled" | "recurring";
    onTimeout?: string;
    onDeadlineMiss?: string;
  };
  /**
   * Availability — when this capability is reachable. Stored verbatim in the
   * `availability` JSON column. Callers (e.g. the A2A `pcc-author-integration`
   * skill) should pre-serialize via `serializeAvailability()` from
   * `routes/operator-channels.ts` so the column carries the canonical shape.
   * Omitted = stored as `{}` (treated as "always" by downstream agents).
   */
  availability?: Record<string, unknown>;
}

export class CapabilityFacade extends BaseFacade {
  protected readonly allowedRoles: readonly AgentRole[] = [
    "discovery",
    "negotiation",
    "execution",
    "operator",
    "admin",
  ];

  constructor() {
    super("capability");
  }

  /**
   * List all capabilities with enrichment.
   * Replaces: GET /api/capabilities (inline enrichment)
   *
   * Filters by tenant visibility and excludes expired rows by default.
   * Pass `includeExpired: true` for debug / sweeper queries; visibility still applies.
   */
  async list(
    ctx?: Partial<PopulationContext> & { includeExpired?: boolean; tenantId?: string | null },
    pagination?: PaginationParams,
  ): Promise<Result<PaginatedResult<CapabilityDTO>>> {
    return this.execute("list", async () => {
      const context = this.defaultContext(ctx);
      const offset = pagination?.offset ?? 0;
      const limit = pagination?.limit ?? 50;

      const allCapabilitiesRaw = this.repos.capabilities.findAll();
      const allCapabilities = ctx?.includeExpired
        ? filterVisibleCapabilities(allCapabilitiesRaw, ctx.tenantId)
        : filterListedCapabilities(allCapabilitiesRaw, { tenantId: ctx?.tenantId });
      const total = allCapabilities.length;
      const page = allCapabilities.slice(offset, offset + limit);

      // Batch-load kernels to avoid N+1
      const kernelIds = [...new Set(page.map((c: any) => c.kernelId))];
      const kernelMap = this.loadKernelMap(kernelIds);

      // Pre-load reputations if requested
      if (context.includeReputation) {
        context.reputationCache = await this.preloadReputations(kernelIds);
      }

      const items = populateCapabilityList(page as any, kernelMap as any, context);

      return {
        items,
        total,
        offset,
        limit,
        hasMore: offset + limit < total,
      };
    });
  }

  /**
   * Unique, non-empty capability types on live public listings, including
   * ad-hoc types with no compile-time template. Backs the public
   * GET /api/capabilities/types union; tenant-scoped listings never count.
   */
  async distinctTypes(): Promise<Result<string[]>> {
    return this.execute("distinctTypes", async () => {
      const capabilities = filterListedCapabilities(this.repos.capabilities.findAll());
      return [...new Set(
        capabilities
          .map((capability) => capability.type)
          .filter((type) => typeof type === "string" && type.length > 0),
      )];
    });
  }

  /**
   * Get a single capability by ID with full enrichment.
   * Replaces: GET /api/capabilities/:id
   */
  async getById(
    capabilityId: string,
    ctx?: Partial<PopulationContext> & { listedFor?: { tenantId?: string | null } },
  ): Promise<Result<CapabilityDTO>> {
    return this.execute("getById", async () => {
      const context = this.defaultContext({ includeReputation: true, ...ctx });

      const capability = this.repos.capabilities.findById(capabilityId);
      if (
        !capability ||
        (ctx?.listedFor && filterListedCapabilities([capability], ctx.listedFor).length === 0)
      ) {
        throw new NotFoundError("capability", capabilityId);
      }

      const kernel = this.repos.kernels.findById(capability.kernelId);
      if (context.includeReputation && kernel) {
        context.reputationCache = new Map([[kernel.id, kernel.reputation ?? 500]]);
      }

      return populateCapabilityDTO(capability as any, kernel as any ?? undefined, context);
    });
  }

  /**
   * Search capabilities with filtering and reputation-weighted ranking.
   * Addresses L2.2.2 (Discovery & Routing) requirements.
   */
  async search(
    criteria: CapabilitySearchCriteria,
    ctx?: Partial<PopulationContext> & { includeExpired?: boolean; tenantId?: string | null },
    pagination?: PaginationParams,
  ): Promise<Result<PaginatedResult<CapabilityDTO>>> {
    return this.execute("search", async () => {
      const context = this.defaultContext({ includeReputation: true, ...ctx });
      const offset = pagination?.offset ?? 0;
      const limit = pagination?.limit ?? 20;

      // Start with full set, apply filters
      const capabilitiesRaw = this.repos.capabilities.findAll();
      let candidates = ctx?.includeExpired
        ? filterVisibleCapabilities(capabilitiesRaw, ctx.tenantId)
        : filterListedCapabilities(capabilitiesRaw, { tenantId: ctx?.tenantId });

      if (criteria.type) {
        candidates = candidates.filter((c) => c.type === criteria.type);
      }
      if (criteria.materials?.length) {
        candidates = candidates.filter((c) =>
          criteria.materials!.some((m) => c.materials.includes(m)),
        );
      }
      if (criteria.assuranceTier !== undefined) {
        candidates = candidates.filter((c) =>
          c.assuranceTiers.includes(criteria.assuranceTier!),
        );
      }
      if (criteria.query) {
        const q = criteria.query.toLowerCase();
        candidates = candidates.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.type.toLowerCase().includes(q) ||
            c.materials.some((m) => m.toLowerCase().includes(q)),
        );
      }

      // Load kernels for enrichment
      const kernelIds = [...new Set(candidates.map((c) => c.kernelId))];
      const kernelMap = this.loadKernelMap(kernelIds);
      context.reputationCache = await this.preloadReputations(kernelIds);

      // Filter by reputation if requested
      if (criteria.minReputation !== undefined) {
        candidates = candidates.filter((c) => {
          const rep = context.reputationCache?.get(c.kernelId) ?? 500;
          return rep >= criteria.minReputation!;
        });
      }

      // Rank: available first, then by reputation desc, then queue depth asc
      candidates.sort((a, b) => {
        const aKernel = kernelMap.get(a.kernelId);
        const bKernel = kernelMap.get(b.kernelId);
        const aOnline = aKernel?.status === "online" ? 1 : 0;
        const bOnline = bKernel?.status === "online" ? 1 : 0;
        if (aOnline !== bOnline) return bOnline - aOnline;

        const aRep = context.reputationCache?.get(a.kernelId) ?? 500;
        const bRep = context.reputationCache?.get(b.kernelId) ?? 500;
        if (aRep !== bRep) return bRep - aRep;

        return a.queueDepth - b.queueDepth;
      });

      const total = candidates.length;
      const page = candidates.slice(offset, offset + limit);
      const items = populateCapabilityList(page as any, kernelMap as any, context);

      return { items, total, offset, limit, hasMore: offset + limit < total };
    });
  }

  /**
   * Get capabilities for a specific kernel.
   * Replaces: GET /api/capabilities/by-kernel/:kernelId
   *
   * Honors the same visibility and TTL filters as `list()`.
   */
  async listByKernel(
    kernelId: string,
    ctx?: Partial<PopulationContext> & { includeExpired?: boolean; tenantId?: string | null },
  ): Promise<Result<CapabilityDTO[]>> {
    return this.execute("listByKernel", async () => {
      const context = this.defaultContext(ctx);
      const capabilitiesRaw = this.repos.capabilities.findByKernel(kernelId);
      const capabilities = ctx?.includeExpired
        ? filterVisibleCapabilities(capabilitiesRaw, ctx.tenantId)
        : filterListedCapabilities(capabilitiesRaw, { tenantId: ctx?.tenantId });
      const kernel = this.repos.kernels.findById(kernelId);
      const kernelMap = new Map<string, any>();
      if (kernel) kernelMap.set(kernelId, kernel);
      return populateCapabilityList(capabilities as any, kernelMap as any, context);
    });
  }

  /**
   * Get capabilities by type.
   * Replaces: GET /api/capabilities/by-type/:type
   *
   * Honors the same visibility and TTL filters as `list()`.
   */
  async listByType(
    type: string,
    ctx?: Partial<PopulationContext> & { includeExpired?: boolean; tenantId?: string | null },
  ): Promise<Result<CapabilityDTO[]>> {
    return this.execute("listByType", async () => {
      const context = this.defaultContext(ctx);
      const capabilitiesRaw = this.repos.capabilities.findByType(type);
      const capabilities = ctx?.includeExpired
        ? filterVisibleCapabilities(capabilitiesRaw, ctx.tenantId)
        : filterListedCapabilities(capabilitiesRaw, { tenantId: ctx?.tenantId });
      const kernelIds = [...new Set(capabilities.map((c: any) => c.kernelId))];
      const kernelMap = this.loadKernelMap(kernelIds);
      return populateCapabilityList(capabilities as any, kernelMap as any, context);
    });
  }

  /**
   * Create a new capability instance (upsert-style: returns existing if already present).
   * Replaces: POST /api/capabilities (inline DB access)
   */
  async create(
    body: CreateCapabilityInput,
  ): Promise<Result<{ capability: CapabilityDTO; created: boolean }>> {
    return this.execute("create", async () => {
      const { kernelId, type } = body;
      if (!kernelId || !type) {
        throw Object.assign(new Error("kernelId and type required"), { name: "BadRequestError" });
      }
      // Kernel and capability ids take the kernel-id form (printable ASCII, no space, 1-128).
      if (!isValidKernelId(kernelId)) {
        throw Object.assign(new Error("kernelId is not a valid kernel id: 1-128 printable ASCII characters, no space."), { name: "BadRequestError", code: "invalid_kernel_id" });
      }
      const announcedId = `cap-${kernelId}-${type}`;
      const id = body.id || announcedId;
      if (!isValidKernelId(id)) {
        throw Object.assign(new Error("The capability id is not valid: 1-128 printable ASCII characters, no space (the type is part of the default id)."), { name: "BadRequestError", code: "invalid_capability_id" });
      }
      // "cap-<kernel>-<type>" is the id a kernel's own heartbeat announcement uses, and a heartbeat
      // never refreshes a row of another kernel. So no id that another registered kernel's
      // announcement would produce may be taken here. When two kernels' announcements make the
      // same id (kernel "a-b" type "c" and kernel "a" type "b-c"), it is the longer kernel id's.
      if (this.otherKernelAnnounces(id, kernelId, id === announcedId)) {
        throw Object.assign(new Error("This capability id is the one another kernel's own announcement uses. Leave id out, or choose another id."), { name: "BadRequestError", code: "reserved_capability_id" });
      }
      const context = this.defaultContext();

      const existing = this.repos.capabilities.findById(id);
      if (existing) {
        const kernel = this.repos.kernels.findById(existing.kernelId);
        const dto = populateCapabilityDTO(existing as any, kernel as any ?? undefined, context);
        return { capability: dto, created: false };
      }

      // feat/ed25519-keys-and-kernel-ttl — stamp the soft expiry at create
      // time so a never-heartbeated capability still appears in the catalog
      // for the first TTL window. The kernel facade's heartbeat handler
      // extends it from there.
      const nowIso = new Date().toISOString();
      const { computeValidUntilIso } = await import("./kernel.facade.js");
      const cap = this.repos.capabilities.insert({
        id,
        kernelId,
        type,
        name: body.name || `${type} capability`,
        description: body.description || "",
        location: body.location || { lat: 0, lng: 0 },
        pricing: body.pricing || { currency: "USDC", baseCost: "0", minimum: "0" },
        materials: Array.isArray(body.materials) ? body.materials : [],
        assuranceTiers: body.assuranceTiers || [0, 1],
        availability: body.availability ?? {},
        sla: body.sla ?? null,
        lastHeartbeatAt: nowIso,
        validUntil: computeValidUntilIso(new Date()),
      } as any);
      const kernel = this.repos.kernels.findById(kernelId);
      const dto = populateCapabilityDTO(cap as any, kernel as any ?? undefined, context);
      return { capability: dto, created: true };
    });
  }

  // ── Private Helpers ────────────────────────────────────────────────────

  /**
   * True when a registered kernel other than `kernelId` would announce some type under `capId`.
   * `ownAnnouncement`: capId is also `kernelId`'s own announcement id; then a kernel with a
   * shorter id does not count.
   */
  private otherKernelAnnounces(capId: string, kernelId: string, ownAnnouncement: boolean): boolean {
    return this.repos.kernels.findAll().some((k: { id: string }) => {
      const prefix = `cap-${k.id}-`;
      if (k.id === kernelId || !capId.startsWith(prefix) || capId.length === prefix.length) return false;
      return !(ownAnnouncement && kernelId.length > k.id.length);
    });
  }

  private loadKernelMap(kernelIds: string[]): Map<string, any> {
    const map = new Map<string, any>();
    for (const id of kernelIds) {
      try {
        const kernel = this.repos.kernels.findById(id);
        if (kernel) map.set(id, kernel);
      } catch {
        // Non-fatal: capability exists but kernel may have been removed
      }
    }
    return map;
  }
}

/** Internal error for flow control — caught by BaseFacade.execute() */
class NotFoundError extends Error {
  constructor(entity: string, id: string) {
    super(`${entity} '${id}' not found`);
    this.name = "NotFoundError";
  }
}
