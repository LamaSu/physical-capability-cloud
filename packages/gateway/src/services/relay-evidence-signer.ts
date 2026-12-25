/**
 * Checks a device-signed node evidence package against the signing key registered
 * for the job's kernel, before POST /api/operator/evidence stores it.
 *
 * - The kernel has no registered signer (no key and no address on file): accept,
 *   unverified. This is the behavior from before this check existed.
 * - The kernel has a registered Ed25519 key: the package must be signed with
 *   ed25519 by that key (the hex is compared after normalizing case and the 0x
 *   prefix), and the signature must verify over the UTF-8 bytes of bundleHash.
 * - Any other registered signer (for example a secp256k1 address only) cannot
 *   have produced an Ed25519 package, so the package is refused.
 *
 * Pure: no I/O, no database access.
 */

import { normalizePublicKeyHex, verifyEd25519Signature } from "../auth/ed25519.js";
import type { KernelSignerColumns, StoredSignature } from "./device-evidence-settlement.js";

export type RelaySignerCheck =
  | { ok: true; verified: boolean }
  | { ok: false; reason: "signer_not_registered" | "signature_invalid" };

function present(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

export function checkRelayEvidenceSigner(
  signature: StoredSignature,
  bundleHash: string,
  kernel: KernelSignerColumns | null | undefined,
): RelaySignerCheck {
  const hasKey = present(kernel?.signingKeyPublicKey);
  const hasAddress = present(kernel?.signingAddress);
  if (!kernel || (!hasKey && !hasAddress)) return { ok: true, verified: false };

  const registered =
    kernel.signingKeyAlgorithm === "ed25519" && hasKey
      ? normalizePublicKeyHex(kernel.signingKeyPublicKey as string)
      : null;
  if (registered === null) return { ok: false, reason: "signer_not_registered" };

  if (signature.algorithm !== "ed25519") return { ok: false, reason: "signer_not_registered" };
  if (normalizePublicKeyHex(signature.signer) !== registered) {
    return { ok: false, reason: "signer_not_registered" };
  }

  if (!verifyEd25519Signature(registered, Buffer.from(bundleHash, "utf8"), signature.value)) {
    return { ok: false, reason: "signature_invalid" };
  }
  return { ok: true, verified: true };
}
