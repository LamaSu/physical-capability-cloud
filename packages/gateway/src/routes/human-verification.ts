/**
 * Human verification routes.
 *
 * POST /api/verification/submit             — Submit an evidence bundle for human verification
 * GET  /api/verification/assignments        — Get pending assignments for a verifier
 * GET  /api/verification/:requestId         — Get verification status
 * POST /api/verification/:requestId/respond — A verifier submits their verdict
 * POST /api/verification/:requestId/dispute — Minority verifier files a dispute
 */

import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import {
  VerifierSelector,
  type HumanVerificationRequest,
  type HumanVerificationResponse,
  type DisputeRecord,
  type VerifierNodeInfo,
} from "@pcc/verifier";
import { BoundedStore, OWNER_SHARE_OF, OwnerShareFullError, StoreFullError } from "../services/bounded-store.js";
import { offerCaller } from "../services/job-offer-event-rules.js";
import { isAdminCaller } from "../auth/admin-caller.js";

// ---------------------------------------------------------------------------
// In-memory stores (same pattern as other gateway routes)
// ---------------------------------------------------------------------------

interface StoredVerificationRequest {
  request: HumanVerificationRequest;
  /** The submitter's proven identity (offerCaller); never sent back. */
  submitter: string;
  assignedVerifiers: VerifierNodeInfo[];
  createdAt: string;
}

interface StoredResponse {
  verifierId: string;
  verdict: "match" | "no_match" | "inconclusive";
  notes?: string;
  signature: string;
  respondedAt: string;
}

// Entries, bytes and age are bounded; a full store refuses a new request with a
// named 503 and keeps every live one. Each submitter (by proven identity) holds at
// most its own share of the requests (OWNER_SHARE_OF), and is refused with a named
// 429 past it. Responses and disputes per request are bounded by the assigned
// verifiers, each of whom answers and disputes once.
const STORE_BOUNDS = { maxEntries: 10_000, maxBytes: 16 * 1024 * 1024, ttlMs: 24 * 60 * 60 * 1000 };
const verificationRequests = new BoundedStore<string, StoredVerificationRequest>("The verification request store", { ...STORE_BOUNDS, ownerShare: OWNER_SHARE_OF(STORE_BOUNDS) });
const verificationResponses = new BoundedStore<string, StoredResponse[]>("The verification response store", STORE_BOUNDS); // requestId → responses
const verificationDisputes = new BoundedStore<string, DisputeRecord[]>("The verification dispute store", STORE_BOUNDS); // requestId → disputes

// Text limits per field: a ref or CID names stored evidence, it never carries it.
const LIMITS: Record<string, number> = {
  bundleHash: 128, photoRef: 2048, referenceRef: 2048, verifierId: 128, disputerId: 128,
  signature: 1024, notes: 2000, reason: 2000, evidenceCid: 256,
};
const POOL_SIZE = 10;

/** The first field that is present but not text within its limit, or null. */
function oversizedField(body: Record<string, unknown>, fields: string[]): string | null {
  for (const field of fields) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || v.length > LIMITS[field]) return field;
  }
  return null;
}

function fieldRefusal(field: string) {
  return { error: "invalid_field", field, message: `\`${field}\` must be text of at most ${LIMITS[field]} characters.` };
}

function storeFull(err: StoreFullError) {
  return { error: "verification_store_full", message: err.message };
}

/**
 * Who may read a request: its submitter (by proven identity) or the
 * administrator. The verifiers of the pool have no identity a caller can prove,
 * so answering and disputing for them, and listing their assignments, are the
 * administrator's. Anybody else gets the answer of a request that does not exist.
 */
function mayRead(req: Parameters<typeof isAdminCaller>[0], stored: StoredVerificationRequest): boolean {
  return isAdminCaller(req) || offerCaller(req as never)?.identity === stored.submitter;
}

/** Test-only: empty the stores. */
export function __resetHumanVerificationStores(): void {
  verificationRequests.clear();
  verificationResponses.clear();
  verificationDisputes.clear();
}

/** Test-only: what the stores hold. */
export function __humanVerificationStoreSizes(): { entries: number; bytes: number } {
  return {
    entries: verificationRequests.size + verificationResponses.size + verificationDisputes.size,
    bytes: verificationRequests.heldBytes + verificationResponses.heldBytes + verificationDisputes.heldBytes,
  };
}

// Default pool of verifier nodes available for selection
// (In production these would be fetched from a registry; here we seed a mock pool)
function getMockVerifierPool(): VerifierNodeInfo[] {
  const pool: VerifierNodeInfo[] = [];
  for (let i = 0; i < 10; i++) {
    pool.push({
      id: `verifier_${i}`,
      endpoint: `http://verifier-${i}.internal/verify`,
      publicKey: randomBytes(32).toString("hex"),
      stake: 1000 + i * 500,
      reputation: 8000 + i * 100, // 0-10000 scale
      status: "online",
    });
  }
  return pool;
}

const selector = new VerifierSelector();

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export async function humanVerificationRoutes(app: FastifyInstance) {
  /**
   * POST /api/verification/submit
   *
   * Body: { bundleHash, photoRef, referenceRef, comparisonScore?, verifierCount? }
   *
   * Creates a HumanVerificationRequest, selects verifiers, stores in DB.
   * Returns: { requestId, assignedVerifiers }
   */
  app.post<{
    Body: {
      bundleHash: string;
      photoRef: string;
      referenceRef: string;
      comparisonScore?: number;
      verifierCount?: number;
    };
  }>("/api/verification/submit", async (req, reply) => {
    const body = req.body as {
      bundleHash?: string;
      photoRef?: string;
      referenceRef?: string;
      comparisonScore?: number;
      verifierCount?: number;
    };

    if (!body?.bundleHash || !body.photoRef || !body.referenceRef) {
      return reply.status(400).send({
        error: "missing_required_fields",
        message: "bundleHash, photoRef, and referenceRef are required",
      });
    }
    const badField = oversizedField(body as Record<string, unknown>, ["bundleHash", "photoRef", "referenceRef"]);
    if (badField) return reply.status(400).send(fieldRefusal(badField));
    if (body.verifierCount !== undefined && !(Number.isInteger(body.verifierCount) && body.verifierCount >= 1 && body.verifierCount <= POOL_SIZE)) {
      return reply.status(400).send({ error: "invalid_field", field: "verifierCount", message: `\`verifierCount\` must be a whole number from 1 to ${POOL_SIZE}.` });
    }

    const caller = offerCaller(req as never);
    if (!caller) {
      return reply.status(403).send({ error: "proven_identity_required", message: "Submitting a verification needs an API key or a signed-in wallet." });
    }
    const verifierCount = body.verifierCount ?? 5;
    const requestId = `hvreq_${randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();

    const request: HumanVerificationRequest = {
      requestId,
      bundleHash: body.bundleHash,
      bundleData: JSON.stringify({ photoRef: body.photoRef, referenceRef: body.referenceRef }),
      requiredTier: 2,
      timestamp: now,
      requesterAddress: "0x0000000000000000000000000000000000000000",
      photoRef: body.photoRef,
      referenceRef: body.referenceRef,
      comparisonScore: body.comparisonScore,
      verifierCount,
    };

    // Select verifiers deterministically using the bundleHash as seed
    const pool = getMockVerifierPool();
    const assignedVerifiers = selector.selectVerifiers(
      request,
      pool,
      verifierCount,
      body.bundleHash,
    );

    try {
      verificationResponses.set(requestId, []);
      verificationDisputes.set(requestId, []);
      verificationRequests.set(requestId, {
        request,
        submitter: caller.identity,
        assignedVerifiers,
        createdAt: now,
      }, { owner: caller.identity });
    } catch (err) {
      if (!(err instanceof StoreFullError)) throw err;
      verificationResponses.delete(requestId);
      verificationDisputes.delete(requestId);
      if (err instanceof OwnerShareFullError) {
        return reply.status(429).send({ error: "verification_share_full", store: "verification requests", message: err.message });
      }
      return reply.status(503).send(storeFull(err));
    }

    return {
      requestId,
      assignedVerifiers: assignedVerifiers.map((v) => ({
        id: v.id,
        stake: v.stake,
        reputation: v.reputation,
      })),
      verifierCount: assignedVerifiers.length,
      status: "pending",
      createdAt: now,
    };
  });

  /**
   * GET /api/verification/assignments
   *
   * Query: ?verifierId=xxx
   *
   * Returns pending verification assignments for a given verifier.
   */
  app.get("/api/verification/assignments", async (req, reply) => {
    if (!isAdminCaller(req)) {
      return reply.status(403).send({ error: "admin_required", message: "Verifier assignments are the administrator's." });
    }
    const query = req.query as Record<string, string>;
    const verifierId = query.verifierId;

    if (!verifierId) {
      return reply.status(400).send({
        error: "missing_verifier_id",
        message: "verifierId query parameter is required",
      });
    }

    const assignments: Array<{
      requestId: string;
      photoRef: string;
      referenceRef: string;
      comparisonScore?: number;
      createdAt: string;
    }> = [];

    for (const [requestId, stored] of verificationRequests) {
      const isAssigned = stored.assignedVerifiers.some((v) => v.id === verifierId);
      if (!isAssigned) continue;

      // Check if this verifier has already responded
      const responses = verificationResponses.get(requestId) ?? [];
      const hasResponded = responses.some((r) => r.verifierId === verifierId);
      if (hasResponded) continue;

      assignments.push({
        requestId,
        photoRef: stored.request.photoRef,
        referenceRef: stored.request.referenceRef,
        comparisonScore: stored.request.comparisonScore,
        createdAt: stored.createdAt,
      });
    }

    return { verifierId, assignments, count: assignments.length };
  });

  /**
   * GET /api/verification/:requestId
   *
   * Returns the verification status: pending responses, consensus state, dispute status.
   */
  app.get<{ Params: { requestId: string } }>(
    "/api/verification/:requestId",
    async (req, reply) => {
      // Guard static route collision
      if (req.params.requestId === "assignments") {
        return reply.status(404).send({ error: "not_found" });
      }

      const { requestId } = req.params;
      const stored = verificationRequests.get(requestId);

      if (!stored || !mayRead(req, stored)) {
        return reply.status(404).send({ error: "not_found", requestId });
      }

      const responses = verificationResponses.get(requestId) ?? [];
      const disputes = verificationDisputes.get(requestId) ?? [];

      // Compute vote tally
      const tally: Record<string, number> = { match: 0, no_match: 0, inconclusive: 0 };
      for (const r of responses) {
        tally[r.verdict] = (tally[r.verdict] ?? 0) + 1;
      }

      const total = responses.length;
      const required = stored.request.verifierCount;
      const pendingCount = Math.max(0, required - total);

      // Determine consensus (simple majority >= 60%)
      let consensusVerdict: string | null = null;
      let consensusReached = false;
      for (const [verdict, count] of Object.entries(tally)) {
        if (required > 0 && count / required >= 0.6) {
          consensusVerdict = verdict;
          consensusReached = true;
          break;
        }
      }

      return {
        requestId,
        photoRef: stored.request.photoRef,
        referenceRef: stored.request.referenceRef,
        comparisonScore: stored.request.comparisonScore,
        assignedVerifierCount: stored.request.verifierCount,
        responsesReceived: total,
        pendingResponses: pendingCount,
        tally,
        consensusReached,
        consensusVerdict,
        disputes: disputes.map((d) => ({
          disputeId: d.disputeId,
          disputerId: d.disputerId,
          status: d.status,
          createdAt: d.createdAt,
        })),
        createdAt: stored.createdAt,
      };
    },
  );

  /**
   * POST /api/verification/:requestId/respond
   *
   * Body: { verifierId, verdict: "match"|"no_match"|"inconclusive", notes?, signature }
   *
   * Stores the response and checks if consensus has been reached.
   */
  app.post<{
    Params: { requestId: string };
    Body: {
      verifierId: string;
      verdict: "match" | "no_match" | "inconclusive";
      notes?: string;
      signature: string;
    };
  }>("/api/verification/:requestId/respond", async (req, reply) => {
    const { requestId } = req.params;
    const body = req.body as {
      verifierId?: string;
      verdict?: string;
      notes?: string;
      signature?: string;
    };

    if (!body?.verifierId || !body.verdict || !body.signature) {
      return reply.status(400).send({
        error: "missing_required_fields",
        message: "verifierId, verdict, and signature are required",
      });
    }
    const badRespondField = oversizedField(body as Record<string, unknown>, ["verifierId", "signature", "notes"]);
    if (badRespondField) return reply.status(400).send(fieldRefusal(badRespondField));

    const validVerdicts = ["match", "no_match", "inconclusive"];
    if (!validVerdicts.includes(body.verdict)) {
      return reply.status(400).send({
        error: "invalid_verdict",
        message: `verdict must be one of: ${validVerdicts.join(", ")}`,
      });
    }

    // The administrator's call: anybody else is told so for every request id.
    if (!isAdminCaller(req)) {
      return reply.status(403).send({ error: "admin_required", message: "Verifier answers are the administrator's." });
    }
    const stored = verificationRequests.get(requestId);
    if (!stored) {
      return reply.status(404).send({ error: "not_found", requestId });
    }

    // Verify this verifier is assigned to this request
    const isAssigned = stored.assignedVerifiers.some((v) => v.id === body.verifierId);
    if (!isAssigned) {
      return reply.status(403).send({
        error: "not_assigned",
        message: `Verifier ${body.verifierId} is not assigned to request ${requestId}`,
      });
    }

    const responses = verificationResponses.get(requestId) ?? [];

    // Check for duplicate response
    const alreadyResponded = responses.some((r) => r.verifierId === body.verifierId);
    if (alreadyResponded) {
      return reply.status(409).send({
        error: "already_responded",
        message: `Verifier ${body.verifierId} has already submitted a response`,
      });
    }

    const newResponse: StoredResponse = {
      verifierId: body.verifierId!,
      verdict: body.verdict as "match" | "no_match" | "inconclusive",
      notes: body.notes,
      signature: body.signature!,
      respondedAt: new Date().toISOString(),
    };

    try {
      verificationResponses.set(requestId, [...responses, newResponse]);
    } catch (err) {
      if (!(err instanceof StoreFullError)) throw err;
      return reply.status(503).send(storeFull(err));
    }
    responses.push(newResponse);

    // Check if consensus is reached
    const required = stored.request.verifierCount;
    const tally: Record<string, number> = { match: 0, no_match: 0, inconclusive: 0 };
    for (const r of responses) {
      tally[r.verdict] = (tally[r.verdict] ?? 0) + 1;
    }

    let consensusVerdict: string | null = null;
    let consensusReached = false;
    for (const [verdict, count] of Object.entries(tally)) {
      if (required > 0 && count / required >= 0.6) {
        consensusVerdict = verdict;
        consensusReached = true;
        break;
      }
    }

    return {
      requestId,
      verifierId: body.verifierId,
      verdict: body.verdict,
      responsesReceived: responses.length,
      consensusReached,
      consensusVerdict,
      tally,
    };
  });

  /**
   * POST /api/verification/:requestId/dispute
   *
   * Body: { disputerId, reason, evidenceCid }
   *
   * A minority verifier files a dispute against the consensus verdict.
   */
  app.post<{
    Params: { requestId: string };
    Body: {
      disputerId: string;
      reason: string;
      evidenceCid: string;
    };
  }>("/api/verification/:requestId/dispute", async (req, reply) => {
    const { requestId } = req.params;
    const body = req.body as {
      disputerId?: string;
      reason?: string;
      evidenceCid?: string;
    };

    if (!body?.disputerId || !body.reason || !body.evidenceCid) {
      return reply.status(400).send({
        error: "missing_required_fields",
        message: "disputerId, reason, and evidenceCid are required",
      });
    }
    const badDisputeField = oversizedField(body as Record<string, unknown>, ["disputerId", "reason", "evidenceCid"]);
    if (badDisputeField) return reply.status(400).send(fieldRefusal(badDisputeField));

    // The administrator's call: anybody else is told so for every request id.
    if (!isAdminCaller(req)) {
      return reply.status(403).send({ error: "admin_required", message: "Disputes are the administrator's." });
    }
    const stored = verificationRequests.get(requestId);
    if (!stored) {
      return reply.status(404).send({ error: "not_found", requestId });
    }

    // Verify the disputer actually responded (can't dispute if you didn't respond)
    const responses = verificationResponses.get(requestId) ?? [];
    const disputerResponse = responses.find((r) => r.verifierId === body.disputerId);
    if (!disputerResponse) {
      return reply.status(403).send({
        error: "no_response_found",
        message: `Verifier ${body.disputerId} has not submitted a response for this request`,
      });
    }

    const disputes = verificationDisputes.get(requestId) ?? [];

    // Check for duplicate dispute
    const alreadyDisputed = disputes.some((d) => d.disputerId === body.disputerId);
    if (alreadyDisputed) {
      return reply.status(409).send({
        error: "already_disputed",
        message: `Verifier ${body.disputerId} has already filed a dispute for this request`,
      });
    }

    const disputeId = `dispute_${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();

    const dispute: DisputeRecord = {
      disputeId,
      requestId,
      disputerId: body.disputerId!,
      reason: body.reason!,
      evidence: body.evidenceCid!,
      status: "pending",
      createdAt: now,
    };

    try {
      verificationDisputes.set(requestId, [...disputes, dispute]);
    } catch (err) {
      if (!(err instanceof StoreFullError)) throw err;
      return reply.status(503).send(storeFull(err));
    }

    return {
      disputeId,
      requestId,
      disputerId: body.disputerId,
      status: "pending",
      createdAt: now,
    };
  });
}
