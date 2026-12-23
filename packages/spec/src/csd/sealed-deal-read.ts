import { sha256 } from "@noble/hashes/sha256";
import { canonicalize } from "../util/canonical.js";
import { ACCEPTED_DEAL_DOMAIN } from "./accepted-plan-compiler.js";

export const RECOGNIZED_ACCEPTED_DEAL_DOMAINS: readonly string[] = Object.freeze([
  ACCEPTED_DEAL_DOMAIN,
]);

const REQUIRED_KEYS = [
  "domain",
  "planId",
  "requestId",
  "reservationId",
  "currency",
  "currencyDecimals",
  "totalObligationBaseUnits",
  "compositionRoot",
  "capabilityContractRoot",
  "agreementHash",
  "economicTermsHash",
  "rightsTermsHash",
  "jobs",
  "nodeToUnit",
] as const;

const ALLOWED_KEYS = new Set<string>([...REQUIRED_KEYS, "bonds"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

/** Read stored canonical deal bytes only when they match the payer-approved digest. */
export function readSealedAcceptedDeal(
  preimage: string,
  approvedDigest: string,
):
  | { ok: true; domain: string; deal: Readonly<Record<string, unknown>> }
  | {
    ok: false;
    reason: "malformed-digest" | "digest-mismatch" | "not-canonical" | "malformed" | "unrecognized-version";
  } {
  try {
    if (typeof approvedDigest !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(approvedDigest)) {
      return { ok: false, reason: "malformed-digest" };
    }
    if (typeof preimage !== "string") return { ok: false, reason: "malformed" };

    const digest = `0x${Array.from(
      sha256(new TextEncoder().encode(preimage)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("")}`;
    if (digest !== approvedDigest.toLowerCase()) return { ok: false, reason: "digest-mismatch" };

    let parsed: unknown;
    try {
      parsed = JSON.parse(preimage);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (!isPlainObject(parsed)) return { ok: false, reason: "malformed" };
    try {
      if (canonicalize(parsed) !== preimage) return { ok: false, reason: "not-canonical" };
    } catch {
      return { ok: false, reason: "not-canonical" };
    }

    const domain = Object.hasOwn(parsed, "domain") ? parsed.domain : undefined;
    if (typeof domain !== "string" || !RECOGNIZED_ACCEPTED_DEAL_DOMAINS.includes(domain)) {
      return { ok: false, reason: "unrecognized-version" };
    }
    if (
      REQUIRED_KEYS.some((key) => !Object.hasOwn(parsed, key)) ||
      Object.keys(parsed).some((key) => !ALLOWED_KEYS.has(key))
    ) {
      return { ok: false, reason: "malformed" };
    }
    if (Object.hasOwn(parsed, "bonds")) {
      const bonds = parsed.bonds;
      if (!isPlainObject(bonds) || !Array.isArray(bonds.fundingOrder) || !Array.isArray(bonds.entries)) {
        return { ok: false, reason: "malformed" };
      }
    }

    // JSON.parse owns this fresh tree; freezing it never touches caller-owned objects.
    deepFreeze(parsed);
    return { ok: true, domain, deal: parsed };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}
