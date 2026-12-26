import type { FastifyInstance, FastifyRequest } from "fastify";
import { offerCaller } from "../services/job-offer-event-rules.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { SWFService } from "@pcc/payments";
import type { SWFParticipantRole, SWFAccrualSource, SWFAllocationStrategy, SWFDemandForecast, SWFOperatorCostModel, SWFEquityTier } from "@pcc/spec";

// ---------------------------------------------------------------------------
// Shared service instance (in-memory mock)
// ---------------------------------------------------------------------------

const swfService = new SWFService();

/** The caller's proven wallet (offerCaller: a SIWE session or a key minted from one), or null. */
function provenWalletOf(req: FastifyRequest): string | null {
  return offerCaller(req as unknown as Parameters<typeof offerCaller>[0])?.wallet ?? null;
}

const PARTICIPANT_WALLET_REQUIRED = {
  error: "forbidden",
  reason: "participant_wallet_not_proven",
  message: "A participant's wallet must be the wallet you signed in with; the admin may register any.",
};
const PARTICIPANT_EXISTS_FOR_WALLET = {
  error: "conflict",
  reason: "participant_exists_for_wallet",
  message: "This wallet already has a participant; register it once, and the admin may register more.",
};
const NOT_YOUR_PARTICIPANT = {
  error: "forbidden",
  reason: "not_your_participant",
  message: "You may vote only as a participant registered to the wallet you signed in with.",
};

// Seed an initial epoch so the fund is immediately active
const initialEpoch = swfService.createEpoch();

/** Exported for integration hooks from other route modules */
export { swfService };

/**
 * Convenience: accrue to the SWF from any service.
 * Call this after escrow collection, bounty payout, pool distribution, etc.
 * Silently no-ops if no active epoch exists (fund not yet initialized).
 */
export function swfAccrue(
  sourceType: SWFAccrualSource,
  sourceId: string,
  grossAmount: number,
  currency?: "USDC" | "CREDITS",
  chain?: string,
): void {
  const epoch = swfService.getActiveEpoch();
  if (!epoch) return;
  try {
    swfService.accrue({ sourceType, sourceId, grossAmount, currency, chain, epochId: epoch.id });
  } catch {
    // Non-fatal — fund accrual should never break the primary transaction
  }
}

/**
 * Convenience: auto-register a participant in the SWF.
 * Call when a kernel registers, a user submits a job, or a verifier completes work.
 * Idempotent by DID.
 */
export function swfAutoRegister(
  did: string,
  walletAddress: string,
  role: SWFParticipantRole,
): void {
  try {
    swfService.registerParticipant({ did, walletAddress, role });
  } catch {
    // Non-fatal
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * The SWF is a design artifact (operator item 69, with the steward's concurrence): nothing funds it. A route
 * that would create, deploy or pay out money in it answers this, and changes nothing.
 */
function unfunded(what: string) {
  return {
    error: "not_available",
    message: `${what}, but nothing funds the SWF: it stays a design artifact, and its money routes answer 501. Nothing was changed.`,
  };
}

export async function swfRoutes(app: FastifyInstance) {
  // ── Fund Summary ──────────────────────────────────────────────

  app.get("/api/swf/summary", async () => {
    return { summary: swfService.getSummary() };
  });

  // ── Participants ──────────────────────────────────────────────

  app.post("/api/swf/participants", async (req, reply) => {
    const body = (req.body ?? {}) as {
      did?: string;
      walletAddress?: string;
      role?: string;
    };

    if (!body.did || !body.walletAddress || !body.role) {
      return reply.code(400).send({
        error: "bad_request",
        message: "did, walletAddress, and role are required",
      });
    }

    const admin = isAdminCaller(req);
    const wallet = provenWalletOf(req);
    if (!admin && (wallet === null || body.walletAddress.toLowerCase() !== wallet)) {
      return reply.code(403).send(PARTICIPANT_WALLET_REQUIRED);
    }
    // One participant per wallet: each participant votes once, so a second did under the same
    // wallet would give that wallet a second vote. A repeat of the same did returns the first.
    if (!admin) {
      const held = swfService.listParticipants().find((p) =>
        p.status !== "withdrawn" && p.walletAddress.toLowerCase() === wallet && p.did !== body.did);
      if (held) return reply.code(409).send(PARTICIPANT_EXISTS_FOR_WALLET);
    }

    const participant = swfService.registerParticipant({
      did: body.did,
      walletAddress: body.walletAddress,
      role: body.role as SWFParticipantRole,
    });

    return reply.code(201).send({ participant });
  });

  app.get<{ Querystring: { role?: string; status?: string } }>(
    "/api/swf/participants",
    async (req) => {
      const participants = swfService.listParticipants({
        role: req.query.role as SWFParticipantRole | undefined,
        status: req.query.status as "active" | "suspended" | "withdrawn" | undefined,
      });
      return { participants, total: participants.length };
    },
  );

  app.get<{ Params: { participantId: string } }>(
    "/api/swf/participants/:participantId",
    async (req, reply) => {
      try {
        const dashboard = swfService.getParticipantDashboard(
          req.params.participantId,
        );
        return { dashboard };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(404).send({ error: "not_found", message });
      }
    },
  );

  // ── Epochs ────────────────────────────────────────────────────

  app.get<{ Querystring: { status?: string } }>(
    "/api/swf/epochs",
    async (req) => {
      const epochs = swfService.listEpochs({
        status: req.query.status as any,
      });
      return { epochs, total: epochs.length };
    },
  );

  app.get<{ Params: { epochId: string } }>(
    "/api/swf/epochs/:epochId",
    async (req, reply) => {
      const epoch = swfService.getEpoch(req.params.epochId);
      if (!epoch) {
        return reply.code(404).send({
          error: "not_found",
          message: `Epoch ${req.params.epochId} not found`,
        });
      }
      return { epoch };
    },
  );

  app.post("/api/swf/epochs", async (_req, reply) => {
    const epoch = swfService.createEpoch();
    return reply.code(201).send({ epoch });
  });

  // Distributing an epoch divides its dividend pool by each participant's contribution
  // score, and nothing computes a participant's per-epoch contribution (its jobs, reputation,
  // activity and votes in the epoch; jobs and votes are recorded, the per-epoch score is not).
  // This route drew those inputs from Math.random() and then DISTRIBUTED the epoch on them: a
  // write that shared the fund out by chance. Boards N34 and N46 (money floor): it answers 501
  // not_available BEFORE anything is read, scored or written, so the epoch is left exactly as it
  // was. There is no demo path: the SWF stays a design artifact and its money routes stay 501
  // (steward ruling, operator item 69; economics #3315).
  app.post<{ Params: { epochId: string } }>("/api/swf/epochs/:epochId/distribute", async (_req, reply) =>
    reply.code(501).send({
      error: "not_available",
      message:
        "Per-epoch contribution scores (each participant's jobs, reputation, activity and votes in this epoch) " +
        "are not computed on this gateway, " +
        "so the epoch was not scored or distributed: without them, every participant's share would come " +
        "from random numbers.",
      see: ["GET /api/swf/epochs/:epochId", "GET /api/swf/accruals"],
    }),
  );

  // ── Accruals ──────────────────────────────────────────────────

  app.get<{ Querystring: { epochId?: string } }>(
    "/api/swf/accruals",
    async (req) => {
      if (req.query.epochId) {
        const accruals = swfService.getAccrualsForEpoch(req.query.epochId);
        return { accruals, total: accruals.length };
      }
      // Return current epoch accruals by default
      const active = swfService.getActiveEpoch();
      if (!active) return { accruals: [], total: 0 };
      const accruals = swfService.getAccrualsForEpoch(active.id);
      return { accruals, total: accruals.length };
    },
  );

  // ── Claims ────────────────────────────────────────────────────

  app.post("/api/swf/claims", async (req, reply) => {
    const body = (req.body ?? {}) as {
      claimId?: string;
      chain?: string;
    };

    if (!body.claimId) {
      return reply.code(400).send({
        error: "bad_request",
        message: "claimId is required",
      });
    }

    try {
      const claim = swfService.submitClaim(body.claimId, body.chain);
      return reply.code(201).send({ claim });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: "conflict", message });
    }
  });

  app.get<{ Params: { claimId: string } }>(
    "/api/swf/claims/:claimId",
    async (req, reply) => {
      // Find the claim through participant claims
      const participants = swfService.listParticipants();
      for (const p of participants) {
        const claims = swfService.getClaimsForParticipant(p.id);
        const found = claims.find((c) => c.id === req.params.claimId);
        if (found) return { claim: found };
      }
      return reply.code(404).send({
        error: "not_found",
        message: `Claim ${req.params.claimId} not found`,
      });
    },
  );

  // ── Governance: Proposals ─────────────────────────────────────

  app.get<{ Querystring: { status?: string } }>(
    "/api/swf/proposals",
    async (req) => {
      const proposals = swfService.listProposals({
        status: req.query.status as any,
      });
      return { proposals, total: proposals.length };
    },
  );

  app.post("/api/swf/proposals", async (req, reply) => {
    const body = (req.body ?? {}) as {
      proposer?: string;
      title?: string;
      description?: string;
      proposedStrategy?: SWFAllocationStrategy;
    };

    if (!body.proposer || !body.title || !body.description || !body.proposedStrategy) {
      return reply.code(400).send({
        error: "bad_request",
        message: "proposer, title, description, and proposedStrategy are required",
      });
    }

    try {
      const proposal = swfService.createProposal({
        proposer: body.proposer,
        title: body.title,
        description: body.description,
        proposedStrategy: body.proposedStrategy,
      });
      return reply.code(201).send({ proposal });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: "conflict", message });
    }
  });

  app.get<{ Params: { proposalId: string } }>(
    "/api/swf/proposals/:proposalId",
    async (req, reply) => {
      const proposal = swfService.getProposal(req.params.proposalId);
      if (!proposal) {
        return reply.code(404).send({
          error: "not_found",
          message: `Proposal ${req.params.proposalId} not found`,
        });
      }
      const votes = swfService.getVotesForProposal(req.params.proposalId);
      return { proposal, votes, voteCount: votes.length };
    },
  );

  // ── Governance: Voting ────────────────────────────────────────

  app.post<{ Params: { proposalId: string } }>(
    "/api/swf/proposals/:proposalId/vote",
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        participantId?: string;
        vote?: string;
        weight?: number;
      };

      if (!body.participantId || !body.vote) {
        return reply.code(400).send({
          error: "bad_request",
          message: "participantId and vote are required",
        });
      }

      // A vote is cast by the participant's own proven wallet; only the admin sets a weight.
      const admin = isAdminCaller(req);
      if (!admin) {
        const wallet = provenWalletOf(req);
        const participant = swfService.getParticipant(body.participantId);
        if (wallet === null || participant === null || participant.walletAddress.toLowerCase() !== wallet) {
          return reply.code(403).send(NOT_YOUR_PARTICIPANT);
        }
      }

      try {
        const vote = swfService.castVote({
          proposalId: req.params.proposalId,
          participantId: body.participantId,
          vote: body.vote as "yes" | "no" | "abstain",
          weight: admin ? body.weight : undefined,
        });
        return reply.code(201).send({ vote });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  app.post<{ Params: { proposalId: string } }>(
    "/api/swf/proposals/:proposalId/execute",
    async (req, reply) => {
      try {
        // Tally first, then execute if passed
        const tallied = swfService.tallyProposal(req.params.proposalId);
        if (tallied.status === "passed") {
          const executed = swfService.executeProposal(req.params.proposalId);
          return { proposal: executed, action: "executed" };
        }
        return { proposal: tallied, action: "rejected" };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  // ── Forecast-Driven Allocation ──────────────────────────────────

  app.post<{ Params: { epochId: string } }>(
    "/api/swf/epochs/:epochId/forecast-allocate",
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        demands?: SWFDemandForecast[];
      };

      if (!body.demands || !Array.isArray(body.demands) || body.demands.length === 0) {
        return reply.code(400).send({
          error: "bad_request",
          message: "demands array is required (from BountyService.getTopDemand or manual input)",
        });
      }

      try {
        const result = swfService.computeForecastAllocation(
          req.params.epochId,
          body.demands,
        );
        return { forecastAllocation: result };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  // ── Equity Portfolio ──────────────────────────────────────────

  app.get("/api/swf/equity/portfolio", async () => {
    return { portfolio: swfService.getEquityPortfolio() };
  });

  app.get<{ Params: { positionId: string } }>(
    "/api/swf/equity/:positionId",
    async (req, reply) => {
      const positions = swfService.getEquityPortfolio().positions;
      const position = positions.find((p) => p.id === req.params.positionId);
      if (!position) {
        return reply.code(404).send({
          error: "not_found",
          message: `Equity position ${req.params.positionId} not found`,
        });
      }
      const revenues = swfService.getEquityRevenues(req.params.positionId);
      return { position, revenues, revenueCount: revenues.length };
    },
  );

  // Activating a position marks its capital deployed, and recording revenue took a caller's
  // `protocolFee` as the fund's income. Nothing funds the SWF, so both answer 501 before anything
  // is read or written (astra EC2 F1; operator item 69).
  app.post<{ Params: { positionId: string } }>("/api/swf/equity/:positionId/activate", async (_req, reply) =>
    reply.code(501).send(unfunded("Activating an equity position would mark capital as deployed")),
  );

  app.post("/api/swf/equity/record-revenue", async (_req, reply) =>
    reply.code(501).send(unfunded("Recording equity revenue would take a caller-supplied protocolFee as the fund's income")),
  );

  // ── Term Sheet Negotiation ──────────────────────────────────────

  app.post("/api/swf/terms/propose", async (req, reply) => {
    const body = (req.body ?? {}) as {
      capabilityType?: string;
      operatorId?: string;
      equityTier?: string;
      seedAmount?: number;
      costModel?: SWFOperatorCostModel;
    };

    // The PROPOSER (caller) and the OPERATOR (target) are distinct.
    // Term sheets are proposed BY a sponsor/investor TO an operator.
    // We require auth, validate types, rate limit, and audit-log both parties.
    const proposerId = (req as any).operatorId ?? (req as any).userId;
    if (!proposerId) {
      return reply.code(401).send({ error: "authentication_required" });
    }

    // Rate limit: 5 term sheets per proposer per 10 minutes (anti-spam)
    const { checkCallerRate } = await import("../middleware/security-hardening.js");
    if (!checkCallerRate(proposerId, "swf_propose", 5, 600_000)) {
      return reply.code(429).send({
        error: "rate_limited",
        message: "Too many term sheet proposals. Try again in 10 minutes.",
      });
    }

    // Type guards on all body fields (prevents NoSQL-style object injection)
    if (typeof body.capabilityType !== "string") {
      return reply.code(400).send({ error: "invalid_type", message: "capabilityType must be a string" });
    }
    if (typeof body.operatorId !== "string") {
      return reply.code(400).send({ error: "invalid_type", message: "operatorId must be a string" });
    }
    if (typeof body.seedAmount !== "number" || body.seedAmount <= 0 || body.seedAmount > 10_000_000) {
      return reply.code(400).send({
        error: "invalid_seed_amount",
        message: "seedAmount must be a positive number under 10,000,000",
      });
    }

    if (!body.equityTier || !body.costModel) {
      return reply.code(400).send({
        error: "bad_request",
        message: "capabilityType, operatorId, equityTier, seedAmount, and costModel are required",
      });
    }

    try {
      const termSheet = swfService.proposeTermSheet({
        capabilityType: body.capabilityType,
        operatorId: body.operatorId,
        equityTier: body.equityTier as SWFEquityTier,
        seedAmount: body.seedAmount,
        costModel: body.costModel,
      });

      // Audit log records both parties for forensics
      try {
        const { auditService } = await import("../services/audit-service.js");
        auditService.log({
          eventType: "swf.term_sheet.proposed",
          actor: proposerId,
          resourceType: "swf_term_sheet",
          resourceId: termSheet.id,
          action: "propose",
          metadata: {
            targetOperator: body.operatorId,
            capabilityType: body.capabilityType,
            seedAmount: body.seedAmount,
            equityTier: body.equityTier,
          },
          ip: req.ip,
        });
      } catch { /* non-fatal */ }
      return reply.code(201).send({ termSheet });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: "conflict", message });
    }
  });

  app.post<{ Params: { termSheetId: string } }>(
    "/api/swf/terms/:termSheetId/counter",
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        counterRevenueShareBps?: number;
        counterMaturityMultiplier?: number;
        reason?: string;
      };

      if (!body.counterRevenueShareBps || !body.counterMaturityMultiplier || !body.reason) {
        return reply.code(400).send({
          error: "bad_request",
          message: "counterRevenueShareBps, counterMaturityMultiplier, and reason are required",
        });
      }

      try {
        const termSheet = swfService.counterTermSheet({
          termSheetId: req.params.termSheetId,
          counterRevenueShareBps: body.counterRevenueShareBps,
          counterMaturityMultiplier: body.counterMaturityMultiplier,
          reason: body.reason,
        });
        return { termSheet };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  // Accepting a term sheet created an equity position from its seed amount: deployed capital the
  // fund never had. 501 before anything is read or written (astra EC2 F1; operator item 69).
  // Proposing, countering and rejecting move no money and stay available.
  app.post<{ Params: { termSheetId: string } }>("/api/swf/terms/:termSheetId/accept", async (_req, reply) =>
    reply.code(501).send(unfunded("Accepting a term sheet would create an equity position from its seed amount")),
  );

  app.post<{ Params: { termSheetId: string } }>(
    "/api/swf/terms/:termSheetId/reject",
    async (req, reply) => {
      const body = (req.body ?? {}) as { reason?: string };
      try {
        const termSheet = swfService.rejectTermSheet(req.params.termSheetId, body.reason);
        return { termSheet };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(409).send({ error: "conflict", message });
      }
    },
  );

  app.get<{ Querystring: { status?: string; operatorId?: string; capabilityType?: string } }>(
    "/api/swf/terms",
    async (req) => {
      const terms = swfService.listTermSheets({
        status: req.query.status as any,
        operatorId: req.query.operatorId,
        capabilityType: req.query.capabilityType,
      });
      return { termSheets: terms, total: terms.length };
    },
  );

  app.get<{ Params: { termSheetId: string } }>(
    "/api/swf/terms/:termSheetId",
    async (req, reply) => {
      const sheet = swfService.getTermSheet(req.params.termSheetId);
      if (!sheet) {
        return reply.code(404).send({
          error: "not_found",
          message: `Term sheet ${req.params.termSheetId} not found`,
        });
      }
      return { termSheet: sheet };
    },
  );
}
