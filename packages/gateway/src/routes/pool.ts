import type { FastifyInstance } from "fastify";
import { PoolService, BountyService } from "@pcc/payments";
import { gateDemoRoutes, notAvailable } from "../config/demo-routes.js";
import { gateCaller } from "../auth/ws-principal.js";
import { isAdminCaller } from "../auth/admin-caller.js";

// ---------------------------------------------------------------------------
// Shared service instances (in-memory mock)
// ---------------------------------------------------------------------------

const bountyService = new BountyService();
const poolService = new PoolService({}, bountyService);
/** poolId -> the principal that created it (in memory, like the pools). */
const poolCreators = new Map<string, string>();

/**
 * The pools are an in-memory stand-in with no funds behind them: outside test and development
 * (PCC_DEMO_ROUTES=1) every route answers this refusal.
 */
const POOLS_NOT_AVAILABLE = notAvailable(
  "Capability pools are not recorded on this gateway, and no stake moves any funds.",
  "The pool service here is an in-memory stand-in, served only in test and development.",
  [],
);

const POOL_AUTH_REQUIRED = { error: "authentication_required", message: "Pool writes need an API key or a signed-in wallet." } as const;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function poolRoutes(app: FastifyInstance) {
  gateDemoRoutes(app, POOLS_NOT_AVAILABLE);
  // ── Create Pool ───────────────────────────────────────────────

  app.post("/api/pool/create", async (req, reply) => {
    const creator = gateCaller(req)?.principal;
    if (!creator) return reply.code(401).send(POOL_AUTH_REQUIRED);
    const body = (req.body ?? {}) as {
      capabilityType?: string;
      description?: string;
      targetAmount?: number;
      currency?: string;
      revenueShareBps?: number;
      sunsetMultiplier?: number;
    };

    if (!body.capabilityType || !body.description) {
      return reply.code(400).send({
        error: "bad_request",
        message: "capabilityType and description are required",
      });
    }

    const pool = poolService.createPool({
      capabilityType: body.capabilityType,
      description: body.description,
      targetAmount: body.targetAmount,
      currency: body.currency as "USDC" | "CREDITS" | undefined,
      revenueShareBps: body.revenueShareBps,
      sunsetMultiplier: body.sunsetMultiplier,
    });

    poolCreators.set(pool.id, creator);
    return reply.code(201).send({ pool });
  });

  // ── Stake ─────────────────────────────────────────────────────

  app.post("/api/pool/stake", async (req, reply) => {
    // The staker is the caller; a staker named in the body is not read.
    const staker = gateCaller(req)?.principal;
    if (!staker) return reply.code(401).send(POOL_AUTH_REQUIRED);
    const body = (req.body ?? {}) as {
      poolId?: string;
      amount?: number;
    };

    if (!body.poolId || body.amount === undefined) {
      return reply.code(400).send({
        error: "bad_request",
        message: "poolId and amount are required",
      });
    }

    try {
      const stake = poolService.stake(body.poolId, staker, body.amount);
      return reply.code(201).send({ stake });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: "conflict", message });
    }
  });

  // ── Close Pool ────────────────────────────────────────────────

  app.post<{ Params: { poolId: string } }>(
    "/api/pool/close/:poolId",
    async (req, reply) => {
      // Its creator or the administrator closes a pool; anyone else gets the answer of a missing pool.
      const caller = gateCaller(req)?.principal;
      if (!caller) return reply.code(401).send(POOL_AUTH_REQUIRED);
      if (!isAdminCaller(req) && poolCreators.get(req.params.poolId) !== caller) {
        return reply.code(404).send({ error: "not_found", message: `Pool ${req.params.poolId} not found` });
      }
      try {
        const pool = poolService.closePool(req.params.poolId);
        return { pool };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  // ── Claim Pool ────────────────────────────────────────────────

  app.post<{ Params: { poolId: string } }>(
    "/api/pool/claim/:poolId",
    async (req, reply) => {
      // The claimant is the caller apiGate resolved, never a name in the body.
      const operatorId = gateCaller(req)?.principal;
      if (!operatorId) {
        return reply.code(401).send({ error: "authentication_required" });
      }

      try {
        const pool = poolService.claimPool(req.params.poolId, operatorId);
        return { pool };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  // ── Get Pool ──────────────────────────────────────────────────

  app.get<{ Params: { poolId: string } }>(
    "/api/pool/:poolId",
    async (req, reply) => {
      const pool = poolService.getPool(req.params.poolId);
      if (!pool) {
        return reply.code(404).send({
          error: "not_found",
          message: `Pool ${req.params.poolId} not found`,
        });
      }
      return { pool };
    },
  );

  // ── List Pools ────────────────────────────────────────────────

  app.get<{ Querystring: { status?: string; capabilityType?: string } }>(
    "/api/pool/list",
    async (req) => {
      const pools = poolService.listPools({
        status: req.query.status as
          | "open"
          | "funded"
          | "active"
          | "sunset"
          | "cancelled"
          | undefined,
        capabilityType: req.query.capabilityType,
      });
      return { pools, total: pools.length };
    },
  );

  // ── Staker Earnings ───────────────────────────────────────────

  app.get<{ Params: { staker: string } }>(
    "/api/pool/earnings/:staker",
    async (req) => {
      const earnings = poolService.getStakerEarnings(req.params.staker);
      return { earnings };
    },
  );

  // ── Convert Bounty to Pool ────────────────────────────────────

  app.post<{ Params: { bountyId: string } }>(
    "/api/pool/from-bounty/:bountyId",
    async (req, reply) => {
      const creator = gateCaller(req)?.principal;
      if (!creator) return reply.code(401).send(POOL_AUTH_REQUIRED);
      try {
        const pool = poolService.createPoolFromBounty(req.params.bountyId);
        poolCreators.set(pool.id, creator);
        return reply.code(201).send({ pool });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );
}
