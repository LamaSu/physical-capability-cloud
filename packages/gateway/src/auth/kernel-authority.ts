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
 *     (execution scopes, tool calls, the pending queue, tool results, camera, chat). Anyone who may
 *     decide, or the kernel's own principal: the identity its operatorAddress records, which POST
 *     /api/kernels takes from the registering caller. A key can hold that identity only if its
 *     sign-up proved it or it is the key's own sign-up handle (routes/provision.ts); keys made
 *     before that keep running the machine they serve.
 *   - "stop or submit": an approval submitted as PENDING. The same proof as "decide" (the admin
 *     secret, the proven operator wallet, or the key holding the sign-up handle the kernel is
 *     registered under), carried by any credential, the sign-in cookie included.
 *   - "stop": emergency-stop. Whoever may "operate" the kernel (the rule of its heartbeats) may also
 *     stop it, always; beside that the proof of "stop or submit", and the API key that made the
 *     kernel's signed registration, named by its id in the consumed registration challenge
 *     (registeringKeyOf). The stop is the one exception to the proof: a stop too many costs time,
 *     a stop that can't be pressed costs more. Resume, decisions and reads still need the proof.
 */
import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import { schema, eq, sql } from "@pcc/store";
import { getStore } from "../db.js";
import { isSignupHandle } from "./api-key-auth.js";

type SQL = ReturnType<typeof sql>;

export type KernelAction = "decide" | "read" | "stop_or_submit" | "stop" | "operate";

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

/**
 * The wallet the caller has proven, lower-cased: a key's proven wallet, or the wallet of a sign-in session that came
 * with no key. Null for anything that is not a wallet address, and for a wallet a key only names.
 */
export function provenCallerWallet(req: FastifyRequest): string | null {
  const a = authorityOf(req);
  const w = a.provenWallet ?? a.sessionIdentity;
  return typeof w === "string" && /^0x[0-9a-fA-F]{40}$/.test(w) ? w.toLowerCase() : null;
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

/**
 * The admin secret, or a proven wallet equal to the kernel's operator (both compared as addresses),
 * or, for a kernel registered under a sign-up handle, the key that holds that handle: the server
 * issues each handle to one sign-up, so presenting its key proves it.
 */
export function mayDecide(a: KernelAuthority, operatorAddress: unknown): boolean {
  if (a.admin) return true;
  const owner = ownerOf(operatorAddress);
  if (isSignupHandle(owner) && a.apiKeyId != null && a.claimed?.toLowerCase() === owner) return true;
  if (owner === null || !WALLET_RE.test(owner) || a.provenWallet === null || !WALLET_RE.test(a.provenWallet)) return false;
  return a.provenWallet.toLowerCase() === owner;
}

/** Registration owner writes require an explicitly approved proof source, or the admin secret. */
export function mayWriteKernelAsOwner(a: KernelAuthority, operatorAddress: unknown): boolean {
  if (a.admin) return true;
  return OWNER_PROOF_SOURCES.has(a.provenWalletVia ?? "") && mayDecide(a, operatorAddress);
}

/** Anyone who may decide, or the caller whose key's identity is the kernel's recorded operator. */
export function mayOperate(a: KernelAuthority, operatorAddress: unknown): boolean {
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
      "Starting the machine again, or another decision about it, needs a key or session from a sign-in with the machine's operator wallet, or the administrator of this server (the admin secret together with an API key). If your machine was registered with an e-mail address and has no wallet, ask the administrator of this server.",
  },
  read: {
    error: "forbidden",
    reason: "operator_proof_required",
    message:
      "Reading this machine's records needs a key or session from a sign-in with the machine's operator wallet, or the administrator of this server (the admin secret together with an API key). If your machine was registered with an e-mail address and has no wallet, ask the administrator of this server.",
  },
  stop_or_submit: {
    error: "forbidden",
    reason: "operator_proof_required",
    message:
      "Stopping a kernel or queueing an approval needs the gateway admin secret, proof that you control the kernel's operator wallet (wallet sign-in), or the key of the sign-up the kernel is registered under. An operator id that only names a wallet is not proof.",
  },
  stop: {
    error: "forbidden",
    reason: "operator_proof_required",
    message:
      "Stopping a kernel needs the gateway admin secret, proof that you control the kernel's operator wallet (wallet sign-in), the key of the sign-up the kernel is registered under, the API key that made the kernel's signed registration, or a key whose operator id is the kernel's recorded operator (a key that may run the kernel).",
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
 * The id of the API key that registered this kernel with the signing key it holds now, or null. The kernel row
 * holds no key id; the registration challenge does: issueKernelRegistrationChallenge records the key that asked
 * for it (created_by_key_id), and verifyKernelRegistrationProof marks it consumed when the registration it signs
 * is accepted. The latest consumed challenge whose algorithm and signer are the kernel's recorded signer names
 * that key. A kernel with no proven signer, or registered by a session or without a challenge, has none.
 */
export function registeringKeyOf(kernelId: string): string | null {
  const row = getStore().db.get<{ keyId: string | null }>(sql`
    SELECT created_by_key_id AS keyId FROM kernel_registration_challenges
    WHERE id = (${registeringChallengeId(sql`${kernelId}`)})`);
  return row?.keyId ?? null;
}

/**
 * The query for the id of the consumed challenge that registeringKeyOf reads, for the kernel named by `kernelId`
 * (a value or an outer column). The prune of expired challenges spares this row, so the record outlives the
 * challenge's time limit.
 */
export function registeringChallengeId(kernelId: SQL): SQL {
  return sql`SELECT c.id
    FROM kernel_registration_challenges c JOIN shop_kernels k ON k.id = c.kernel_id
    WHERE c.kernel_id = ${kernelId} AND c.consumed_at IS NOT NULL
      AND k.signing_key_algorithm IS NOT NULL AND c.algorithm = k.signing_key_algorithm
      AND lower(c.signer) = lower(CASE WHEN k.signing_key_algorithm = 'ed25519' THEN k.signing_key_public_key ELSE k.signing_address END)
    ORDER BY c.consumed_at DESC LIMIT 1`;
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
  // "operate" (the kernel's own running: heartbeat, capability announce, the device relay) and the
  // stop accept the key's identity; every other action needs the proven wallet or the admin. Whoever
  // may run a machine may always stop it: a stop too many costs time, a stop that can't be pressed
  // costs more. Machines whose software never makes a signed registration (print-host, the liquid
  // handler's agent) keep the stop with their own key that way. The stop also accepts the very key
  // that made the kernel's signed registration, by its id (registeringKeyOf).
  let allowed = action === "operate" || action === "stop" ? mayOperate(a, kernel.operatorAddress) : mayDecide(a, kernel.operatorAddress);
  if (!allowed && action === "stop" && a.apiKeyId != null) {
    try {
      allowed = registeringKeyOf(kernelId) === a.apiKeyId;
    } catch (err) {
      req.log.warn({ kernelId, err }, "registration record read for a stop failed");
      return { status: 503, body: { error: "read_failed", message: "The kernel's registration record could not be read to check who may stop it. Try again shortly." } };
    }
  }
  return allowed ? null : { status: 403, body: REFUSALS[action] };
}

const KERNEL_NOT_FOUND = { error: "kernel_not_found", message: "No kernel with this id is registered." };
/** The refusal of a read to a caller who may run the kernel but hasn't proven it is its operator. */
export const READ_NEEDS_OPERATOR_PROOF = {
  error: "forbidden",
  reason: "operator_proof_required",
  message:
    "Your key may run this kernel, but reading this needs more: proof that you control the kernel's operator wallet (wallet sign-in), or the gateway admin secret. A key's operator id that only names the operator is not that proof.",
};
/** The same refusal on the support routes, which also says how an older key's owner reads the replies. */
export const SUPPORT_READ_NEEDS_OPERATOR_PROOF = {
  ...READ_NEEDS_OPERATOR_PROOF,
  message: READ_NEEDS_OPERATOR_PROOF.message + " " +
    "Your messages still reach support. To read the replies, sign in with the operator wallet on the site and use the key it gives you (good for up to 12 hours); if the machine was registered with an e-mail address, ask the administrator of this server.",
};

/**
 * A read of a kernel's records ("read"): null when allowed. A caller who may run the kernel ("operate") but has not
 * proven it is its operator gets 403 with READ_NEEDS_OPERATOR_PROOF, so its program can say what is missing; every
 * other caller who may not read gets the answer of a kernel that is not registered (404).
 */
export function refuseKernelRead(
  req: FastifyRequest, a: KernelAuthority, kernelId: string, proofRefusal: typeof READ_NEEDS_OPERATOR_PROOF = READ_NEEDS_OPERATOR_PROOF,
): Refusal | null {
  const refused = refuseKernelAction(req, a, kernelId, "read");
  if (refused?.status !== 403) return refused;
  const mayRun = refuseKernelAction(req, a, kernelId, "operate") === null;
  return mayRun ? { status: 403, body: proofRefusal } : { status: 404, body: KERNEL_NOT_FOUND };
}
