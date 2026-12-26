/**
 * Settlement routes — batch settlement via ERC-4337 + evidence-to-settlement flow.
 *
 * POST /api/settlement/submit        — Submit a settlement intent to the batch queue (administrator)
 * POST /api/settlement/flush         — Manually flush all pending intents (epoch settlement; administrator)
 * GET  /api/settlement/status        — Queue status (pending ops, total value, age)
 * GET  /api/settlement/epochs        — Epoch history (past settlements)
 * POST /api/settlement/release       — Release a milestone of the job's own escrow (administrator)
 * GET  /api/settlement/:jobId        — Settlement status for a completed job
 * GET  /api/evidence/:jobId          — Evidence bundle details for a job
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { isAddress, type Address, type Hex } from "viem";
import type { Result } from "@pcc/spec";
import type { OracleAttestation } from "@pcc/contracts";
import { pipelineTelemetry } from "../telemetry.js";
import { getRepos } from "../db.js";
import { getSettlementService } from "../services/settlement-service.js";
import {
  buildCanonicalEvidenceEnvelope,
  isEvidenceHashForm,
} from "../services/evidence-envelope.js";
import { getSettlementFacade } from "../facades/index.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { escrowForJob } from "../services/scope-acceptance.js";
import { isBuyerFundedEscrowRow } from "../services/buyer-funded-escrow.js";
import { withSignerLock } from "../contracts/signer-lock.js";
import { resolveEscrowDispute } from "../contracts/protocol-client.js";
import { getDisputeV2, getEscrowStateV2, getMilestoneV2, isWriteEnabled, waitForReceipt } from "../contracts/escrow-client.js";
import { adminOnlySpend, takeServerSpend } from "../services/server-spend.js";
import { serverSpendCallerOf } from "../services/server-spend-caller.js";
import { buildSettlementStatusRead, loadLegacySettlement } from "../readmodels/legacy-settlement.js";
import { JOB_READ_REFUSAL } from "../readmodels/job-execution.js";
import { gateJobRead, refuseJobRead } from "../readmodels/job-read-gate.js";
import {
  isBatchEnabled,
  getSmartAccountAddress,
  submitSettlement,
  flushSettlements,
  getQueueStatus,
  getEpochHistory,
} from "../contracts/batch-settlement.js";

type JobEscrowLookup =
  | { ok: true; address: string; version: string | null }
  | { ok: false; status: number; body: Record<string, string> };

const JOB_ESCROW_NOT_FOUND = { error: "job_escrow_not_found", message: "No on-chain escrow of this server belongs to this job." };

/**
 * The on-chain escrow this server created for `jobId`, found through its negotiation session's CWM
 * (escrowForJob). A `named` address that is not that escrow is answered like a missing one. Reads only.
 */
function jobOwnEscrow(jobId: string, named?: unknown): JobEscrowLookup {
  let escrow: ReturnType<typeof escrowForJob>;
  try {
    escrow = escrowForJob(jobId);
  } catch {
    return { ok: false, status: 503, body: { error: "escrow_lookup_unavailable", message: "The job's escrow could not be read. Nothing was sent." } };
  }
  const address = escrow?.contractAddress;
  if (!escrow || typeof address !== "string" || !isAddress(address, { strict: false })) {
    return { ok: false, status: 404, body: JOB_ESCROW_NOT_FOUND };
  }
  if (named !== undefined && (typeof named !== "string" || named.toLowerCase() !== address.toLowerCase())) {
    return { ok: false, status: 404, body: JOB_ESCROW_NOT_FOUND };
  }
  const version = (escrow as { version?: string | null }).version ?? null;
  if (isBuyerFundedEscrowRow({ version })) {
    return { ok: false, status: 409, body: { error: "escrow_buyer_funded", message: "Buyer-funded escrows do not use gateway-key settlement writes." } };
  }
  return { ok: true, address, version };
}

const sameAddress = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * The on-chain dispute of one milestone of a job's escrow, and whether its challenger has a part in
 * the order: the escrow's payer, its arbiter, or the milestone's operator. Anybody else filed it
 * from outside the order.
 */
async function readJobDispute(address: string, milestoneIndex: number) {
  const [state, milestone, dispute] = await Promise.all([
    getEscrowStateV2(address as Address),
    getMilestoneV2(milestoneIndex, address as Address),
    getDisputeV2(milestoneIndex, address as Address),
  ]);
  const disputed = milestone.statusName === "Disputed" || !/^0x0{40}$/i.test(dispute.challenger);
  const party = [state.payer, state.arbiter, milestone.operator].some((p) => sameAddress(dispute.challenger, p));
  return {
    milestoneStatus: milestone.statusName,
    dispute: disputed
      ? {
          challenger: dispute.challenger,
          filedBy: party ? ("party" as const) : ("outside_the_order" as const),
          bond: dispute.challengerBond,
          reason: dispute.reason,
          resolved: dispute.resolved,
          challengerWon: dispute.challengerWon,
        }
      : null,
  };
}

function sendResult<T>(reply: FastifyReply, result: Result<T>): unknown {
  if (result.success) return result.data;
  return reply.code(result.error.httpStatus).send({
    error: result.error.code,
    message: result.error.message,
    ...(result.error.details ? { details: result.error.details } : {}),
  });
}

export async function settlementRoutes(app: FastifyInstance) {
  const settlementFacade = getSettlementFacade();
  // ── Status ────────────────────────────────────────────────────────

  app.get("/api/settlement/status", async () => {
    const status = getQueueStatus();
    return {
      ...status,
      // bigint → string for JSON serialization
      totalValue: status.totalValue.toString(),
      smartAccountAddress: getSmartAccountAddress() ?? null,
    };
  });

  // ── Epoch history ─────────────────────────────────────────────────

  app.get("/api/settlement/epochs", async () => {
    const epochs = getEpochHistory();
    return { epochs };
  });

  // ── Submit intent ─────────────────────────────────────────────────

  app.post<{
    Body: {
      intentId: string;
      agentId: string;
      escrowAddress: string;
      operation: {
        type: string;
        milestoneIndex?: number;
        evidenceHash?: string;
        attestationHash?: string;
        bond?: string;
        reason?: string;
      };
      usdcValue?: string;
    };
  }>("/api/settlement/submit", async (req, reply) => {
    if (!isAdminCaller(req)) {
      const refusal = adminOnlySpend("settlement_batch");
      return reply.status(refusal.status).send(refusal.body);
    }
    if (!isBatchEnabled()) {
      return reply.status(503).send({
        error: "batch_disabled",
        message: "Batch settlement is not configured. Set PCC_BUNDLER_URL to enable.",
      });
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body) {
      return reply.status(400).send({ error: "Request body is required" });
    }

    const { intentId, agentId, escrowAddress, operation, usdcValue } = body as any;

    if (!intentId || !agentId || !escrowAddress || !operation?.type) {
      return reply.status(400).send({
        error: "Missing required fields: intentId, agentId, escrowAddress, operation.type",
      });
    }

    if (!isAddress(escrowAddress)) {
      return reply.status(400).send({ error: "Invalid escrowAddress" });
    }

    try {
      // Validate usdcValue before BigInt conversion
      if (usdcValue !== undefined && usdcValue !== null) {
        const raw = String(usdcValue);
        if (!/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(raw)) {
          return reply.status(400).send({ error: "Invalid usdcValue — must be a numeric or hex string" });
        }
      }

      // Parse the operation into the correct typed shape
      const parsedOp = parseOperation(operation);

      const opId = submitSettlement({
        intentId,
        agentId,
        escrowAddress: escrowAddress as Address,
        operation: parsedOp,
        usdcValue: usdcValue ? (() => { try { return BigInt(usdcValue); } catch { return undefined; } })() : undefined,
      });

      const status = getQueueStatus();

      return {
        operationId: opId,
        intentId,
        queued: true,
        queueStatus: {
          pending: status.pending,
          totalValue: status.totalValue.toString(),
        },
      };
    } catch (err) {
      return reply.status(400).send({
        error: "invalid_operation",
        message: err instanceof Error ? err.message : "Failed to parse operation",
      });
    }
  });

  // ── Release milestone (evidence-to-settlement) ────────────────────

  app.post<{
    Body: {
      jobId: string;
      milestoneIndex?: number;
      contractAddress?: string;
      attestation: OracleAttestation;
    };
  }>("/api/settlement/release", async (req, reply) => {
    // The server's key sends the release, so only the administrator may ask, and only for the
    // escrow that belongs to the job. Every check runs before anything is sent or recorded, so a
    // refused call leaves nothing behind.
    if (!isAdminCaller(req)) {
      const refusal = adminOnlySpend("settlement_release");
      return reply.status(refusal.status).send(refusal.body);
    }
    const body = req.body as {
      jobId?: string;
      milestoneIndex?: number;
      contractAddress?: string;
      attestation?: OracleAttestation;
    } | undefined;

    if (typeof body?.jobId !== "string" || body.jobId.length === 0) {
      return reply.status(400).send({ error: "jobId is required" });
    }
    if (!body.attestation || !body.attestation.escrowAddress) {
      return reply.status(400).send({
        error: "attestation_required",
        message:
          "An oracle-signed attestation is required. Submit the same struct that was used for submitAttestation.",
      });
    }
    const milestoneIndex = body.milestoneIndex ?? 0;
    if (!Number.isSafeInteger(milestoneIndex) || milestoneIndex < 0) {
      return reply.status(400).send({ error: "invalid_milestone_index", message: "milestoneIndex must be a whole number from 0." });
    }

    const own = jobOwnEscrow(body.jobId, body.contractAddress);
    if (!own.ok) return reply.status(own.status).send(own.body);
    const jobEscrow = own.address;
    if (own.version === "v3") {
      return reply.status(409).send({ error: "escrow_version_unsupported", message: "This job's escrow releases through its own approval route, not this one." });
    }
    if (!sameAddress(body.attestation.escrowAddress, jobEscrow)) {
      return reply.status(400).send({ error: "attestation_escrow_mismatch", message: "The attestation names another escrow than the job's own." });
    }
    try {
      if (getRepos().jobs.findById(body.jobId)?.status === "settled") {
        return reply.status(409).send({ error: "already_settled", message: "This job is already settled." });
      }
    } catch {
      return reply.status(503).send({ error: "job_unreadable", message: "The job could not be read. Nothing was sent." });
    }

    const limited = takeServerSpend("settlement_release", serverSpendCallerOf(req));
    if (limited) return reply.status(limited.status).send(limited.body);

    const result = await getSettlementService().releaseMilestone(body.jobId, milestoneIndex, body.attestation, jobEscrow);

    if (result.status === "failed") {
      return reply.status(result.error === "already_settled" ? 409 : 502).send({
        error: result.error === "already_settled" ? "already_settled" : "release_failed",
        message: result.error,
        jobId: result.jobId,
        ...(result.txHash ? { txHash: result.txHash } : {}),
      });
    }

    // No SWF accrual here. The fund's ledger is in memory and the escrow routes no share of a release to it,
    // so any accrual would record money that never moved (this used to accrue a constant 1000 for every
    // release, whatever was paid). The SWF's accrual helper (routes/swf.ts) is for a real flow into the fund, once one exists.

    // "released" only for a mined, successful receipt; "submitted" when it was sent but not seen mined (202).
    return reply.status(result.status === "released" ? 200 : 202).send({
      txHash: result.txHash,
      status: result.status,
      jobId: result.jobId,
      milestoneIndex,
      escrowAddress: jobEscrow,
    });
  });

  // ── Disputes on a job's own escrow ─────────────────────────────────
  //
  // GET shows a milestone's on-chain dispute to the job's parties and the administrator, with
  // `filedBy: "outside_the_order"` when its challenger is none of the escrow's payer, arbiter or the
  // milestone's operator. POST resolve-dispute is the administrator's one route to resolve such a
  // dispute on the chain, as the escrow's arbiter; it is sent inside the signer's lock and counts as
  // resolved only once its receipt is mined.

  app.get<{ Params: { jobId: string; milestoneIndex: string } }>("/api/settlement/:jobId/dispute/:milestoneIndex", async (req, reply) => {
    const { jobId } = req.params;
    const gate = gateJobRead(req, jobId);
    if (!gate.ok) return refuseJobRead(reply, gate, JOB_ESCROW_NOT_FOUND);
    const milestoneIndex = Number(req.params.milestoneIndex);
    if (!/^[0-9]+$/.test(req.params.milestoneIndex) || !Number.isSafeInteger(milestoneIndex)) {
      return reply.status(400).send({ error: "invalid_milestone_index", message: "milestoneIndex must be a whole number from 0." });
    }
    const own = jobOwnEscrow(jobId);
    if (!own.ok) return reply.status(own.status).send(own.body);
    try {
      return { jobId, milestoneIndex, escrowAddress: own.address, ...(await readJobDispute(own.address, milestoneIndex)) };
    } catch {
      return reply.status(502).send({ error: "dispute_read_failed", message: "The escrow's dispute could not be read from the chain." });
    }
  });

  app.post<{
    Body: { jobId?: string; milestoneIndex?: number; outcome?: "release" | "refund" };
  }>("/api/settlement/resolve-dispute", async (req, reply) => {
    if (!isAdminCaller(req)) {
      const refusal = adminOnlySpend("dispute_resolution");
      return reply.status(refusal.status).send(refusal.body);
    }
    const body = (req.body ?? {}) as { jobId?: unknown; milestoneIndex?: unknown; outcome?: unknown };
    if (typeof body.jobId !== "string" || body.jobId.length === 0) {
      return reply.status(400).send({ error: "jobId is required" });
    }
    const milestoneIndex = body.milestoneIndex ?? 0;
    if (typeof milestoneIndex !== "number" || !Number.isSafeInteger(milestoneIndex) || milestoneIndex < 0) {
      return reply.status(400).send({ error: "invalid_milestone_index", message: "milestoneIndex must be a whole number from 0." });
    }
    if (body.outcome !== "release" && body.outcome !== "refund") {
      return reply.status(400).send({
        error: "outcome_required",
        message: 'outcome must be "release" (the milestone goes to its operator) or "refund" (the payer is refunded).',
      });
    }
    const own = jobOwnEscrow(body.jobId);
    if (!own.ok) return reply.status(own.status).send(own.body);
    if (!isWriteEnabled()) {
      return reply.status(503).send({ error: "write_disabled", message: "Write operations are not available — PCC_GATEWAY_PRIVATE_KEY is not configured." });
    }

    // The dispute is read inside the signer's lock, so a call that waited for it sees a dispute that
    // the call before it resolved, and sends nothing.
    const challengerWon = body.outcome === "refund";
    type Outcome = { refused: { status: number; body: Record<string, string> } } | { txHash: string; mined: string } | null;
    const result: Outcome = await withSignerLock(async (): Promise<Outcome> => {
      let read: Awaited<ReturnType<typeof readJobDispute>>;
      try {
        read = await readJobDispute(own.address, milestoneIndex);
      } catch {
        return { refused: { status: 502, body: { error: "dispute_read_failed", message: "The escrow's dispute could not be read from the chain. Nothing was sent." } } };
      }
      if (!read.dispute || read.milestoneStatus !== "Disputed" || read.dispute.resolved) {
        return { refused: { status: 409, body: { error: "no_open_dispute", message: "This milestone has no open dispute." } } };
      }
      if (read.dispute.filedBy !== "outside_the_order") {
        return { refused: { status: 409, body: { error: "dispute_filed_by_party", message: "This dispute was filed by a party to the order; this route resolves only a dispute filed from outside it." } } };
      }
      const sent = await resolveEscrowDispute(own.address as Address, milestoneIndex, challengerWon);
      const mined = await waitForReceipt(sent.transactionHash as Hex);
      return { txHash: sent.transactionHash, mined: mined.status };
    }).catch(() => null);
    if (!result) {
      return reply.status(502).send({ error: "resolve_failed", message: "The resolution could not be sent." });
    }
    if ("refused" in result) return reply.status(result.refused.status).send(result.refused.body);
    if (result.mined === "reverted") {
      return reply.status(502).send({ error: "resolve_reverted", message: "The resolution was mined and reverted.", txHash: result.txHash });
    }
    return reply.status(result.mined === "success" ? 200 : 202).send({
      jobId: body.jobId,
      milestoneIndex,
      escrowAddress: own.address,
      outcome: body.outcome,
      txHash: result.txHash,
      status: result.mined === "success" ? "resolved" : "submitted",
    });
  });

  // ── Settlement status for a job ───────────────────────────────────
  //
  // A projection of the execution read model's settlement axis (legacy-settlement.ts):
  // `settled` is true only when a settlement read confirms this job's release; no gateway
  // record does (a milestone record saying released is `reported_released`, with
  // `settled: false`). A mock escrow is `simulated`, and `status` uses the same vocabulary as
  // GET /api/jobs/:jobId/settlement. The job row's own status is `jobStatus`. Read behind
  // #353's identity-first object authorization (see loadLegacySettlement).

  app.get<{ Params: { jobId: string } }>("/api/settlement/:jobId", async (req, reply) => {
    // Guard against routes that look like ":jobId" matching "status", "epochs", "submit", etc.
    const { jobId } = req.params;
    if (["status", "epochs", "submit", "flush", "release"].includes(jobId)) {
      return reply.status(404).send({ error: "not_found" });
    }

    const loaded = loadLegacySettlement(req, jobId);
    if (loaded.kind === "unauthenticated" || loaded.kind === "identity_unverified") {
      const refusal = JOB_READ_REFUSAL[loaded.kind];
      return reply.status(refusal.status).send(refusal.body);
    }
    if (loaded.kind === "unavailable") {
      return reply.status(503).send({
        error: "read_model_unavailable",
        message: "The job record could not be read. Try again shortly.",
      });
    }
    if (loaded.kind === "not_found") {
      // The error code this route has always returned for an unknown job.
      return reply.status(404).send({ error: "SETTLEMENT_NOT_FOUND", message: `job '${jobId}' not found` });
    }
    reply.header("cache-control", "no-store");
    return buildSettlementStatusRead(loaded.job, loaded.sources, loaded.dto);
  });

  // ── Evidence bundle details for a job (or bundle bytes by hash) ───
  //
  // Two lookups share this route:
  //   1. HASH-form param (`sha256:<64hex>` / `0x<64hex>` / bare 64-hex) —
  //      the verification-oracle path. The oracle fetches
  //      `GET /api/evidence/:evidenceHash`, re-hashes the RAW response bytes
  //      to the committed hash, and fails closed on mismatch (pcc-oracle
  //      evidence-checker.ts). So this branch serves the CANONICAL ENVELOPE
  //      verbatim (raw string body, not a re-serialized DTO): deterministic
  //      bytes containing the events — source.simulated / payload.mock ride
  //      inside, which is what the oracle's authenticity-of-origin floor
  //      (pcc-oracle PR #15) reads. Before this branch existed the param was
  //      treated as a jobId, so every oracle evidence fetch 404'd.
  //   2. Anything else — the original jobId lookup (unchanged), also the
  //      fallback when no bundle matches the hash.

  app.get<{ Params: { jobId: string } }>("/api/evidence/:jobId", async (req, reply) => {
    const param = req.params.jobId;

    if (isEvidenceHashForm(param)) {
      const repos = getRepos();
      const bundle = repos.evidence.findByHash(param);
      if (bundle) {
        const events = repos.evidence.findEventsByBundle(bundle.id);
        const canonical = buildCanonicalEvidenceEnvelope(
          {
            id: bundle.id,
            jobId: bundle.jobId,
            stepId: bundle.stepId,
            kernelId: bundle.kernelId,
            assuranceTier: bundle.assuranceTier,
            createdAt: bundle.createdAt,
            kernelSignature: bundle.kernelSignature,
          },
          events.map((e) => ({
            id: e.id,
            type: e.type,
            timestamp: e.timestamp,
            source: e.source,
            payload: e.payload,
            hash: e.hash,
          })),
        );
        // Raw string body — Fastify must NOT re-serialize (key order and
        // whitespace are load-bearing for the oracle's byte re-hash).
        return reply.type("application/json; charset=utf-8").send(canonical);
      }
      // No bundle with that hash — fall through to the jobId lookup so a
      // hypothetical hash-shaped jobId keeps its pre-existing behavior.
    }

    // The job-id form reads a job's evidence, so it is object-authorized (F3). The hash
    // form above is content-addressed (the oracle fetches by the committed hash).
    const gate = gateJobRead(req, param);
    if (!gate.ok) {
      return refuseJobRead(reply, gate, { error: "SETTLEMENT_NOT_FOUND", message: `evidence '${param}' not found` });
    }
    const result = await settlementFacade.getJobEvidence(param);
    return sendResult(reply, result);
  });

  // ── Flush (manual epoch settlement) ───────────────────────────────

  app.post("/api/settlement/flush", async (req, reply) => {
    if (!isAdminCaller(req)) {
      const refusal = adminOnlySpend("settlement_batch");
      return reply.status(refusal.status).send(refusal.body);
    }
    if (!isBatchEnabled()) {
      return reply.status(503).send({
        error: "batch_disabled",
        message: "Batch settlement is not configured. Set PCC_BUNDLER_URL to enable.",
      });
    }

    try {
      const summary = await flushSettlements();
      pipelineTelemetry.emit("epoch-" + summary.epochId, "settlement_claim", "completed", { metadata: { epochId: summary.epochId, totalIntents: summary.totalIntents } });
      return {
        epoch: summary.epochId,
        totalIntents: summary.totalIntents,
        batches: summary.batches.length,
        batchDetails: summary.batches.map((b) => ({
          userOpHash: b.userOpHash,
          operationCount: b.operationCount,
          trigger: b.trigger,
        })),
        byAgent: summary.byAgent,
        byOperation: summary.byOperation,
        duration: summary.completedAt - summary.startedAt,
      };
    } catch (err) {
      return reply.status(502).send({
        error: "flush_failed",
        message: err instanceof Error ? err.message : "Failed to flush settlements",
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseOperation(op: Record<string, unknown>) {
  switch (op.type) {
    case "release":
      if (op.milestoneIndex == null) throw new Error("milestoneIndex required for release");
      if (!op.attestation) throw new Error("attestation required for release");
      return {
        type: "release" as const,
        milestoneIndex: Number(op.milestoneIndex),
        attestation: op.attestation as OracleAttestation,
      };

    case "submitEvidence":
      if (op.milestoneIndex == null || !op.evidenceHash)
        throw new Error("milestoneIndex and evidenceHash required for submitEvidence");
      return {
        type: "submitEvidence" as const,
        milestoneIndex: Number(op.milestoneIndex),
        evidenceHash: op.evidenceHash as Hex,
      };

    case "submitAttestation":
      if (op.milestoneIndex == null || !op.attestation)
        throw new Error("milestoneIndex and attestation struct required for submitAttestation");
      return {
        type: "submitAttestation" as const,
        milestoneIndex: Number(op.milestoneIndex),
        attestation: op.attestation as OracleAttestation,
      };

    case "depositBond":
      if (op.milestoneIndex == null) throw new Error("milestoneIndex required for depositBond");
      return { type: "depositBond" as const, milestoneIndex: Number(op.milestoneIndex) };

    case "fund":
      return { type: "fund" as const };

    case "fileDispute":
      if (op.milestoneIndex == null || !op.bond || !op.evidenceHash || !op.reason)
        throw new Error("milestoneIndex, bond, evidenceHash, reason required for fileDispute");
      {
        const bondStr = String(op.bond);
        if (!/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(bondStr)) {
          throw new Error("bond must be a numeric or hex string");
        }
        return {
          type: "fileDispute" as const,
          milestoneIndex: Number(op.milestoneIndex),
          bond: BigInt(bondStr),
          evidenceHash: op.evidenceHash as Hex,
          reason: op.reason as string,
        };
      }

    default:
      throw new Error(`Unknown operation type: ${op.type}`);
  }
}
