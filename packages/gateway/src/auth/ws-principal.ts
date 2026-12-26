/**
 * Who calls a WebSocket route or a route a plugin outside the gateway serves.
 *
 * apiGate authenticates only /api/*; a WebSocket upgrade on /ws/* reaches its route with
 * nothing resolved. This module looks the presented credential up the same way apiGate does:
 * an API key (Authorization: Bearer pcc_…, or ?apiKey= for clients that can't set headers)
 * through resolveApiKeyFromToken, else a wallet session through resolveSession. A token that
 * only looks like a key proves nobody.
 *
 * The principal is a stable string: the proven wallet (a SIWE session, or a key minted from
 * one), else `key:<api key id>`. The authority is the KernelAuthority that refuseKernelAction
 * reads, so a WebSocket caller is judged by the same rule as the HTTP kernel routes.
 */
import type { FastifyRequest } from "fastify";
import { resolveApiKeyFromToken, siweSessionKeyAddress } from "./api-key-auth.js";
import { resolveSession } from "./siwe-auth.js";
import { authorityOf, ownerOf, recordedKernelOperator, refuseKernelAction, type KernelAuthority } from "./kernel-authority.js";

export interface CallerPrincipal {
  principal: string;
  authority: KernelAuthority;
}

const WALLET_RE = /^0x[0-9a-f]{40}$/;

function wallet(address: string | null | undefined): string | null {
  const w = ownerOf(address);
  return w !== null && WALLET_RE.test(w) ? w : null;
}

/**
 * The caller apiGate already resolved for an /api/* request, or null. HTTP routes use this:
 * apiGate has looked the credential up, and a route never looks it up a second time.
 */
export function gateCaller(req: FastifyRequest): CallerPrincipal | null {
  return fromGate(req);
}

function fromGate(req: FastifyRequest): CallerPrincipal | null {
  const a = authorityOf(req);
  if (a.apiKeyId) {
    return { principal: a.provenWallet ?? `key:${a.apiKeyId}`, authority: a };
  }
  const session = wallet(a.sessionIdentity);
  return session ? { principal: session, authority: a } : null;
}

/** Look the credential of any request up; null when it proves nobody. */
export function callerPrincipal(req: FastifyRequest): CallerPrincipal | null {
  const gate = fromGate(req);
  if (gate) return gate;

  const header = req.headers.authorization;
  const queryKey = (req.query as { apiKey?: unknown } | undefined)?.apiKey;
  const token = header?.startsWith("Bearer pcc_")
    ? header.slice(7)
    : typeof queryKey === "string" ? queryKey : null;
  if (token) {
    const key = resolveApiKeyFromToken(token);
    if (!key) return null;
    const proven = wallet(siweSessionKeyAddress(key));
    return {
      principal: proven ?? `key:${key.id}`,
      authority: {
        ...authorityOf(req),
        apiKeyId: key.id,
        provenWallet: proven,
        provenWalletVia: proven ? "siwe-session" : null,
        provenWalletCarrier: proven ? "key" : null,
        sessionIdentity: null,
        claimed: key.operatorId,
      },
    };
  }

  const session = resolveSession(req);
  const address = wallet(session?.address);
  if (!session || !address) return null;
  const bearer = req.headers.authorization === `Bearer ${session.token}`;
  return {
    principal: address,
    authority: {
      ...authorityOf(req),
      apiKeyId: null,
      provenWallet: address,
      provenWalletVia: "siwe-session",
      provenWalletCarrier: bearer ? "bearer-session" : "cookie",
      sessionIdentity: address,
      claimed: address,
    },
  };
}

/** The principal alone, as the agent relay asks for it. */
export function relayPrincipal(req: FastifyRequest): string | null {
  return callerPrincipal(req)?.principal ?? null;
}

/**
 * Who owns an agent name on the relay by a stored record. A wallet address belongs to the
 * caller who proved that wallet. A registered kernel id belongs to whoever may run that kernel
 * (refuseKernelAction "operate", the rule of its heartbeat and announcements). Any other name
 * has no recorded owner. A failed kernel read throws, and the relay refuses the name.
 */
export function relayNameOwner(agentId: string, req: FastifyRequest): "owner" | "other" | "unrecorded" {
  const caller = callerPrincipal(req);
  const named = wallet(agentId);
  if (named) return caller?.authority.provenWallet?.toLowerCase() === named ? "owner" : "other";
  if (!recordedKernelOperator(agentId)) return "unrecorded";
  if (!caller) return "other";
  return refuseKernelAction(req, caller.authority, agentId, "operate") === null ? "owner" : "other";
}
