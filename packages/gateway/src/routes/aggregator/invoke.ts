/**
 * POST /api/aggregator/invoke/:toolId — proxy an indexed-tool call + sign a receipt.
 *
 * The load-bearing route. Flow:
 *   1. Look up IndexedTool by id (404 if missing / quarantined).
 *   2. Resolve the effective DCC class via min-of-three downgrade
 *      (requested vs trust-tier ceiling vs tool assurance ceiling).
 *   3. **x402 payment gate**: if tool has `pricing.perCallUsdc > 0` AND
 *      gate is enabled, require a verified PAYMENT-SIGNATURE header.
 *      Returns 402 with PAYMENT-REQUIRED if absent / invalid.
 *   4. Forward args to the upstream tool (the adapter type drives the
 *      transport — MCP uses tools/call JSON-RPC, OpenAPI uses HTTP).
 *   5. **Settle the payment** AFTER upstream returns 2xx (scope §3.3
 *      option B). Settle failure → 502, response dropped.
 *   6. Hash request + response, build an InvocationReceipt body (with
 *      `pricePaidUsdc` + `paymentTxHash` populated), sign via the
 *      receipt-signer, evaluate via @pcc/verifier evaluateReceipt.
 *   7. Persist via invocationReceipts repository.
 *   8. Return { result, receiptCID, dccClass, evaluation, payment? }.
 *
 * Phase 1 supports DCC0 / DCC1 fully. DCC2+ paths emit the receipt but
 * the upstream signature / Sigstore / TEE / zk artifacts must be supplied
 * by the caller in the request body (advanced; will be auto-fetched in
 * Phase 2). If the caller requests DCC2+ without the required artifact,
 * the effective class auto-downgrades to DCC1.
 */

import { guardedFetch, OutboundError, type GuardedFetchResponse } from "../../services/outbound-url-guard.js";
import { IDEMPOTENCY_TTL_MS, idempotencyClientId } from "../../middleware/idempotency.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type IndexedTool,
  type InvocationReceipt,
  type X402PaymentRequired,
  type X402PaymentPayload,
  DigitalCaptureClass,
  DCC_TIER,
  TIER_TO_DCC,
  TRUST_TIER_DCC_CEILING,
  TrustTier,
  applyDccDowngrade,
} from "@pcc/spec";
import {
  signReceipt,
  requirePayment,
  isPaidPrice,
  recordSettlement,
  type GateVerdict,
} from "@pcc/aggregator";
import { evaluateReceipt } from "@pcc/verifier";
import { getAggregatorRegistry, getX402GateConfig, isX402GateMisconfigured } from "./index.js";
import { getRepos } from "../../db.js";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

interface InvokeBody {
  /** Args forwarded to the upstream tool. Forwarded as-is. */
  args?: Record<string, unknown>;
  /** DCC class requested by the caller. Defaults to DCC1. */
  requestedDccClass?: DigitalCaptureClass;
  /** Optional caller identity hint (overridden by auth if present). */
  callerAgentId?: string;
  /** Optional session id (defaults to a synthetic one). */
  callerSessionId?: string;
  /**
   * Optional pre-computed upstream attestation artifacts. Only needed
   * for DCC2+ — Phase 1 expects the caller to supply these; Phase 2
   * fetches them automatically.
   */
  upstreamSignature?: string;
  upstreamKeyId?: string;
  sigstoreBundleRef?: string;
  teeQuote?: string;
  zkProof?: string;
}

/** Payment summary returned to the caller on a paid invocation. */
interface InvokePayment {
  txHash: string;
  network: string;
  pricePaidUsdc: string;
  payer: string;
}

interface InvokeResponse {
  receiptCID: InvocationReceipt["receiptCID"];
  receiptId: string;
  effectiveDccClass: DigitalCaptureClass;
  requestedDccClass: DigitalCaptureClass;
  downgraded: boolean;
  downgradeReason?: string;
  result: unknown;
  /** Present when the tool answered but its answer is not passed on; `result` is then null. */
  resultWithheld?: "answer_too_large";
  /** Verdict from evaluateReceipt(). */
  evaluation: {
    finalScore: number;
    verdict: "valid" | "invalid" | "inconclusive";
    confidence: number;
  };
  /** Present when the call was x402-billed. */
  payment?: InvokePayment;
}

/**
 * How long the gateway waits for a tool, name resolution included. The x402 gate announces a payment
 * window of 300 s (`maxTimeoutSeconds` in ./index.ts), and before the call went through the outbound
 * guard it waited as long as Node's fetch does for an answer's headers (also 300 s). An answer later
 * than this leaves the outcome of a tool that changes something unknown.
 */
export const TOOL_CALL_TIMEOUT_MS = 300_000;

/**
 * Keys of calls to a tool that changes something whose outcome the caller has not received: sent, and
 * then no answer, a late one, or a redirect; or answered, and then its payment was not settled. A
 * repeat with the same key does not call the tool again while its key is here. A key is the caller's
 * Idempotency-Key, or the payer and nonce of its payment. Keys are given back only when the payment is
 * settled (or the call needs none and its answer is passed on), or when surely nothing was taken and
 * nothing was done (the call was never sent).
 */
type OutcomeHeld = "running_or_unknown" | "answered_unsettled";
const unknownOutcomes = new Map<string, { expiresAt: number; why: OutcomeHeld }>();
const OUTCOME_HELD_MESSAGE: Record<OutcomeHeld, string> = {
  running_or_unknown: "an earlier call with this key has no known outcome; the tool was not called again",
  answered_unsettled: "the tool answered an earlier call with this key, but its payment was not settled, so the answer was not passed on and the work may have been done; the tool was not called again",
};

function outcomeKeys(req: FastifyRequest, toolId: string, verdict: GateVerdict): string[] {
  const keys: string[] = [];
  const header = req.headers["idempotency-key"];
  if (typeof header === "string" && header.length > 0) {
    keys.push(`${toolId}|${idempotencyClientId(req)}|key:${header}`);
  }
  if (verdict.kind === "verified") {
    const auth = verdict.paymentPayload.payload.authorization;
    keys.push(`${toolId}|payer:${auth.from.toLowerCase()}|nonce:${auth.nonce.toLowerCase()}`);
  }
  return keys;
}

/** Why an earlier call with one of these keys holds them, or null when none does. */
function heldOutcome(keys: string[]): OutcomeHeld | null {
  const now = Date.now();
  for (const [key, held] of unknownOutcomes) if (held.expiresAt <= now) unknownOutcomes.delete(key);
  for (const key of keys) {
    const held = unknownOutcomes.get(key);
    if (held) return held.why;
  }
  return null;
}

function holdKeys(keys: string[], why: OutcomeHeld): void {
  for (const key of keys) unknownOutcomes.set(key, { expiresAt: Date.now() + IDEMPOTENCY_TTL_MS, why });
}

/** Test helper: forget every recorded unknown outcome. */
export function _clearUnknownOutcomesForTests(): void {
  unknownOutcomes.clear();
}

function hashJson(value: unknown): `sha256:${string}` {
  const json = JSON.stringify(value ?? null);
  return `sha256:${bytesToHex(sha256(new TextEncoder().encode(json)))}`;
}

function extractPaymentSignatureHeader(req: FastifyRequest): string | undefined {
  // Header lookup is case-insensitive in Fastify, but x402 v2 specifies
  // PAYMENT-SIGNATURE exactly. Accept either casing.
  const h = req.headers["payment-signature"];
  if (typeof h === "string" && h.length > 0) return h;
  if (Array.isArray(h) && h[0]) return h[0];
  return undefined;
}

export async function invokeRoutes(app: FastifyInstance): Promise<void> {
  app.post<{
    Params: { toolId: string };
    Body: InvokeBody;
    Reply: InvokeResponse | { error: string; message?: string } | X402PaymentRequired;
  }>("/api/aggregator/invoke/:toolId", async (req, reply) => {
    const registry = getAggregatorRegistry();
    const tool: IndexedTool | undefined = registry.get(req.params.toolId);
    if (!tool) {
      return reply.status(404).send({ error: "tool_not_found" });
    }
    if (tool.trustTier === TrustTier.QUARANTINED) {
      return reply.status(403).send({
        error: "tool_quarantined",
        message: `Tool ${tool.id} is QUARANTINED and cannot be invoked.`,
      });
    }

    const body = req.body ?? {};
    const requested = body.requestedDccClass ?? DigitalCaptureClass.DCC1;
    const tierCeiling = TRUST_TIER_DCC_CEILING[tool.trustTier];
    const toolCeiling = tool.assuranceCeiling;
    const downgrade = applyDccDowngrade(requested, tierCeiling, toolCeiling);
    let effective = downgrade.effective;
    let downgradeReason = downgrade.reason;

    // DCC2+ needs a checked attestation artifact; none is checked here, so it becomes DCC1.
    effective = autoDowngradeForMissingArtifacts(effective, body);
    if (DCC_TIER[effective] < DCC_TIER[requested] && !downgradeReason) {
      downgradeReason = `requested ${requested} downgraded to ${effective} (attestation artifacts are not checked)`;
    } else if (
      DCC_TIER[effective] < DCC_TIER[downgrade.effective] &&
      !downgradeReason
    ) {
      downgradeReason = `requested ${requested} downgraded to ${effective} (attestation artifacts are not checked)`;
    }

    // ---- x402 payment gate ------------------------------------------------
    let gateVerdict: GateVerdict = { kind: "free" };
    const gateState = getX402GateConfig();
    if (isX402GateMisconfigured(gateState) && isPaidPrice(tool.pricing?.perCallUsdc)) {
      return reply.status(503).send({
        error: "payment_gate_misconfigured",
        message: `This tool is paid, and the server's payment settings are not usable: ${gateState.reasons.join("; ")}.`,
      });
    }
    // A free tool under a misconfigured gate is called as with the gate off.
    const gateConfig = isX402GateMisconfigured(gateState) ? undefined : gateState;
    if (gateConfig) {
      gateVerdict = await requirePayment(
        tool,
        {
          paymentSignatureHeader: extractPaymentSignatureHeader(req),
          resourceUrl: req.url,
        },
        gateConfig,
      );
    }
    if (gateVerdict.kind === "challenge") {
      for (const [k, v] of Object.entries(gateVerdict.headers)) {
        reply.header(k, v);
      }
      return reply.status(gateVerdict.status).send(gateVerdict.body);
    }
    if (gateVerdict.kind === "facilitator_unavailable") {
      return reply.status(gateVerdict.status).send({
        error: "facilitator_unavailable",
        message: gateVerdict.reason,
      });
    }
    // gateVerdict.kind is "free" or "verified" from here on.

    // ---- Replay short-circuit --------------------------------------------
    if (gateVerdict.kind === "verified" && gateVerdict.replayedCID) {
      // Caller submitted a previously-settled PAYMENT-SIGNATURE. Return the
      // prior receipt without re-calling upstream or facilitator.
      const replayedCid = gateVerdict.replayedCID;
      try {
        const repos = getRepos();
        const row = repos.invocationReceipts.findByCid(replayedCid);
        if (row) {
          const prior = row.body as unknown as InvocationReceipt;
          return reply.send({
            receiptCID: prior.receiptCID,
            receiptId: prior.receiptId,
            effectiveDccClass: prior.effectiveDccClass,
            requestedDccClass: prior.requestedDccClass,
            downgraded: prior.effectiveDccClass !== prior.requestedDccClass,
            downgradeReason: prior.downgradeReason ?? undefined,
            result: null,
            evaluation: {
              finalScore: 0,
              verdict: "valid",
              confidence: 1,
            },
            payment: prior.paymentTxHash
              ? {
                  txHash: prior.paymentTxHash,
                  network: gateConfig?.network ?? "",
                  pricePaidUsdc: prior.pricePaidUsdc ?? "0",
                  payer: gateVerdict.paymentPayload.payload.authorization.from,
                }
              : undefined,
          });
        }
      } catch {
        // Fall through — if we can't find the prior receipt, proceed as
        // a fresh call (the nonce cache and on-chain nonce will keep us
        // from double-settling).
      }
    }

    // ---- Forward to upstream ---------------------------------------------
    const callerAgentId =
      ((req as unknown as { operatorId?: string }).operatorId ??
        body.callerAgentId ??
        "anonymous") as string;
    const callerSessionId = body.callerSessionId ?? `sess-${Date.now()}`;
    const args = body.args ?? {};
    const reqTimestamp = new Date().toISOString();

    let upstreamResult: unknown = null;
    let status = 0;
    const changesSomething = tool.actionClass !== "read";
    const keys = changesSomething ? outcomeKeys(req, tool.id, gateVerdict) : [];
    const held = heldOutcome(keys);
    if (held) {
      return reply.status(409).send({
        error: "tool_outcome_unknown",
        message: `tool ${tool.id}: ${OUTCOME_HELD_MESSAGE[held]}`,
      });
    }
    // Held while the call runs, so a concurrent repeat with the same key is not sent either.
    holdKeys(keys, "running_or_unknown");
    // The tool's address was named by whoever listed it. The call goes through the outbound guard:
    // the address and every name answer must be public, a redirect is never followed, and an
    // error text of the upstream never goes back to the caller. The guard's byte cap applies.
    let upstream: GuardedFetchResponse;
    try {
      upstream = await guardedFetch(tool.upstreamUrl, {
        method: changesSomething ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        body: changesSomething ? JSON.stringify(args) : undefined,
        timeoutMs: TOOL_CALL_TIMEOUT_MS,
        keepBody: true,
      });
    } catch (err) {
      const unsent = err instanceof OutboundError &&
        ["invalid_url", "blocked_destination", "dns_failure", "dns_busy"].includes(err.code);
      if (!unsent && changesSomething) {
        // Sent, then no answer in time, a broken exchange, or a redirect: the work may have been done.
        // The keys stay, and no payment is settled.
        return reply.status(502).send({
          error: "tool_outcome_unknown",
          message: `tool ${tool.id}: the call was sent and its outcome is not known; it may have been carried out, and no payment was settled`,
        });
      }
      for (const key of keys) unknownOutcomes.delete(key);
      if (err instanceof OutboundError && (err.code === "invalid_url" || err.code === "blocked_destination")) {
        return reply.status(502).send({ error: "upstream_not_allowed", message: `tool ${tool.id}: ${err.reason ?? err.code}` });
      }
      return reply.status(502).send({ error: "upstream_unreachable", message: `tool ${tool.id} did not answer` });
    }
    // The tool has answered. Without a payment its answer is passed on below, so the keys go back now;
    // with one they go back only once it is settled.
    if (gateVerdict.kind !== "verified") for (const key of keys) unknownOutcomes.delete(key);
    status = upstream.status;
    // An answer longer than the guard's byte cap still carries its status, so its outcome is known.
    // Its body is withheld rather than passed on cut short, and the reply says so.
    const resultWithheld = upstream.truncated ? ("answer_too_large" as const) : undefined;
    if (!resultWithheld) {
      const answerText = upstream.body?.toString("utf8") ?? "";
      try {
        upstreamResult = JSON.parse(answerText);
      } catch {
        upstreamResult = answerText;
      }
    }

    // Upstream returned 5xx: do NOT settle (we don't broadcast the
    // EIP-3009 authorization for a failed upstream call). Bubble the
    // failure to the caller; their signed payload is unused.
    if (status >= 500 && gateVerdict.kind === "verified") {
      holdKeys(keys, "answered_unsettled");
      return reply.status(502).send({
        error: "upstream_error",
        message: `upstream returned ${status}; payment NOT settled`,
      });
    }

    // ---- Settle the payment (only after upstream success) ----------------
    let paymentSummary: InvokePayment | undefined;
    let priceForReceipt: string | undefined;
    let txHashForReceipt: string | undefined;
    let paymentPayloadForCache: X402PaymentPayload | undefined;
    if (gateVerdict.kind === "verified") {
      paymentPayloadForCache = gateVerdict.paymentPayload;
      const settleResult = await gateVerdict.settle();
      if (settleResult.ok) for (const key of keys) unknownOutcomes.delete(key);
      else holdKeys(keys, "answered_unsettled");
      if (!settleResult.ok) {
        // Discard the upstream response and surface the settle failure.
        return reply.status(settleResult.status).send({
          error:
            settleResult.status === 502
              ? "settlement_failed"
              : "facilitator_unavailable",
          message: settleResult.reason,
        });
      }
      paymentSummary = {
        txHash: settleResult.txHash,
        network: settleResult.network,
        pricePaidUsdc: settleResult.pricePaidUsdc,
        payer: settleResult.payer,
      };
      priceForReceipt = settleResult.pricePaidUsdc;
      txHashForReceipt = settleResult.txHash;
    }

    const respTimestamp = new Date().toISOString();
    const receiptBody: Omit<
      InvocationReceipt,
      "pccSignature" | "receiptCID" | "pccKeyId"
    > = {
      receiptId: `rcpt-${callerSessionId}-${Date.now()}`,
      schemaVersion: "1.0",
      indexedToolId: tool.id,
      toolCID: tool.cid,
      toolSchemaHashAtCall:
        tool.schemaHashHistory[tool.schemaHashHistory.length - 1] ?? tool.cid,
      requestProjection: {
        method: tool.actionClass === "read" ? "GET" : "POST",
        url: tool.upstreamUrl,
        headersHash: hashJson(
          paymentPayloadForCache ? { "payment-signature": "[redacted]" } : {},
        ),
        bodyHash: hashJson(args),
        middlewareRedactions: paymentPayloadForCache
          ? ["authorization", "payment-signature"]
          : ["authorization"],
        timestamp: reqTimestamp,
      },
      responseProjection: {
        status,
        headersHash: hashJson({}),
        bodyHash: hashJson(upstreamResult),
        middlewareRedactions: resultWithheld ? ["body"] : [],
        timestamp: respTimestamp,
      },
      requestedDccClass: requested,
      effectiveDccClass: effective,
      downgradeReason,
      ...UNCHECKED_ARTIFACTS,
      callerAgentId,
      callerSessionId,
      pricePaidUsdc: priceForReceipt,
      paymentTxHash: txHashForReceipt,
      pccFeeBps: 100,
    };

    const signed = signReceipt(receiptBody);
    const evaluation = await evaluateReceipt(signed, tool);

    // Record settlement for idempotent replay BEFORE persistence — if the
    // DB write fails, the cache entry still protects against duplicate
    // settle on retry.
    if (paymentPayloadForCache && gateConfig) {
      recordSettlement(paymentPayloadForCache, signed.receiptCID, gateConfig);
    }

    // Persist the receipt (best-effort; failures do NOT block the caller).
    try {
      const repos = getRepos();
      repos.invocationReceipts.insert({
        id: signed.receiptId,
        receiptCid: signed.receiptCID,
        schemaVersion: signed.schemaVersion,
        indexedToolId: signed.indexedToolId,
        toolCid: signed.toolCID,
        toolSchemaHashAtCall: signed.toolSchemaHashAtCall,
        requestedDccClass: signed.requestedDccClass,
        effectiveDccClass: signed.effectiveDccClass,
        downgradeReason: signed.downgradeReason ?? null,
        pccSignature: signed.pccSignature,
        pccKeyId: signed.pccKeyId,
        upstreamSignature: signed.upstreamSignature ?? null,
        upstreamKeyId: signed.upstreamKeyId ?? null,
        sigstoreBundleRef: signed.sigstoreBundleRef ?? null,
        teeQuote: signed.teeQuote ?? null,
        zkProof: signed.zkProof ?? null,
        callerAgentId: signed.callerAgentId,
        callerSessionId: signed.callerSessionId,
        pricePaidUsdc: signed.pricePaidUsdc ?? null,
        paymentTxHash: signed.paymentTxHash ?? null,
        pccFeeBps: signed.pccFeeBps,
        body: signed as unknown as Record<string, unknown>,
        createdAt: respTimestamp,
      });
      // Update IndexedTool liveness counters.
      tool.invocationCount = (tool.invocationCount ?? 0) + 1;
      tool.lastInvokedAt = respTimestamp;
      registry.upsert(tool);
    } catch (err) {
      // Don't fail the call just because persistence isn't available
      // (e.g. tests without a DB initialised). Log via Fastify.
      req.log?.warn?.(
        { err: err instanceof Error ? err.message : String(err) },
        "invocation_receipt_persist_failed",
      );
    }

    return reply.send({
      receiptCID: signed.receiptCID,
      receiptId: signed.receiptId,
      effectiveDccClass: effective,
      requestedDccClass: requested,
      downgraded: effective !== requested,
      downgradeReason: downgradeReason ?? undefined,
      result: upstreamResult,
      ...(resultWithheld ? { resultWithheld } : {}),
      evaluation: {
        finalScore: evaluation.finalScore,
        verdict: evaluation.verdict,
        confidence: evaluation.confidence,
      },
      ...(paymentSummary ? { payment: paymentSummary } : {}),
    });
  });
}

/**
 * DCC2 and above rest on an attestation artifact (an upstream signature for DCC2, a Sigstore
 * bundle for DCC3, a TEE quote for DCC4, a zk proof for DCC5). This gateway checks none of
 * them, so a caller's artifact never raises the class: DCC2+ becomes DCC1, and the signed
 * receipt names no artifact (see UNCHECKED_ARTIFACTS).
 */
function autoDowngradeForMissingArtifacts(
  effective: DigitalCaptureClass,
  _body: InvokeBody,
): DigitalCaptureClass {
  switch (effective) {
    case DigitalCaptureClass.DCC0:
    case DigitalCaptureClass.DCC1:
      return effective;
    case DigitalCaptureClass.DCC2:
    case DigitalCaptureClass.DCC3:
    case DigitalCaptureClass.DCC4:
    case DigitalCaptureClass.DCC5:
      return DigitalCaptureClass.DCC1;
    default:
      return DigitalCaptureClass.DCC0;
  }
}

/**
 * Receipt fields for attestation artifacts. A receipt names a proof only when it was checked;
 * nothing here checks one, so all four stay empty whatever the caller sent.
 */
const UNCHECKED_ARTIFACTS = {
  upstreamSignature: undefined,
  upstreamKeyId: undefined,
  sigstoreBundleRef: undefined,
  teeQuote: undefined,
  zkProof: undefined,
} as const;

// Re-export the helper for invokeRoutes consumers if needed.
export { TIER_TO_DCC };
