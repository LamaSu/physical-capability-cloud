/**
 * SSE Authentication helper.
 *
 * Resolves identity from three sources (checked in order):
 *   1. ?token= query param  — API key or SIWE session token (for EventSource, which
 *                             cannot send custom headers)
 *   2. pcc_session cookie   — SIWE session (same-origin dashboard, auto-sent by browser)
 *   3. Authorization: Bearer header — API key or SIWE session (pcc-node, server clients)
 *
 * Behavior is controlled by the SSE_AUTH_REQUIRED environment variable:
 *   - truthy ("true", "1", "yes")  → auth is enforced; unauthenticated requests get 401
 *   - falsy / unset                → auth is opt-in; all connections pass (backward compat)
 *
 * Sets req.userId / req.apiKeyId / req.operatorId as a side-effect when auth succeeds,
 * mirroring what api-gate.ts does for REST endpoints. A SIWE session also sets
 * req.provenWallet (its signed address), as WP-A's API gate does, so the job read gate can
 * authorize a per-job stream; an API key sets none here.
 */

import type { FastifyRequest } from "fastify";
import { PCC_API_KEY_PREFIXES } from "@pcc/spec";
import { resolveSession } from "../auth/siwe-auth.js";
import { resolveApiKey, siweSessionKeyAddress } from "../auth/api-key-auth.js";
import { markKeyProven } from "../middleware/proven-keys.js";

// ---------------------------------------------------------------------------
// Feature flag
// ---------------------------------------------------------------------------

function isAuthRequired(): boolean {
  // Opt-in auth: unauthenticated connections pass unless SSE_AUTH_REQUIRED is
  // set to a truthy value. This matches the module-level docstring, the
  // documented default in CLAUDE.md (SSE_AUTH_REQUIRED default: false), and
  // the R3-04 security commit (which only tightened the ?token= query path).
  const val = process.env.SSE_AUTH_REQUIRED;
  if (!val) return false;
  return val === "true" || val === "1" || val === "yes";
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface SSEAuthResult {
  authenticated: boolean;
  userId?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Core resolver
// ---------------------------------------------------------------------------

/** A SIWE session's address is proven by its signature (the same rule as WP-A's API gate). */
function setProvenWallet(req: FastifyRequest, address: string): void {
  (req as FastifyRequest & { provenWallet?: string | null }).provenWallet = address.toLowerCase();
}

/**
 * Resolve SSE authentication from the incoming request.
 *
 * Returns { authenticated: true, userId } on success.
 * Returns { authenticated: false, reason } when auth is required but absent/invalid.
 * Returns { authenticated: true } (no userId) when SSE_AUTH_REQUIRED is not set.
 */
export async function resolveSSEAuth(req: FastifyRequest, opts: { forCounting?: boolean } = {}): Promise<SSEAuthResult> {
  // --- 1. ?token= query param (primary path for browser EventSource) ---
  // SECURITY: Query strings are logged by proxies/CDNs/access logs.
  // This path is intentionally LIMITED to short-lived SIWE session tokens.
  // Long-lived API keys (pcc_live_*) are REJECTED here — they must use
  // the Authorization header instead to avoid leaking into logs.
  const tokenParam = (req.query as Record<string, string>).token;
  if (tokenParam) {
    // Reject long-lived API keys in query string (logged leak risk). Prefix set
    // is the canonical @pcc/spec source shared with the manifest key-guard.
    if (PCC_API_KEY_PREFIXES.some((p) => tokenParam.startsWith(p))) {
      return {
        authenticated: false,
        reason:
          "API keys must be passed via Authorization: Bearer header, not ?token= query string (logged leak risk). Use a SIWE session token instead for browser EventSource.",
      };
    }

    // Build a synthetic request with the token injected as Authorization header.
    const syntheticReq = {
      ...req,
      headers: { ...req.headers, authorization: `Bearer ${tokenParam}` },
    } as FastifyRequest;

    // Treat as SIWE session token (dashboard reconnect after cookie clears)
    const session = resolveSession(syntheticReq);
    if (session) {
      req.userId = session.address;
      setProvenWallet(req, session.address);
      return { authenticated: true, userId: session.address };
    }
  }

  // --- 2. Cookie (pcc_session) + Authorization Bearer header ---
  // resolveSession already checks both paths in one call.
  const session = resolveSession(req);
  if (session) {
    req.userId = session.address;
    setProvenWallet(req, session.address);
    return { authenticated: true, userId: session.address };
  }

  // --- 3. Authorization: Bearer header as API key ---
  // (resolveSession above already consumed a SIWE Bearer token; this catches API keys)
  // forCounting: only decides whom a stream counts for, on a view of the request. The key's use
  // is counted by the route's own authentication, and a key minted by a wallet sign-in counts
  // for its wallet, as the API gate does for every /api route.
  const apiKey = resolveApiKey(req, { countUse: !opts.forCounting });
  if (apiKey) {
    if (opts.forCounting) {
      const wallet = siweSessionKeyAddress(apiKey);
      if (wallet) setProvenWallet(req, wallet);
    }
    req.apiKeyId = apiKey.id;
    markKeyProven(apiKey, req);
    req.operatorId = apiKey.operatorId ?? null;
    req.userId = (apiKey.operatorId as `0x${string}`) ?? null;
    return { authenticated: true, userId: apiKey.operatorId ?? undefined };
  }

  // --- No credentials found ---
  if (isAuthRequired()) {
    return {
      authenticated: false,
      reason:
        "SSE authentication required. Provide ?token=<api-key-or-session-token> " +
        "or ensure the pcc_session cookie is set.",
    };
  }

  // Auth not required — pass through (backward compat)
  return { authenticated: true };
}
