import type { FastifyInstance } from "fastify";
import { BountyService } from "@pcc/payments";

// ---------------------------------------------------------------------------
// Shared service instance (in-memory mock)
//
// Nothing behind these routes is funded or durable. Treasury auto-bounties
// stay off (the service default), every bounty reports fundingStatus
// "unfunded", and no route can move a bounty to "paid". The durable,
// escrow-backed replacement is the kit-build offer (ledger R7/R45).
// ---------------------------------------------------------------------------

const bountyService = new BountyService();

/** Body limit of POST /api/bounty/demand (bytes), and the longest text field it takes (characters). */
export const DEMAND_BODY_LIMIT_BYTES = 4096;
export const DEMAND_TEXT_MAX = 1000;
/**
 * Most demand signals this server keeps in memory: the bounty service keeps the newest 10,000 and
 * drops the oldest, so the route goes on taking signals from everybody.
 */
export const MAX_DEMAND_SIGNALS = 10_000;

/** Test helper: the shared service, so tests can seed state no route can create. */
export function _bountyServiceForTests(): BountyService {
  return bountyService;
}


/**
 * Demand aggregates stay unpublished until requester identity is bound to a
 * proven credential (gateway R29/N2): today one caller with a few free keys can
 * fabricate "broad" demand, and a single-requester row exposes that requester's
 * self-declared annual spend.
 */
const DEMAND_AGGREGATES_SUPPRESSED_REASON =
  "demand aggregates are not published until requester identity is bound to a proven credential (ledger R29/N2)";

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function bountyRoutes(app: FastifyInstance) {
  // ── Demand Signals ──────────────────────────────────────────────

  app.post("/api/bounty/demand", { bodyLimit: DEMAND_BODY_LIMIT_BYTES }, async (req, reply) => {
    const body = (req.body ?? {}) as {
      requesterId?: string;
      capabilityType?: string;
      description?: string;
      estimatedJobValue?: number;
      estimatedFrequency?: string;
      location?: string;
      assuranceTier?: number;
    };

    if (!body.requesterId || !body.capabilityType || !body.description) {
      return reply.code(400).send({
        error: "bad_request",
        message: "requesterId, capabilityType, and description are required",
      });
    }
    for (const field of ["requesterId", "capabilityType", "description", "location", "estimatedFrequency"] as const) {
      const v = body[field];
      if (v !== undefined && (typeof v !== "string" || v.length > DEMAND_TEXT_MAX)) {
        return reply.code(400).send({ error: "bad_request", message: `${field} must be a string of at most ${DEMAND_TEXT_MAX} characters` });
      }
    }
    if (body.estimatedJobValue !== undefined && !(typeof body.estimatedJobValue === "number" && Number.isFinite(body.estimatedJobValue) && body.estimatedJobValue >= 0)) {
      return reply.code(400).send({ error: "bad_request", message: "estimatedJobValue must be a finite number of at least 0" });
    }

    const signal = bountyService.submitDemand({
      requesterId: body.requesterId,
      capabilityType: body.capabilityType,
      description: body.description,
      estimatedJobValue: body.estimatedJobValue ?? 0,
      estimatedFrequency:
        (body.estimatedFrequency as "one-time" | "weekly" | "monthly" | "daily") ?? "one-time",
      location: body.location,
      assuranceTier: body.assuranceTier ?? 1,
    });

    // Auto-check if this demand triggers a new bounty
    const autoBounties = bountyService.checkAndCreateBounties();

    return reply.code(201).send({
      signal,
      autoBountiesCreated: autoBounties.length,
      autoBounties,
    });
  });

  // Suppressed like /top (astra pack 36, MEDIUM): record-level rows, even
  // redacted, let a caller rebuild the exact per-capability counts, ranking and
  // arrival order that /top withholds. Demand stays private until requester
  // identity is bound (R29/N2).
  app.get<{ Querystring: { capabilityType?: string } }>("/api/bounty/demand", async () => {
    return {
      signals: [],
      suppressed: true,
      reason: DEMAND_AGGREGATES_SUPPRESSED_REASON,
    };
  });

  app.get("/api/bounty/demand/top", async () => {
    return {
      demand: [],
      suppressed: true,
      reason: DEMAND_AGGREGATES_SUPPRESSED_REASON,
    };
  });

  // ── Bounties ────────────────────────────────────────────────────

  app.get<{ Querystring: { status?: string; capabilityType?: string } }>(
    "/api/bounty/list",
    async (req) => {
      const bounties = bountyService.listBounties({
        status: req.query.status as "open" | "claimed" | "expired" | undefined,
        capabilityType: req.query.capabilityType,
      });
      return { bounties, total: bounties.length };
    },
  );

  app.post("/api/bounty/claim", async (req, reply) => {
    const body = (req.body ?? {}) as {
      bountyId?: string;
    };

    // IDOR fix: derive operatorId from authenticated session, not body (red team #10)
    const operatorId = (req as any).operatorId ?? (req as any).userId;
    if (!operatorId) {
      return reply.code(401).send({ error: "authentication_required" });
    }

    if (!body.bountyId) {
      return reply.code(400).send({
        error: "bad_request",
        message: "bountyId is required",
      });
    }

    try {
      const bounty = bountyService.claimBounty(body.bountyId, operatorId);
      return { bounty };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: "conflict", message });
    }
  });

  // Retired: this route let any caller mark any bounty "verified" with a score
  // of its own choosing. Verification must come from the server's own evidence
  // (ledger R45), so the route refuses and changes no state.
  app.post("/api/bounty/verify", async (_req, reply) => {
    return reply.code(410).send({
      error: "gone",
      message:
        "Caller-supplied bounty verification is no longer accepted. Verification must be derived by the server from real job evidence (ledger R45); this route changes no state.",
    });
  });

  // ── Leaderboard ─────────────────────────────────────────────────

  app.get<{ Querystring: { limit?: string } }>(
    "/api/bounty/leaderboard",
    async (req) => {
      const limit = parseInt(req.query.limit ?? "10", 10);
      const leaderboard = bountyService.getLeaderboard(limit);
      return { leaderboard, total: leaderboard.length };
    },
  );
}
