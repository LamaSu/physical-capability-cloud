import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Result } from "@pcc/spec";
import { getAddress, isAddress, type Address } from "viem";
import type { OracleAttestation } from "@pcc/contracts";
import { schema, eq, or } from "@pcc/store";
import { getSettlementFacade } from "../facades/index.js";
import type { DisputeInput } from "../facades/index.js";
import {
  fundEscrowActivity,
  releaseMilestoneActivity,
  fileDisputeActivity,
  depositBondActivity,
  submitEvidenceActivity,
  FacadeError,
} from "../activities/escrow.js";
import {
  submitEvidenceV2,
  submitAttestationV2,
  releaseMilestoneV2,
  submitAttestationV3,
  releaseMilestoneV3,
  isWriteEnabled as escrowWriteEnabled,
  encodeApproveAndReleaseV3,
  resolveChainConfig,
} from "../contracts/escrow-client.js";
import { withSignerLock } from "../contracts/signer-lock.js";
import { getRepos, getStore } from "../db.js";
import { isBuyerFundedEscrowRow, ESCROW_BUYER_FUNDED } from "../services/buyer-funded-escrow.js";
import { authorityOf } from "../auth/kernel-authority.js";
import { jobReadScopeOf, refuseJobRead } from "../readmodels/job-read-gate.js";
import { jobReadCallerOf } from "../readmodels/job-execution.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { eventLogPiece, guardedChainRead, sendChainReadRefusal } from "../services/chain-read-guard.js";

/**
 * Look up an escrow row by its on-chain contract address. The single DB query
 * shape for this module's "do we know this escrow?" question, asked by
 * escrowRelayTarget before every escrow chain write.
 *
 * Address casing: rows are written with the checksummed address decoded from
 * the factory event (paid-job-flow.ts), while callers routinely send lowercase.
 * The lookup is retried against the checksummed and lowercased forms so a
 * legitimate escrow is never rejected over casing alone.
 *
 * Throws only when the escrow registry itself is unreadable; escrowRelayTarget
 * then fails closed.
 */
function findEscrowRow(contractAddress: string) {
  const escrows = getRepos().escrows;
  const candidates = new Set<string>([contractAddress]);
  if (isAddress(contractAddress)) candidates.add(getAddress(contractAddress));
  candidates.add(contractAddress.toLowerCase());
  for (const candidate of candidates) {
    const row = escrows.findByContractAddress(candidate);
    if (row) return row;
  }
  return undefined;
}

/**
 * The escrow chain routes check the caller, the escrow and the submitted value. Each of
 * the six gateway-key escrow chain writes below runs this first, on both flag branches,
 * before any activity, facade or chain call: the gateway admin secret (else 403), then a
 * known escrow row (503 when the registry is unreadable, 404 when it is unknown), then not
 * buyer-funded (409), then a supported version: "v3", or "v2" or null for V2 (anything
 * else is 409). A missing row or an unreadable registry never falls back to V2.
 */
function escrowRelayTarget(
  req: FastifyRequest,
  address: string,
):
  | { ok: true; row: NonNullable<ReturnType<typeof findEscrowRow>>; version: "v2" | "v3" }
  | { ok: false; status: number; body: Record<string, string> } {
  if (!authorityOf(req).admin) {
    return {
      ok: false,
      status: 403,
      body: { error: "forbidden", reason: "admin_required", message: "These escrow chain writes need the gateway admin secret." },
    };
  }
  let row: ReturnType<typeof findEscrowRow>;
  try {
    row = findEscrowRow(address);
  } catch {
    return {
      ok: false,
      status: 503,
      body: {
        error: "escrow_lookup_unavailable",
        message:
          "The escrow registry is unreadable; refusing a gateway-key settlement write to an address of unverified provenance.",
      },
    };
  }
  if (!row) {
    return {
      ok: false,
      status: 404,
      body: {
        error: "escrow_not_found",
        message:
          "No escrow with this contract address is known to this gateway. " +
          "Gateway-key settlement writes are limited to protocol-created escrows.",
      },
    };
  }
  if (isBuyerFundedEscrowRow(row)) {
    return { ok: false, status: 409, body: { error: ESCROW_BUYER_FUNDED, message: "Buyer-funded escrows do not use gateway-key settlement writes." } };
  }
  if (row.version === "v3") return { ok: true, row, version: "v3" };
  if (row.version === "v2" || row.version === null) return { ok: true, row, version: "v2" };
  return { ok: false, status: 409, body: { error: "escrow_version_unknown", message: "The escrow version is not supported for gateway-key settlement writes." } };
}

/**
 * Whether to route the direct escrow chain routes through the EAS-gated
 * MilestoneEscrowV2 path. Mirrors paid-job-flow's flag — default OFF so the V1
 * (attestation-struct) routes are unchanged for existing callers.
 */
function useEasV2(): boolean {
  return process.env.PCC_USE_EAS_V2 === "true";
}

/**
 * Whether the Mode-A (user-attested, payer-approval) settlement HTTP surface
 * is exposed. Separate from PCC_EVIDENCE_V2_ENABLED so the schema/encoders
 * can be exercised + tested independently of the route shipping live.
 *
 * Default: OFF. Per coord task 20c68ba9 + #066 deliberation, the gateway
 * cannot SEND approveAndRelease (it does not hold the payer's key); when this
 * flag is on, the route returns the calldata + target so the payer's wallet
 * can submit it.
 */
function isModeAEnabled(): boolean {
  const v = process.env.VERIFICATION_MODE_A_ENABLED;
  return v === "true" || v === "1" || v === "yes";
}

// ── Result→HTTP helper ────────────────────────────────────────────────────────

function sendActivityError(reply: FastifyReply, error: Error): unknown {
  if (error instanceof FacadeError) {
    return reply.status(error.httpStatus).send({
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  return reply.status(502).send({ error: error.message });
}

function sendResult<T>(reply: FastifyReply, result: Result<T>): unknown {
  if (result.success) return result.data;
  return reply.code(result.error.httpStatus).send({
    error: result.error.code,
    message: result.error.message,
    ...(result.error.details ? { details: result.error.details } : {}),
  });
}

// ── Who may read a stored escrow ──────────────────────────────────────────────

type EscrowKey = { id: string; cwmId: string; contractAddress: string; payer: string };

/**
 * The stored escrows a caller may read: every one for the admin; for a proven wallet, those it
 * pays (the recorded payer) and those tied to a job it may read by the job read rule (a job with
 * the escrow's CWM, or a negotiation session that names the escrow's address or CWM). A caller
 * with no proven wallet is refused as the job reads refuse it. An escrow given by its chain
 * address is read from the public chain and is not filtered here.
 */
function escrowReaderOf(req: FastifyRequest):
  | { ok: true; mayRead?: (escrow: EscrowKey) => boolean }
  | { ok: false; refusal: Extract<ReturnType<typeof jobReadScopeOf>, { ok: false }> } {
  if (isAdminCaller(req)) return { ok: true };
  const scope = jobReadScopeOf(req);
  if (!scope.ok) return { ok: false, refusal: scope };
  if (scope.jobIds === null) return { ok: true };
  const wallet = jobReadCallerOf(req as unknown as { headers: Record<string, unknown> }).provenWallet;
  const readable = scope.jobIds;
  return {
    ok: true,
    mayRead: (escrow) => {
      if (wallet !== null && typeof escrow.payer === "string" && escrow.payer.trim().toLowerCase() === wallet) return true;
      const { db } = getStore();
      const byCwm = db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.cwmId, escrow.cwmId)).all() as Array<{ id: string }>;
      if (byCwm.some((j) => readable.has(j.id))) return true;
      const ns = schema.negotiationSessions;
      const sessions = db
        .select({ jobId: ns.jobId })
        .from(ns)
        .where(or(eq(ns.escrowAddress, escrow.contractAddress), eq(ns.cwmId, escrow.cwmId)))
        .all() as Array<{ jobId: string | null }>;
      return sessions.some((s) => typeof s.jobId === "string" && readable.has(s.jobId));
    },
  };
}

// ── Routes ────────────────────────────────────────────────────────────────────

export async function escrowRoutes(app: FastifyInstance) {
  const facade = getSettlementFacade();

  // ── DB-backed escrow reads ────────────────────────────────────────────

  /**
   * List escrows from DB with milestone counts.
   * Supports optional ?status= filter.
   * Returns { escrows: EscrowSummaryDTO[] }.
   */
  app.get<{ Querystring: { status?: string } }>(
    "/api/escrow",
    async (req, reply) => {
      const reader = escrowReaderOf(req);
      if (!reader.ok && reader.refusal.kind === "identity_unverified") {
        return reply.code(403).send({
          error: "identity_unverified",
          message:
            "Escrows are shown only to a proven identity: sign in with a wallet (SIWE), or use an API key " +
            "minted from a wallet session. An email or a self-declared operator id is not proof.",
        });
      }
      if (!reader.ok) return refuseJobRead(reply, reader.refusal);
      const result = await facade.listEscrows({ status: req.query.status }, undefined, reader.mayRead);
      if (result.success) return { escrows: result.data };
      return sendResult(reply, result);
    },
  );

  /**
   * Get escrow by ID or on-chain address.
   * If escrowId looks like an Ethereum address: reads from chain.
   * Otherwise: reads from DB with milestones and disputes.
   * Returns { escrow, source: "on-chain"|"db" }.
   */
  app.get<{ Params: { escrowId: string } }>("/api/escrow/:escrowId", async (req, reply) => {
    const reader = escrowReaderOf(req);
    if (!reader.ok) return refuseJobRead(reply, reader.refusal);
    const result = await facade.getEscrow(req.params.escrowId, undefined, reader.mayRead);
    return sendResult(reply, result);
  });

  // ── On-chain reads ────────────────────────────────────────────────────

  /**
   * Get one piece of an escrow contract's event log: at most MAX_CHAIN_LOG_BLOCKS blocks ending
   * at `toBlock` (default: the latest block). The answer names the blocks it covers, whether
   * earlier events may exist, and `nextToBlock`, the upper end of the next earlier piece. A start
   * block alone further back than one piece gets the piece that begins there; `nextFromBlock` names
   * where the next later piece begins (null at the newest block).
   *
   * `complete` means the piece reaches the beginning of the history (the escrow's creation block,
   * else block 0) or is an empty look (below); a fromBlock above it is answered with `nextToBlock`. It does not mean
   * "everything up to now": `latestBlock` names the newest block at the time of reading and
   * `nextFromBlock` where later events have to be asked from. `chainId` names the network.
   * A start one past the end (or past the newest block, without an end below it) is an empty look: no events,
   * complete, and `nextFromBlock` to ask from next time; any other start after the end is
   * refused (400 invalid_block_range, naming both blocks). This is what the chain's log says for
   * these blocks; by itself it doesn't prove that a payment is final or that work was done.
   */
  app.get<{ Params: { address: string }; Querystring: { fromBlock?: string; toBlock?: string } }>(
    "/api/escrow/chain/:address/events",
    async (req, reply) => {
      const { address } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const range = await eventLogPiece(address, req.query.fromBlock, req.query.toBlock);
      if (!range.ok) return sendChainReadRefusal(reply, range.refusal);
      const piece = range.piece;
      const window = {
        chainId: resolveChainConfig().chain.id,
        latestBlock: piece.latestBlock.toString(),
        fromBlock: piece.fromBlock.toString(),
        toBlock: piece.toBlock.toString(),
        creationBlock: piece.creationBlock === null ? null : piece.creationBlock.toString(),
        complete: piece.complete,
        earlierMayExist: piece.nextToBlock !== null,
        nextToBlock: piece.nextToBlock === null ? null : piece.nextToBlock.toString(),
        nextFromBlock: piece.nextFromBlock === null ? null : piece.nextFromBlock.toString(),
      };
      if (piece.empty) return { events: [], ...window };
      const read = await guardedChainRead(`events:${address.toLowerCase()}:${piece.fromBlock}:${piece.toBlock}`,
        () => facade.getChainEvents(address as Address, piece.fromBlock, piece.toBlock), (r) => r.success);
      if (!read.ok) return sendChainReadRefusal(reply, read.refusal);
      const result = read.answer;
      if (result.success) {
        return { events: result.data, ...window };
      }
      return sendResult(reply, result);
    },
  );

  /**
   * Read ERC-20 token balance for an account.
   */
  app.get<{ Params: { tokenAddress: string; account: string } }>(
    "/api/escrow/chain/token/:tokenAddress/balance/:account",
    async (req, reply) => {
      const { tokenAddress, account } = req.params;
      if (!isAddress(tokenAddress) || !isAddress(account)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const read = await guardedChainRead(`balance:${tokenAddress.toLowerCase()}:${account.toLowerCase()}`,
        () => facade.getTokenBalance(tokenAddress as Address, account as Address), (r) => r.success);
      if (!read.ok) return sendChainReadRefusal(reply, read.refusal);
      return sendResult(reply, read.answer);
    },
  );

  /**
   * Read ERC-20 token allowance.
   */
  app.get<{ Params: { tokenAddress: string; owner: string; spender: string } }>(
    "/api/escrow/chain/token/:tokenAddress/allowance/:owner/:spender",
    async (req, reply) => {
      const { tokenAddress, owner, spender } = req.params;
      if (!isAddress(tokenAddress) || !isAddress(owner) || !isAddress(spender)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const read = await guardedChainRead(`allowance:${tokenAddress.toLowerCase()}:${owner.toLowerCase()}:${spender.toLowerCase()}`,
        () => facade.getTokenAllowance(tokenAddress as Address, owner as Address, spender as Address), (r) => r.success);
      if (!read.ok) return sendChainReadRefusal(reply, read.refusal);
      return sendResult(reply, read.answer);
    },
  );

  /**
   * Read dispute state for a specific milestone.
   */
  app.get<{ Params: { address: string; milestoneIndex: string } }>(
    "/api/escrow/chain/:address/dispute/:milestoneIndex",
    async (req, reply) => {
      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }
      const read = await guardedChainRead(`dispute:${address.toLowerCase()}:${idx}`,
        () => facade.getDispute(address as Address, idx), (r) => r.success);
      if (!read.ok) return sendChainReadRefusal(reply, read.refusal);
      return sendResult(reply, read.answer);
    },
  );

  /**
   * Get full on-chain escrow state with parallel milestone reads.
   */
  app.get<{ Params: { address: string } }>(
    "/api/escrow/chain/:address/state",
    async (req, reply) => {
      const { address } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const read = await guardedChainRead(`state:${address.toLowerCase()}`,
        () => facade.getChainState(address as Address), (r) => r.success);
      if (!read.ok) return sendChainReadRefusal(reply, read.refusal);
      return sendResult(reply, read.answer);
    },
  );

  /**
   * Check whether write operations are available.
   * Returns { writeEnabled, signerAddress, network }.
   */
  app.get("/api/escrow/chain/write-status", async (req, reply) => {
    const result = await facade.getWriteStatus();
    return sendResult(reply, result);
  });

  // ── On-chain writes ───────────────────────────────────────────────────

  /**
   * Fund an escrow contract (payer must have approved token transfer).
   * Returns 503 if PCC_GATEWAY_PRIVATE_KEY is not configured.
   *
   * PROVENANCE GATE (audit C-03 containment, /fund leg).
   *
   * `isAddress()` only proves the param is well-formed hex — it says nothing
   * about WHOSE contract it is. Before this gate the route forwarded any
   * caller-supplied address straight into fundEscrowActivity, so the gateway
   * signer could be pointed at an arbitrary contract and made to execute a
   * chain write there. The address must now resolve to an escrow row this
   * gateway actually created (escrowRelayTarget, which every escrow chain
   * write runs first) before any on-chain action is attempted.
   *
   * Unknown address -> 404 `escrow_not_found`: this is an existence question
   * about the `:address` path resource, and the input itself is well-formed, so
   * a 400 would mis-describe it as malformed. Registry unreadable -> 503
   * `escrow_lookup_unavailable`, failing closed: an unavailable registry must
   * not degrade into "unverified provenance is acceptable" on a money path.
   */
  app.post<{ Params: { address: string } }>(
    "/api/escrow/chain/:address/fund",
    async (req, reply) => {
      const { address } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const target = escrowRelayTarget(req, address);
      if (!target.ok) return reply.status(target.status).send(target.body);
      const actorId = (req as any).operatorId ?? (req as any).apiKeyId ?? "system";
      const activityResult = await withSignerLock(async () => fundEscrowActivity.invoke({
        workflowRunId: `escrow:${address}`,
        activityId: `fund:${address}`,
        input: [address as Address, actorId, req.ip, req.headers["user-agent"]] as const,
        actorId,
        clientKey: req.headers["idempotency-key"] as string | undefined,
        httpMethod: "POST",
        httpPath: `/api/escrow/chain/${address}/fund`,
      }));
      if (!activityResult.ok) {
        return sendActivityError(reply, activityResult.error);
      }
      return activityResult.value;
    },
  );

  /**
   * REMOVED from the public API (audit C-03 containment).
   *
   * This route previously made the gateway signer send ERC-20
   * `approve(spender = :address, token, amount)` with the spender, token, and
   * amount taken directly from untrusted request params — no provenance,
   * ownership, or token-allowlist check. That let any caller make the gateway
   * signer approve an arbitrary spender for an arbitrary token/amount (bounded
   * only by MAX_ESCROW_AMOUNT), i.e. drain the signer's ERC-20 balances.
   *
   * Per the P0 remediation (ChatGPT: "remove the arbitrary approval endpoint
   * from the public API"), the endpoint is removed: it now returns 410 Gone
   * unconditionally and accepts NO spender/token/amount params. The legitimate
   * funding allowance is issued internally by the escrow-create path
   * (paid-job-flow.createJobFromSession), which approves ONLY a freshly
   * factory-created escrow for the exact fund amount — never an arbitrary spender.
   *
   * BREAKING (expected + accepted per spec): clients can no longer call approve
   * directly.
   *
   * TODO(audit P0 follow-up, Wave 2): typed funding operation + treasury/relayer
   * signer separation + rotate signer.
   */
  app.post<{ Params: { address: string } }>(
    "/api/escrow/chain/:address/approve",
    async (_req, reply) => {
      return reply.status(410).send({
        error: "endpoint_removed",
        message:
          "Arbitrary token approval has been removed from the public API (audit C-03). " +
          "The gateway no longer approves caller-supplied spenders/tokens. Funding " +
          "allowances are issued internally to protocol-created escrows only.",
      });
    },
  );

  /**
   * Release a milestone (challenge window must have expired).
   * Requires the same oracle-signed attestation struct used in
   * submitAttestation. Returns 503 if write is disabled.
   */
  app.post<{
    Params: { address: string; milestoneIndex: string };
    Body: { attestation: OracleAttestation };
  }>(
    "/api/escrow/chain/:address/release/:milestoneIndex",
    async (req, reply) => {
      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }
      const target = escrowRelayTarget(req, address);
      if (!target.ok) return reply.status(target.status).send(target.body);
      // V2 (EAS) path: release takes ONLY the milestone index — the binding
      // attestation was supplied at submitAttestation time (by UID), so no
      // attestation struct is re-passed here (unlike V1). Challenge window must
      // have expired (the contract enforces this and reverts otherwise).
      if (useEasV2()) {
        if (!escrowWriteEnabled()) {
          return reply.status(503).send({ error: "write_disabled", message: "Chain write not enabled (no gateway private key)." });
        }
        try {
          const version = target.version;
          const result = await withSignerLock(async () =>
            version === "v3"
              ? releaseMilestoneV3(idx, address as Address)
              : releaseMilestoneV2(idx, address as Address),
          );
          return {
            ...result,
            action: "release",
            escrow: address,
            milestoneIndex: idx,
            path: version === "v3" ? "eas-v3-mode-b" : "eas-v2",
          };
        } catch (err) {
          return reply.status(502).send({ error: "chain_write_failed", message: err instanceof Error ? err.message : String(err) });
        }
      }
      const body = req.body as { attestation?: OracleAttestation } | undefined;
      if (!body?.attestation || !body.attestation.escrowAddress) {
        return reply.status(400).send({
          error: "attestation_required",
          message:
            "An oracle-signed attestation struct is required in the request body.",
        });
      }
      const attestation = body.attestation;
      const actorId = (req as any).operatorId ?? (req as any).apiKeyId ?? "system";
      const activityResult = await withSignerLock(async () => releaseMilestoneActivity.invoke({
        workflowRunId: `escrow:${address}`,
        activityId: `release:${address}:${idx}`,
        input: [
          address as Address,
          idx,
          attestation,
          actorId,
          req.ip,
          req.headers["user-agent"],
        ] as const,
        actorId,
        clientKey: req.headers["idempotency-key"] as string | undefined,
        httpMethod: "POST",
        httpPath: `/api/escrow/chain/${address}/release/${idx}`,
      }));
      if (!activityResult.ok) {
        return sendActivityError(reply, activityResult.error);
      }
      return activityResult.value;
    },
  );

  /**
   * File a dispute against a milestone.
   * Requires: challengerBond, challengerEvidenceHash, reason.
   */
  app.post<{
    Params: { address: string; milestoneIndex: string };
    Body: DisputeInput;
  }>(
    "/api/escrow/chain/:address/dispute/:milestoneIndex",
    async (req, reply) => {
      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }
      const target = escrowRelayTarget(req, address);
      if (!target.ok) return reply.status(target.status).send(target.body);
      const actorId = (req as any).operatorId ?? (req as any).apiKeyId ?? "system";
      const activityResult = await withSignerLock(async () => fileDisputeActivity.invoke({
        workflowRunId: `escrow:${address}`,
        activityId: `dispute:${address}:${idx}`,
        input: [address as Address, idx, req.body, actorId, req.ip, req.headers["user-agent"]] as const,
        actorId,
        clientKey: req.headers["idempotency-key"] as string | undefined,
        httpMethod: "POST",
        httpPath: `/api/escrow/chain/${address}/dispute/${idx}`,
      }));
      if (!activityResult.ok) {
        return sendActivityError(reply, activityResult.error);
      }
      return activityResult.value;
    },
  );

  /**
   * Deposit operator bond for a milestone.
   * Returns 503 if write is disabled.
   */
  app.post<{ Params: { address: string; milestoneIndex: string } }>(
    "/api/escrow/chain/:address/deposit-bond/:milestoneIndex",
    async (req, reply) => {
      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }
      const target = escrowRelayTarget(req, address);
      if (!target.ok) return reply.status(target.status).send(target.body);
      const actorId = (req as any).operatorId ?? (req as any).apiKeyId ?? "system";
      const activityResult = await withSignerLock(async () => depositBondActivity.invoke({
        workflowRunId: `escrow:${address}`,
        activityId: `depositBond:${address}:${idx}`,
        input: [address as Address, idx, actorId, req.ip, req.headers["user-agent"]] as const,
        actorId,
        clientKey: req.headers["idempotency-key"] as string | undefined,
        httpMethod: "POST",
        httpPath: `/api/escrow/chain/${address}/deposit-bond/${idx}`,
      }));
      if (!activityResult.ok) {
        return sendActivityError(reply, activityResult.error);
      }
      return activityResult.value;
    },
  );

  /**
   * Submit evidence bundle hash for a milestone.
   * Returns 503 if write is disabled.
   */
  app.post<{
    Params: { address: string; milestoneIndex: string };
    Body: { evidenceBundleHash: string };
  }>(
    "/api/escrow/chain/:address/evidence/:milestoneIndex",
    async (req, reply) => {
      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }
      const body = req.body as { evidenceBundleHash?: string } | undefined;
      if (typeof body?.evidenceBundleHash !== "string" || body.evidenceBundleHash === "") {
        return reply.status(400).send({ error: "evidenceBundleHash is required" });
      }
      const target = escrowRelayTarget(req, address);
      if (!target.ok) return reply.status(target.status).send(target.body);
      // Relay only the pinned evidence bundle of this escrow's one job (the hash its oracle
      // attests), in the chain's 0x form. Its sessions name the job by address or CWM.
      const { negotiationSessions } = schema;
      const cwm = target.row.cwmId.trim() !== "" ? target.row.cwmId : null;
      const naming = getStore().db
        .select()
        .from(negotiationSessions)
        .where(
          cwm
            ? or(eq(negotiationSessions.escrowAddress, target.row.contractAddress), eq(negotiationSessions.cwmId, cwm))
            : eq(negotiationSessions.escrowAddress, target.row.contractAddress),
        )
        .all() as Array<{ jobId: string | null }>;
      const jobIds = [...new Set(naming.map((s) => s.jobId).filter((id): id is string => typeof id === "string" && id.trim() !== ""))];
      const job = jobIds.length === 1 ? getRepos().jobs.findById(jobIds[0]) : undefined;
      const pinned = job?.evidenceBundleId ? getRepos().evidence.findById(job.evidenceBundleId) : undefined;
      if (!pinned) {
        return reply.status(409).send({ error: "evidence_not_pinned", message: "This escrow's job has no pinned evidence bundle to relay." });
      }
      const chainHash = (
        pinned.bundleHash.startsWith("sha256:") ? "0x" + pinned.bundleHash.slice(7) : pinned.bundleHash
      ) as `0x${string}`;
      if (!/^0x[0-9a-fA-F]{64}$/.test(body.evidenceBundleHash) || body.evidenceBundleHash.toLowerCase() !== chainHash.toLowerCase()) {
        return reply.status(409).send({ error: "evidence_hash_mismatch", message: "The hash is not this escrow's pinned evidence bundle." });
      }
      // V2 (EAS) path: submitEvidence has the SAME wire signature in V2, but must
      // be sent through the V2 ABI against a MilestoneEscrowV2 address.
      if (useEasV2()) {
        if (!escrowWriteEnabled()) {
          return reply.status(503).send({ error: "write_disabled", message: "Chain write not enabled (no gateway private key)." });
        }
        try {
          const result = await withSignerLock(async () => submitEvidenceV2(idx, chainHash, address as Address));
          return { ...result, action: "submitEvidence", escrow: address, milestoneIndex: idx, path: "eas-v2" };
        } catch (err) {
          return reply.status(502).send({ error: "chain_write_failed", message: err instanceof Error ? err.message : String(err) });
        }
      }
      const actorId = (req as any).operatorId ?? (req as any).apiKeyId ?? "system";
      const activityResult = await withSignerLock(async () => submitEvidenceActivity.invoke({
        workflowRunId: `escrow:${address}`,
        activityId: `submitEvidence:${address}:${idx}`,
        input: [address as Address, idx, chainHash, actorId, req.ip, req.headers["user-agent"]] as const,
        actorId,
        clientKey: req.headers["idempotency-key"] as string | undefined,
        httpMethod: "POST",
        httpPath: `/api/escrow/chain/${address}/evidence/${idx}`,
      }));
      if (!activityResult.ok) {
        return sendActivityError(reply, activityResult.error);
      }
      return activityResult.value;
    },
  );

  /**
   * Submit an oracle-signed attestation for a milestone.
   * Body: { attestation: IPCCOracle.Attestation } — the full struct from
   * the oracle client. The on-chain contract re-verifies the signature
   * against the protocol oracle verifier before opening the challenge window.
   */
  app.post<{
    Params: { address: string; milestoneIndex: string };
    Body: { attestation: OracleAttestation };
  }>(
    "/api/escrow/chain/:address/attestation/:milestoneIndex",
    async (req, reply) => {
      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }
      const target = escrowRelayTarget(req, address);
      if (!target.ok) return reply.status(target.status).send(target.body);
      // V2 (EAS) path: the body carries an EAS UID (bytes32) instead of the full
      // oracle attestation struct. The contract validates the UID against EAS
      // on-chain. Accept `easUid` (preferred) or legacy `attestationHash`.
      if (useEasV2()) {
        const v2body = req.body as { easUid?: string; attestationHash?: string } | undefined;
        const easUid = v2body?.easUid ?? v2body?.attestationHash;
        if (!easUid || !easUid.startsWith("0x")) {
          return reply.status(400).send({
            error: "eas_uid_required",
            message: "V2 attestation requires an EAS UID (bytes32) in `easUid` (or `attestationHash`).",
          });
        }
        if (!escrowWriteEnabled()) {
          return reply.status(503).send({ error: "write_disabled", message: "Chain write not enabled (no gateway private key)." });
        }
        try {
          const version = target.version;
          const result = await withSignerLock(async () =>
            version === "v3"
              ? submitAttestationV3(idx, easUid as `0x${string}`, address as Address)
              : submitAttestationV2(idx, easUid as `0x${string}`, address as Address),
          );
          return {
            ...result,
            action: "submitAttestation",
            escrow: address,
            milestoneIndex: idx,
            easUid,
            path: version === "v3" ? "eas-v3-mode-b" : "eas-v2",
          };
        } catch (err) {
          return reply.status(502).send({ error: "chain_write_failed", message: err instanceof Error ? err.message : String(err) });
        }
      }
      const body = req.body as { attestation?: OracleAttestation } | undefined;
      if (!body?.attestation || !body.attestation.escrowAddress) {
        return reply.status(400).send({
          error: "attestation_required",
          message:
            "An oracle-signed attestation struct is required in the request body.",
        });
      }
      const attestation = body.attestation;
      const actorId = (req as any).operatorId ?? (req as any).apiKeyId;
      const result = await withSignerLock(async () => facade.submitAttestation(
        address as Address,
        idx,
        attestation,
        actorId,
        req.ip,
        req.headers["user-agent"],
      ));
      return sendResult(reply, result);
    },
  );

  // ── Mode A — payer-approval release (MilestoneEscrowV3) ────────────────
  //
  // POST /api/escrow/chain/:address/approve-release/:milestoneIndex
  //
  // Returns calldata for MilestoneEscrowV3.approveAndRelease(milestoneIndex)
  // for the PAYER's wallet to submit. The gateway DOES NOT send this
  // transaction itself — it does not hold the payer's key, and Mode A is by
  // definition a buyer-direct settlement (no oracle attestation, no challenge
  // window, no protocol fee).
  //
  // Gated by VERIFICATION_MODE_A_ENABLED. Default OFF so the route is invisible
  // until the operator opts in. When OFF, returns 503.
  //
  // Response shape (200):
  //   {
  //     action: "approveAndRelease",
  //     escrow: <address>,
  //     milestoneIndex: <number>,
  //     calldata: "0x...",
  //     target: <same as escrow>,
  //     valueWei: "0",
  //     instruction: "Submit `calldata` to `target` from the payer wallet.",
  //     path: "v3-mode-a"
  //   }
  app.post<{
    Params: { address: string; milestoneIndex: string };
  }>(
    "/api/escrow/chain/:address/approve-release/:milestoneIndex",
    async (req, reply) => {
      if (!isModeAEnabled()) {
        return reply.status(503).send({
          error: "mode_a_disabled",
          message:
            "Mode A (payer-approval release) is not enabled. Set VERIFICATION_MODE_A_ENABLED=true to expose this route.",
        });
      }

      const { address, milestoneIndex } = req.params;
      if (!isAddress(address)) {
        return reply.status(400).send({ error: "Invalid address" });
      }
      const idx = parseInt(milestoneIndex, 10);
      if (isNaN(idx) || idx < 0) {
        return reply.status(400).send({ error: "Invalid milestone index" });
      }

      // Pure encode — no network, no wallet. The PAYER submits this from
      // their own wallet (MilestoneEscrowV3 enforces onlyPayerEffective).
      const calldata = encodeApproveAndReleaseV3(idx);

      return {
        action: "approveAndRelease",
        escrow: address,
        milestoneIndex: idx,
        calldata,
        target: address,
        valueWei: "0",
        instruction:
          "Submit `calldata` to `target` from the payer wallet. MilestoneEscrowV3.approveAndRelease is restricted to the payer (onlyPayerEffective); any other sender will revert.",
        path: "v3-mode-a",
      };
    },
  );
}
