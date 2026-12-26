/**
 * Who may act on a kernel (board N31; bus #6272; the steward's ruling #6278). One module for
 * every route that writes a kernel's operator controls: routes/operator.ts (stop, resume,
 * policy, approvals) and routes/kernel-agent-package.ts (the agent-package tool configuration,
 * which is stored in the kernel's operator policy). Cross-family review r1 of #575 found that
 * second writer checking `kernel.operatorId`, a column kernels do not have, so it never refused;
 * each route family had its own copy of the ownership check.
 *
 *   - "decide": approve, reject, emergency-resume, any write of the kernel's operator policy
 *     (PUT, PATCH, the agent-package configuration; PATCH {emergencyStop:false} is a resume by
 *     another name), and an approval submitted with autoApprove (a pre-made approval decision).
 *     It needs the gateway admin secret, or a wallet the caller PROVED that is the kernel's
 *     operator, carried by an explicit key or bearer session, never the sign-in cookie alone.
 *     apiGate sets req.provenWallet for a SIWE session or a key minted from one. A claimed
 *     identity never decides: anyone can provision a key that names any wallet or email.
 *   - "operate": the kernel's own running, through routes the operator's daemons and agents call
 *     with the operator's key: its heartbeat and capability announce, and every device-relay route
 *     (execution scopes, tool calls, the pending queue, tool results, camera, chat). Same rule as
 *     "stop or submit" below. Bus #6505: these routes had no ownership check at all.
 *   - "stop or submit": emergency-stop, and an approval submitted as PENDING. Also the kernel's
 *     own principal: the identity its operatorAddress records, which POST /api/kernels takes from
 *     the registering caller. An operator must never lose their own e-stop, and a pending
 *     approval still needs a decision. The residual, a key provisioned under the operator's
 *     identity stopping the kernel or queueing requests, is queue item 136.
 */
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { schema, eq } from "@pcc/store";
import { getStore } from "../db.js";

export type KernelAction = "decide" | "read" | "stop_or_submit" | "operate";

export interface KernelAuthority {
  /** The request carried a valid X-Admin-Key. */
  admin: boolean;
  /** The wallet the caller proved control of (WP-A); null when none. */
  provenWallet: string | null;
  /** Server-recorded proof origin; registration-owner and buyer writes require approved sources. */
  provenWalletVia?: string | null;
  /** Authenticated API-key record, when the request uses a key. */
  apiKeyId?: string | null;
  /** Authenticated wallet-session identity, when the request uses a session. */
  sessionIdentity?: string | null;
  /** The credential that actually supplied the proof; decisions require a key or bearer session. */
  provenWalletCarrier?: FastifyRequest["provenWalletCarrier"] | null;
  /** The caller's claimed identity: its API key's operator id, or its session's address. */
  claimed: string | null;
}

/**
 * True only when X-Admin-Key equals PCC_ADMIN_KEY, compared in constant time (both SHA-256'd to
 * fixed-length digests). An unset or blank PCC_ADMIN_KEY, or a missing, empty or repeated header,
 * grants nothing in any environment. Kernel routes use this check through authorityOf.
 */
function hasAdminSecret(provided: unknown, expected: string | undefined = process.env.PCC_ADMIN_KEY): boolean {
  if (typeof expected !== "string" || expected.trim().length === 0) return false;
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function authorityOf(req: FastifyRequest): KernelAuthority {
  const r = req as unknown as { provenWallet?: unknown; provenWalletVia?: unknown; provenWalletCarrier?: FastifyRequest["provenWalletCarrier"]; operatorId?: unknown; userId?: unknown; apiKeyId?: unknown };
  const text = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
  const apiKeyId = text(r.apiKeyId);
  return {
    admin: hasAdminSecret(req.headers["x-admin-key"]),
    provenWallet: text(r.provenWallet),
    provenWalletVia: typeof r.provenWalletVia === "string" ? r.provenWalletVia : null,
    apiKeyId,
    sessionIdentity: apiKeyId ? null : text(r.userId)?.toLowerCase() ?? null,
    provenWalletCarrier: r.provenWalletCarrier ?? null,
    claimed: text(r.operatorId) ?? text(r.userId),
  };
}

export const isAnonymous = (a: KernelAuthority) => !a.admin && a.provenWallet === null && a.claimed === null;

/**
 * A non-admin wallet proof needs a key or bearer-session carrier to authorize an
 * owner decision; cookie, missing and unknown carriers fail closed.
 */
export function provenByCookieOnly(a: { admin: boolean; provenWallet: string | null; provenWalletCarrier?: FastifyRequest["provenWalletCarrier"] | null }): boolean {
  return !a.admin && a.provenWallet != null
    && a.provenWalletCarrier !== "key" && a.provenWalletCarrier !== "bearer-session";
}

const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;
/** Proof sources explicitly approved for registration-owner writes; new sources grant nothing. */
const OWNER_PROOF_SOURCES = new Set(["self-link:agent", "siwe-session"]);
/** operatorAddress values that record no owner: the empty string and the legacy zero placeholder. */
const UNOWNED = new Set(["", "0x0000000000000000000000000000000000000000"]);

export function ownerOf(operatorAddress: unknown): string | null {
  if (typeof operatorAddress !== "string") return null;
  const owner = operatorAddress.trim().toLowerCase();
  return UNOWNED.has(owner) ? null : owner;
}

/** The admin secret, or a proven wallet equal to the kernel's operator (both compared as addresses). */
export function mayDecide(a: KernelAuthority, operatorAddress: unknown): boolean {
  if (a.admin) return true;
  const owner = ownerOf(operatorAddress);
  if (owner === null || !WALLET_RE.test(owner) || a.provenWallet === null || !WALLET_RE.test(a.provenWallet)) return false;
  return a.provenWallet.toLowerCase() === owner;
}

/** Registration owner writes require an explicitly approved proof source, or the admin secret. */
export function mayWriteKernelAsOwner(a: KernelAuthority, operatorAddress: unknown): boolean {
  if (a.admin) return true;
  return OWNER_PROOF_SOURCES.has(a.provenWalletVia ?? "") && mayDecide(a, operatorAddress);
}

/** Anyone who may decide, or the caller whose claimed identity is the kernel's recorded operator. */
function mayStopOrSubmit(a: KernelAuthority, operatorAddress: unknown): boolean {
  if (mayDecide(a, operatorAddress)) return true;
  const owner = ownerOf(operatorAddress);
  return owner !== null && a.claimed !== null && a.claimed.toLowerCase() === owner;
}

export const AUTHENTICATION_REQUIRED = {
  error: "authentication_required",
  message: "This operator action needs an API key or a signed-in wallet.",
};

export const EXPLICIT_CREDENTIAL_REQUIRED = {
  error: "explicit_credential_required",
  message: "This decision needs an API key or a session key in the Authorization header; the sign-in cookie alone can't authorize it.",
};

const REFUSALS: Record<KernelAction, Record<string, string>> = {
  decide: {
    error: "forbidden",
    reason: "operator_proof_required",
    message:
      "This needs the gateway admin secret, or proof that you control the kernel's operator wallet (wallet sign-in proof, WP-A). An API key's claimed identity is not proof.",
  },
  read: {
    error: "forbidden",
    reason: "operator_proof_required",
    message:
      "This needs the gateway admin secret, or proof that you control the kernel's operator wallet (wallet sign-in proof, WP-A). An API key's claimed identity is not proof.",
  },
  stop_or_submit: {
    error: "forbidden",
    reason: "not_kernel_operator",
    message: "Only this kernel's operator or the gateway admin may do this.",
  },
  operate: {
    error: "forbidden",
    reason: "not_kernel_operator",
    message: "Only this kernel's operator or the gateway admin may do this.",
  },
};

export interface Refusal {
  status: 403 | 404 | 503;
  body: Record<string, string>;
}

/**
 * The kernel's recorded operator, read from its row: what every ownership decision compares. The kernel's public
 * answers show only a wallet operator, so a decision never reads them. Undefined for an unregistered kernel; a
 * failed read throws.
 */
export function recordedKernelOperator(kernelId: string): { operatorAddress: string } | undefined {
  const { db } = getStore();
  return db
    .select({ operatorAddress: schema.shopKernels.operatorAddress })
    .from(schema.shopKernels)
    .where(eq(schema.shopKernels.id, kernelId))
    .get();
}


/**
 * Null when this caller may take `action` on the kernel; otherwise the refusal to send. The admin
 * may act on any id, registered or not, as before. For anyone else an unregistered kernel is 404
 * (kernel ids are public through GET /api/kernels), and a failed kernel read is 503, never a pass.
 * Ownership is the kernel's recorded operatorAddress, the only owner column kernels have.
 */
export function refuseKernelAction(req: FastifyRequest, a: KernelAuthority, kernelId: string, action: KernelAction): Refusal | null {
  if (a.admin) return null;
  if (action === "decide" && provenByCookieOnly(a)) {
    return { status: 403, body: EXPLICIT_CREDENTIAL_REQUIRED };
  }
  let kernel: { operatorAddress: string } | undefined;
  try {
    kernel = recordedKernelOperator(kernelId);
  } catch (err) {
    req.log.warn({ kernelId, err }, "kernel read for an operator action failed");
    return { status: 503, body: { error: "read_failed", message: "The kernel could not be read to check who operates it. Try again shortly." } };
  }
  if (!kernel) return { status: 404, body: { error: "kernel_not_found", message: "No kernel with this id is registered." } };
  const allowed = action === "decide" || action === "read" ? mayDecide(a, kernel.operatorAddress) : mayStopOrSubmit(a, kernel.operatorAddress);
  // "operate" (the kernel's own running: heartbeat, capability announce, the device relay) takes
  // the same rule as "stop_or_submit": the kernel's own principal, its proven wallet, or the admin.
  return allowed ? null : { status: 403, body: REFUSALS[action] };
}
