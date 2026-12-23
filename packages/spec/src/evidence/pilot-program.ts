/** Offline resolution of one pinned pilot definition and its exact buyer approval. */
import { createPublicKey, verify } from "node:crypto";

import { computeContractDigest } from "../csd/capability-contract-identity.js";
import { DIGEST_PATTERN } from "../csd/composition-commitment.js";
import { CsdSchema, type CSD } from "../csd/schema.js";
import type { SHA256 } from "../types/common.js";
import { canonicalSnapshot } from "../util/canonical.js";
import {
  assertAcceptedProgramForTier,
  resolveAcceptedProgram,
  type RequiredRegistryPin,
} from "./committed-program.js";
import {
  isTaggedDigest,
  parseEd25519PublicKeyHex,
  parseEd25519SignatureHex,
  parseTaggedDigest,
} from "./signing-preimage.js";
import {
  compileTierLadder,
  computeTierLadderDigest,
  PINNED_TIER_LADDER_DIGESTS,
} from "./tier-ladder.js";

export interface PilotProgramPin {
  csdUrl: string;
  csdVersion: string;
  contractDigest: SHA256;
  ladderDigest: `0x${string}`;
  /** A canonical non-zero tierN key. */
  tierKey: `tier${number}`;
  programHash: `0x${string}`;
  notBefore: number;
  notAfter: number;
}

export type PilotProgramFailureCode =
  | "invalid-pin"
  | "invalid-input"
  | "placeholder-pin"
  | "pin-not-yet-valid"
  | "pin-expired"
  | "pin-ladder-unknown"
  | "pin-program-unknown"
  | "definition-not-pinned"
  | "definition-retired"
  | "evidence-requirements-changed"
  | "definition-changed"
  | "program-on-tier-zero"
  | "unsupported-tier"
  | "placeholder-program"
  | "program-gate-refused";

export type PilotProgramResult =
  | { ok: true; tier: 0; determination: "buyer-approval"; programHash: null }
  | {
      ok: true;
      tier: number;
      determination: "committed-program";
      programHash: `0x${string}`;
      ladderDigest: `0x${string}`;
      contractDigest: SHA256;
      registryPins: RequiredRegistryPin[];
    }
  | { ok: false; code: PilotProgramFailureCode; reason?: string };

const PIN_FIELDS = [
  "csdUrl", "csdVersion", "contractDigest", "ladderDigest", "tierKey",
  "programHash", "notBefore", "notAfter",
] as const;
const REQUEST_FIELDS = ["csd", "tierKey", "committedProgramHash", "nowSeconds"] as const;
const CAPABILITY_URL = /^pcc:\/\/capabilities\/([^/]+)\/v[0-9]+$/;
const NON_ZERO_TIER = /^tier[1-9][0-9]*$/;
const UNIT_ID = /^0x[0-9a-f]{64}$/;
const PLACEHOLDER_TEXT = /placeholder|todo|tbd|changeme/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Capture each required own data field once, without invoking caller getters. */
function readFields(input: unknown, fields: readonly string[], exact = false): Record<string, unknown> {
  if (!isRecord(input)) throw new TypeError("expected an object");
  if (exact) {
    const keys = Reflect.ownKeys(input);
    if (keys.length !== fields.length || keys.some((key) => typeof key !== "string" || !fields.includes(key))) {
      throw new TypeError("unexpected fields");
    }
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) {
      throw new TypeError("expected an own data field");
    }
    result[field] = descriptor.value;
  }
  return result;
}

/** Called only for strings in a digest grammar; prefixes are never part of the hex. */
function isZeroDigest(digest: string): boolean {
  return /^(?:sha256:|0x)0{64}$/.test(digest);
}

/**
 * Resolve only the exact pinned revision, then apply the production program gate.
 * All caller data is captured before the first await, so hashing and the gate
 * cannot observe different definitions. Every refusal follows the documented order.
 */
export async function resolvePilotProgram(pinInput: unknown, input: unknown): Promise<PilotProgramResult> {
  let pin: PilotProgramPin;
  try {
    const raw = readFields(pinInput, PIN_FIELDS, true);
    if (typeof raw.csdUrl !== "string" || !CAPABILITY_URL.test(raw.csdUrl) ||
      !CsdSchema.shape.version.safeParse(raw.csdVersion).success ||
      !isTaggedDigest(raw.contractDigest) ||
      typeof raw.ladderDigest !== "string" || !DIGEST_PATTERN.test(raw.ladderDigest) ||
      typeof raw.tierKey !== "string" || !NON_ZERO_TIER.test(raw.tierKey) ||
      typeof raw.programHash !== "string" || !DIGEST_PATTERN.test(raw.programHash) ||
      !Number.isSafeInteger(raw.notBefore) || !Number.isSafeInteger(raw.notAfter) ||
      (raw.notBefore as number) >= (raw.notAfter as number)) {
      return { ok: false, code: "invalid-pin" };
    }
    pin = raw as unknown as PilotProgramPin;
  } catch {
    return { ok: false, code: "invalid-pin" };
  }

  let csd: CSD;
  let tierKey: string;
  let committedProgramHash: string | null;
  let nowSeconds: number;
  try {
    const raw = readFields(input, REQUEST_FIELDS);
    if (!isRecord(raw.csd) || typeof raw.tierKey !== "string" ||
      (raw.committedProgramHash !== null && typeof raw.committedProgramHash !== "string") ||
      !Number.isSafeInteger(raw.nowSeconds)) {
      return { ok: false, code: "invalid-input" };
    }
    csd = canonicalSnapshot<CSD>(raw.csd).value;
    tierKey = raw.tierKey;
    committedProgramHash = raw.committedProgramHash;
    nowSeconds = raw.nowSeconds as number;
  } catch {
    return { ok: false, code: "invalid-input" };
  }

  if (Object.values(pin).some((value) => typeof value === "string" && PLACEHOLDER_TEXT.test(value)) ||
    pin.csdVersion === "0.0.0" ||
    [pin.contractDigest, pin.ladderDigest, pin.programHash].some(isZeroDigest)) {
    return { ok: false, code: "placeholder-pin" };
  }
  if (nowSeconds < pin.notBefore) return { ok: false, code: "pin-not-yet-valid" };
  if (nowSeconds >= pin.notAfter) return { ok: false, code: "pin-expired" };

  if (!Object.hasOwn(PINNED_TIER_LADDER_DIGESTS, pin.csdUrl) ||
    pin.ladderDigest !== PINNED_TIER_LADDER_DIGESTS[pin.csdUrl]) {
    return { ok: false, code: "pin-ladder-unknown" };
  }
  const name = CAPABILITY_URL.exec(pin.csdUrl)![1]!;
  try {
    const program = resolveAcceptedProgram(name, pin.tierKey);
    if (!program.ok || program.programHash !== pin.programHash) {
      return { ok: false, code: "pin-program-unknown" };
    }
  } catch {
    return { ok: false, code: "pin-program-unknown" };
  }

  if (csd.url !== pin.csdUrl || csd.version !== pin.csdVersion) {
    return { ok: false, code: "definition-not-pinned" };
  }
  if (csd.status === "retired") return { ok: false, code: "definition-retired" };

  try {
    const ladder = await compileTierLadder(csd);
    if (computeTierLadderDigest({ ...ladder, capabilityContractDigest: pin.contractDigest }) !== pin.ladderDigest) {
      return { ok: false, code: "evidence-requirements-changed" };
    }
  } catch {
    return { ok: false, code: "evidence-requirements-changed" };
  }
  try {
    if (await computeContractDigest(csd) !== pin.contractDigest) {
      return { ok: false, code: "definition-changed" };
    }
  } catch {
    return { ok: false, code: "definition-changed" };
  }

  if (tierKey === "tier0") {
    return committedProgramHash !== null
      ? { ok: false, code: "program-on-tier-zero" }
      : { ok: true, tier: 0, determination: "buyer-approval", programHash: null };
  }
  if (tierKey !== pin.tierKey) return { ok: false, code: "unsupported-tier" };
  if (committedProgramHash !== null && isZeroDigest(committedProgramHash)) {
    return { ok: false, code: "placeholder-program" };
  }
  try {
    const gate = assertAcceptedProgramForTier({ csd: name, tierKey, evidence: csd.evidence!, committedProgramHash });
    if (!gate.ok) return { ok: false, code: "program-gate-refused", reason: gate.code };
    return {
      ok: true,
      tier: Number(tierKey.slice(4)),
      determination: "committed-program",
      programHash: pin.programHash,
      ladderDigest: pin.ladderDigest,
      contractDigest: pin.contractDigest,
      registryPins: gate.registryPins,
    };
  } catch {
    return { ok: false, code: "program-gate-refused", reason: "invalid-input" };
  }
}

/** Fixed key order and a leading '{' separate this message from digest signatures. */
export function tierZeroBuyerApprovalPreimage(unitId: string, packageDigest: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    contract: "pcc.evidence.tier0-buyer-approval.v1",
    unitId,
    packageDigest: parseTaggedDigest(packageDigest),
  }));
}

export type TierZeroBuyerApprovalResult =
  | { ok: true }
  | { ok: false; code: "invalid-approval" | "placeholder" | "unit-mismatch" | "package-mismatch" | "bad-signature" };

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Verify the buyer signed this exact unit and evidence package. Never throws. */
export function verifyTierZeroBuyerApproval(approval: unknown, expected: unknown): TierZeroBuyerApprovalResult {
  let actual: Record<string, unknown>;
  let wanted: Record<string, unknown>;
  let signature: Uint8Array;
  let publicKey: Uint8Array;
  try {
    actual = readFields(approval, ["unitId", "packageDigest", "signature"]);
    wanted = readFields(expected, ["unitId", "packageDigest", "buyerPublicKey"]);
    if (typeof actual.unitId !== "string" || !UNIT_ID.test(actual.unitId) ||
      typeof wanted.unitId !== "string" || !UNIT_ID.test(wanted.unitId) ||
      !isTaggedDigest(actual.packageDigest) || !isTaggedDigest(wanted.packageDigest)) {
      return { ok: false, code: "invalid-approval" };
    }
    signature = parseEd25519SignatureHex(actual.signature);
    publicKey = parseEd25519PublicKeyHex(wanted.buyerPublicKey);
  } catch {
    return { ok: false, code: "invalid-approval" };
  }

  if ([actual.unitId, actual.packageDigest, wanted.unitId, wanted.packageDigest].some((value) => isZeroDigest(value as string))) {
    return { ok: false, code: "placeholder" };
  }
  if (actual.unitId !== wanted.unitId) return { ok: false, code: "unit-mismatch" };
  if (actual.packageDigest !== wanted.packageDigest) return { ok: false, code: "package-mismatch" };
  try {
    const key = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKey)]),
      format: "der",
      type: "spki",
    });
    return verify(null, tierZeroBuyerApprovalPreimage(actual.unitId as string, actual.packageDigest), key, signature)
      ? { ok: true }
      : { ok: false, code: "bad-signature" };
  } catch {
    return { ok: false, code: "bad-signature" };
  }
}
