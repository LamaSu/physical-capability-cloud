/**
 * NEAR Protocol Integration — Cross-Chain Payment Intents
 *
 * Uses NEAR's 1Click chain abstraction API (chaindefuser.com) for
 * solver-routed cross-chain settlement. PCC agents can request
 * cross-chain payment quotes and submit intents to fund escrow
 * contracts on any chain via NEAR's solver network.
 *
 * Routes:
 *   GET  /api/near/status         — NEAR integration status + capabilities
 *   POST /api/near/quote          — Get a cross-chain payment quote
 *   POST /api/near/intent         — Submit a cross-chain payment intent
 *   GET  /api/near/intent/:id     — Check intent status
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  fetchOneClickQuote,
  submitOneClickIntent,
  getOneClickIntentStatus,
  NEAR_NETWORK,
  NEAR_TESTNET_RPC,
  type OneClickQuoteRequest,
  type OneClickIntentRequest,
} from "../contracts/near-client.js";
import { trackServerEvent } from "../services/posthog-service.js";
import { auditService } from "../services/audit-service.js";
import { BoundedStore, OWNER_SHARE_OF, OwnerShareFullError, StoreFullError } from "../services/bounded-store.js";
import { addressKeyOf } from "../middleware/address-key.js";
import { offerCaller } from "../services/job-offer-event-rules.js";
import { isAdminCaller } from "../auth/admin-caller.js";

// Who submitted each intent (offerCaller's proven identity), held as long as the
// intent store holds intents. Only that caller or the administrator reads an
// intent's status; anybody else gets the answer of an intent that does not exist.
// One caller holds at most its share (OWNER_SHARE_OF) of this store and of the
// client's quote and intent stores; past it the route answers 429 near_share_full.
const INTENT_OWNER_BOUNDS = { maxEntries: 10_000, maxBytes: 4 * 1024 * 1024 };
const intentOwners = new BoundedStore<string, string>("The NEAR intent store", { ...INTENT_OWNER_BOUNDS, ttlMs: 24 * 60 * 60 * 1000, ownerShare: OWNER_SHARE_OF(INTENT_OWNER_BOUNDS) });

/** Whom a stored entry counts for: the proven identity (offerCaller), else the caller's network. */
function nearOwnerOf(req: unknown): string {
  return offerCaller(req as never)?.identity ?? addressKeyOf((req as { ip?: string }).ip);
}

/** Empties the owner store (tests only). */
export function __resetNearIntentOwners(): void {
  intentOwners.clear();
}

// Text limits per field. A full quote or intent store refuses with a named 503,
// and a remote service's error body is never copied into a reply.
const NEAR_LIMITS: Record<string, number> = {
  fromChain: 64, fromAsset: 128, toChain: 64, toAsset: 128, amount: 78, recipient: 128,
  quoteId: 128, workflowId: 128,
};

function badNearField(body: Record<string, unknown>, fields: string[]): string | null {
  for (const field of fields) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || v.length > NEAR_LIMITS[field]) return field;
  }
  return null;
}

/** The reply for a failed call: local messages pass, a remote body never does. */
function nearFailure(err: unknown, error: string, fallback: string): { status: number; body: Record<string, unknown> } {
  if (err instanceof OwnerShareFullError) return { status: 429, body: { error: "near_share_full", message: err.message } };
  if (err instanceof StoreFullError) return { status: 503, body: { error: "near_store_full", message: err.message } };
  const msg = err instanceof Error ? err.message : "";
  const remote = /^1Click \S+ failed (\d+)/.exec(msg);
  if (remote) return { status: 502, body: { error, message: `The 1Click service answered ${remote[1]}.` } };
  if (/^(Quote|Intent) \S+ not found/.test(msg)) return { status: 502, body: { error, message: msg } };
  return { status: 502, body: { error, message: fallback } };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function nearRoutes(app: FastifyInstance) {
  // ── GET /api/near/status ────────────────────────────────────────────
  //
  // Returns current NEAR integration status, network, and capabilities.
  // This is the entry-point agents use to discover whether NEAR
  // chain-abstraction is available and what chains/assets are supported.

  app.get("/api/near/status", async () => {
    const mock = process.env.NEAR_MOCK === "true" || process.env.NODE_ENV === "test";
    return {
      integration: "near-chain-abstraction",
      network: NEAR_NETWORK,
      rpc: NEAR_TESTNET_RPC,
      mock,
      capabilities: {
        crossChainQuote: true,
        crossChainIntent: true,
        intentStatusPolling: true,
        solver: "1click-chaindefuser",
      },
      supportedChains: ["near", "eth", "base", "arbitrum", "optimism", "polygon"],
      supportedAssets: ["USDC", "USDT", "NEAR", "ETH", "WBTC"],
      apiBase: "https://1click.chaindefuser.com/v0/",
      description:
        "NEAR chain abstraction enables PCC agents to fund escrow contracts " +
        "on any supported chain using any source asset. The 1Click solver " +
        "network routes cross-chain payments atomically without bridges.",
    };
  });

  // ── POST /api/near/quote ────────────────────────────────────────────
  //
  // Get a cross-chain payment quote from the 1Click solver network.
  //
  // Body: { fromChain, fromAsset, toChain, toAsset, amount, recipient? }
  // Returns: solver quote with estimated output, fee, route, validity window

  app.post<{
    Body: {
      fromChain?: string;
      fromAsset?: string;
      toChain?: string;
      toAsset?: string;
      amount?: string;
      recipient?: string;
    };
  }>("/api/near/quote", async (req, reply) => {
    const body = req.body as OneClickQuoteRequest & { recipient?: string } | undefined;

    if (!body?.fromChain) {
      return reply.status(400).send({ error: "fromChain is required" });
    }
    const badQuoteField = badNearField(body as unknown as Record<string, unknown>, ["fromChain", "fromAsset", "toChain", "toAsset", "amount", "recipient"]);
    if (badQuoteField) {
      return reply.status(400).send({ error: "invalid_field", field: badQuoteField, message: `\`${badQuoteField}\` must be text of at most ${NEAR_LIMITS[badQuoteField]} characters.` });
    }
    if (!body.fromAsset) {
      return reply.status(400).send({ error: "fromAsset is required" });
    }
    if (!body.toChain) {
      return reply.status(400).send({ error: "toChain is required" });
    }
    if (!body.toAsset) {
      return reply.status(400).send({ error: "toAsset is required" });
    }
    if (!body.amount) {
      return reply.status(400).send({ error: "amount is required" });
    }

    // Validate amount is a positive integer string
    const amountNum = BigInt(body.amount.replace(/[^0-9]/g, "") || "0");
    if (amountNum <= 0n) {
      return reply.status(400).send({ error: "amount must be a positive integer" });
    }

    try {
      const quote = await fetchOneClickQuote({
        fromChain: body.fromChain,
        fromAsset: body.fromAsset,
        toChain: body.toChain,
        toAsset: body.toAsset,
        amount: body.amount,
        recipient: body.recipient,
      }, nearOwnerOf(req));

      trackServerEvent("near_quote_requested", {
        fromChain: body.fromChain,
        toChain: body.toChain,
        fromAsset: body.fromAsset,
        toAsset: body.toAsset,
      }, (req as any).operatorId);
      return {
        quote,
        _meta: {
          integration: "near-1click",
          network: NEAR_NETWORK,
          timestamp: new Date().toISOString(),
        },
      };
    } catch (err) {
      const failure = nearFailure(err, "quote_failed", "Failed to fetch quote from 1Click");
      return reply.status(failure.status).send(failure.body);
    }
  });

  // ── POST /api/near/intent ───────────────────────────────────────────
  //
  // Submit a cross-chain payment intent. Call /quote first to get a quoteId.
  // This creates a signed intent in the 1Click solver network that routes
  // the payment atomically across chains.
  //
  // Body: { quoteId, workflowId, recipient? }
  // Returns: intentId, status, txHash (when available), explorerUrl

  app.post<{
    Body: {
      quoteId?: string;
      workflowId?: string;
      recipient?: string;
    };
  }>("/api/near/intent", async (req, reply) => {
    const body = req.body as OneClickIntentRequest | undefined;

    if (!body?.quoteId) {
      return reply.status(400).send({ error: "quoteId is required" });
    }
    if (!body.workflowId) {
      return reply.status(400).send({ error: "workflowId is required" });
    }
    const badIntentField = badNearField(body as unknown as Record<string, unknown>, ["quoteId", "workflowId", "recipient"]);
    if (badIntentField) {
      return reply.status(400).send({ error: "invalid_field", field: badIntentField, message: `\`${badIntentField}\` must be text of at most ${NEAR_LIMITS[badIntentField]} characters.` });
    }
    const caller = offerCaller(req as never);
    if (!caller) {
      return reply.status(403).send({ error: "proven_identity_required", message: "Submitting an intent needs an API key or a signed-in wallet." });
    }

    // The owner's place is taken before 1Click is asked, so a full store refuses
    // before an intent exists upstream. The place moves to the intent's id after
    // the call (same value, so it always fits) and is given back on a failure.
    const pending = `pending:${randomUUID()}`;
    try {
      intentOwners.set(pending, caller.identity, { owner: caller.identity });
    } catch (err) {
      const failure = nearFailure(err, "intent_failed", "Failed to submit intent to 1Click");
      return reply.status(failure.status).send(failure.body);
    }
    try {
      const intent = await submitOneClickIntent({
        quoteId: body.quoteId,
        workflowId: body.workflowId,
        recipient: body.recipient,
      }, caller.identity);
      intentOwners.delete(pending);
      intentOwners.set(intent.intentId, caller.identity, { owner: caller.identity });

      trackServerEvent("near_intent_submitted", {
        quoteId: body.quoteId,
        workflowId: body.workflowId,
        intentId: intent.intentId,
      }, (req as any).operatorId);
      auditService.log({
        eventType: "near.intent_submitted",
        actor: (req as any).operatorId ?? (req as any).apiKeyId,
        resourceType: "near_intent",
        resourceId: intent.intentId,
        action: "create",
        metadata: { quoteId: body.quoteId, workflowId: body.workflowId },
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      return {
        intent,
        _meta: {
          integration: "near-1click",
          network: NEAR_NETWORK,
          timestamp: new Date().toISOString(),
          note:
            "Poll GET /api/near/intent/:intentId to track settlement status. " +
            "Intents are typically settled within 30-60 seconds.",
        },
      };
    } catch (err) {
      intentOwners.delete(pending);
      const failure = nearFailure(err, "intent_failed", "Failed to submit intent to 1Click");
      return reply.status(failure.status).send(failure.body);
    }
  });

  // ── GET /api/near/intent/:intentId ─────────────────────────────────
  //
  // Check the current status of a submitted intent.
  // Statuses: pending → submitted → settled | failed
  //
  // Returns: intentId, status, txHash, settlementTxHash, chain info

  app.get<{ Params: { intentId: string } }>(
    "/api/near/intent/:intentId",
    async (req, reply) => {
      const { intentId } = req.params;

      if (!intentId || intentId.trim() === "") {
        return reply.status(400).send({ error: "intentId is required" });
      }
      const owner = intentOwners.get(intentId);
      if (!isAdminCaller(req) && (owner === undefined || owner !== offerCaller(req as never)?.identity)) {
        return reply.status(404).send({ error: "intent_not_found", intentId });
      }

      try {
        const status = await getOneClickIntentStatus(intentId);
        return {
          status,
          _meta: {
            integration: "near-1click",
            network: NEAR_NETWORK,
            timestamp: new Date().toISOString(),
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("not found")) {
          return reply.status(404).send({ error: "intent_not_found", intentId });
        }
        const failure = nearFailure(err, "status_failed", "Failed to read intent status from 1Click");
        return reply.status(failure.status).send(failure.body);
      }
    },
  );
}
