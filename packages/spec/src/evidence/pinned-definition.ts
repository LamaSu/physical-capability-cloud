/**
 * Pure, offline resolution of one pinned, bundled capability definition, its
 * evidence requirements and the committed program for the pinned tier.
 *
 * This does not authorize funding or release: it never calls
 * assertAcceptedProgramForTier, takes no committed-program hash from a deal,
 * returns no release mode, and adds no signature, key or message format.
 * Tier-zero buyer approval stays with the settlement escrow.
 */

import { computeContractDigest } from "../csd/capability-contract-identity.js";
import { CsdSchema, type CSD } from "../csd/schema.js";
import printAndMail from "../csds/document-print-and-mail.csd.json" with { type: "json" };
import printLeg from "../csds/document-print-leg.csd.json" with { type: "json" };
import type { AssuranceTier } from "../types/common.js";
import { canonicalize, canonicalSnapshot } from "../util/canonical.js";
import {
  requiredRegistryPins,
  resolveAcceptedProgram,
  tierNumber,
  type CommittedProgram,
  type RequiredRegistryPin,
} from "./committed-program.js";
import {
  compileTierLadder,
  computeTierLadderDigest,
  PINNED_TIER_LADDER_DIGESTS,
  type TierLadderV1,
} from "./tier-ladder.js";

export interface PinnedDefinitionPin {
  csdUrl: string;
  csdVersion: string;
  contractDigest: `sha256:${string}`;
  ladderDigest: `0x${string}`;
  tierKey: string;
  programHash: `0x${string}` | null;
  notBefore: number;
  notAfter: number;
}

export type PinnedDefinitionFailureCode =
  | "invalid-pin"
  | "invalid-input"
  | "placeholder-pin"
  | "not-yet-valid"
  | "expired"
  | "unsupported-definition"
  | "unsupported-tier"
  | "program-mismatch"
  | "definition-not-pinned"
  | "definition-retired"
  | "evidence-requirements-changed"
  | "pin-inconsistent"
  | "definition-changed";

export type PinnedDefinitionResult =
  | {
      ok: true;
      csdUrl: string;
      csdVersion: string;
      contractDigest: `sha256:${string}`;
      ladderDigest: `0x${string}`;
      tier: AssuranceTier;
      ladder: TierLadderV1;
      program: CommittedProgram | null;
      programHash: `0x${string}` | null;
      registryPins: RequiredRegistryPin[];
    }
  | { ok: false; code: PinnedDefinitionFailureCode };

const PIN_FIELDS = [
  "csdUrl", "csdVersion", "contractDigest", "ladderDigest",
  "tierKey", "programHash", "notBefore", "notAfter",
] as const;
const CONTRACT_DIGEST = /^sha256:[0-9a-fA-F]{64}$/;
const LADDER_DIGEST = /^0x[0-9a-f]{64}$/;
const PROGRAM_HASH = /^0x[0-9a-fA-F]{64}$/;
const PLACEHOLDER = /^(placeholder|todo|tbd|changeme)$/i;
const ZERO_DIGEST = /^(sha256:|0x)0{64}$/;

// Private trusted definitions, independent of the caller's CSD and pin.
const BUNDLED_DEFINITIONS: Readonly<Record<string, CSD>> = Object.freeze(
  Object.fromEntries([printAndMail, printLeg].map((raw) => {
    const csd = CsdSchema.parse(raw);
    return [csd.url, csd];
  })),
);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read even aliased caller objects once, then canonicalize only owned copies. */
function snapshotData<T>(input: unknown): T {
  const copies = new WeakMap<object, object>();
  function copy(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    const previous = copies.get(value);
    if (previous !== undefined) return previous;
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("expected plain data");
    }
    const result = array ? [] : Object.create(null);
    copies.set(value, result);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) {
        throw new TypeError("expected an own data property");
      }
      Object.defineProperty(result, key, { ...descriptor, value: copy(descriptor.value) });
    }
    return result;
  }
  return canonicalSnapshot<T>(copy(input)).value;
}

function isPin(value: unknown): value is PinnedDefinitionPin {
  if (!isObject(value) || Object.keys(value).length !== PIN_FIELDS.length ||
      !PIN_FIELDS.every((key) => Object.hasOwn(value, key))) return false;
  if (typeof value.csdUrl !== "string" || value.csdUrl.length === 0 ||
      typeof value.csdVersion !== "string" || value.csdVersion.length === 0 ||
      typeof value.contractDigest !== "string" || !CONTRACT_DIGEST.test(value.contractDigest) ||
      typeof value.ladderDigest !== "string" || !LADDER_DIGEST.test(value.ladderDigest) ||
      typeof value.tierKey !== "string") return false;
  const k = tierNumber(value.tierKey);
  if (k === null || !Number.isSafeInteger(k) || value.tierKey !== `tier${k}`) return false;
  return (k === 0 ? value.programHash === null :
      typeof value.programHash === "string" && PROGRAM_HASH.test(value.programHash)) &&
    Number.isSafeInteger(value.notBefore) && Number.isSafeInteger(value.notAfter) &&
    (value.notBefore as number) < (value.notAfter as number);
}

function nameOf(url: string): string {
  return /^pcc:\/\/capabilities\/([^/]+)(?:\/|$)/i.exec(url)?.[1] ?? "";
}

/** Resolve only owned plain data; all caller fields are snapshotted before awaiting. */
export async function resolvePinnedDefinition(
  pin: unknown,
  csd: unknown,
  nowSeconds: unknown,
): Promise<PinnedDefinitionResult> {
  let pinned: PinnedDefinitionPin;
  try {
    if (!isObject(pin)) return { ok: false, code: "invalid-pin" };
    // Check keys before canonicalSnapshot can omit undefined object members.
    // Only the snapshot reads their values, once, through own data descriptors.
    const keys = Reflect.ownKeys(pin);
    if (keys.length !== PIN_FIELDS.length ||
        !keys.every((key) => typeof key === "string" && PIN_FIELDS.some((field) => field === key))) {
      return { ok: false, code: "invalid-pin" };
    }
    const snapshot = snapshotData<unknown>(pin);
    if (!isPin(snapshot)) return { ok: false, code: "invalid-pin" };
    pinned = snapshot;
  } catch {
    return { ok: false, code: "invalid-pin" };
  }

  let definition: CSD;
  try {
    if (!Number.isSafeInteger(nowSeconds)) return { ok: false, code: "invalid-input" };
    const snapshot = snapshotData<CSD>(csd);
    if (!CsdSchema.safeParse(snapshot).success) return { ok: false, code: "invalid-input" };
    // Validate without replacing the snapshot with schema-stripped data: the
    // contract digest commits to every owned field in the supplied document.
    definition = snapshot;
  } catch {
    return { ok: false, code: "invalid-input" };
  }

  try {
    const name = nameOf(pinned.csdUrl);
    if (pinned.csdVersion === "0.0.0" || PLACEHOLDER.test(name) ||
        Object.values(pinned).some((value) => typeof value === "string" &&
          (PLACEHOLDER.test(value) || ZERO_DIGEST.test(value)))) {
      return { ok: false, code: "placeholder-pin" };
    }
    if ((nowSeconds as number) < pinned.notBefore) return { ok: false, code: "not-yet-valid" };
    if ((nowSeconds as number) >= pinned.notAfter) return { ok: false, code: "expired" };
    if (!Object.hasOwn(PINNED_TIER_LADDER_DIGESTS, pinned.csdUrl) ||
        PINNED_TIER_LADDER_DIGESTS[pinned.csdUrl] !== pinned.ladderDigest ||
        !Object.hasOwn(BUNDLED_DEFINITIONS, pinned.csdUrl)) {
      return { ok: false, code: "unsupported-definition" };
    }

    const k = tierNumber(pinned.tierKey)!;
    const accepted = resolveAcceptedProgram(name, pinned.tierKey);
    if (!accepted.ok) return { ok: false, code: "unsupported-tier" };
    // Detach the registry program too, so no returned data aliases shared input.
    const program = canonicalSnapshot<CommittedProgram | null>(accepted.program).value;
    let ladder: TierLadderV1 | null = null;
    try {
      ladder = await compileTierLadder(definition);
    } catch {
      // A compile failure is refused at the digest step, after the earlier
      // program and definition checks. A compiled ladder bounds the tier now.
    }
    if (ladder !== null && k >= ladder.tiers.length) return { ok: false, code: "unsupported-tier" };
    if (accepted.programHash !== (pinned.programHash?.toLowerCase() ?? null)) {
      return { ok: false, code: "program-mismatch" };
    }
    if (definition.url !== pinned.csdUrl || definition.version !== pinned.csdVersion) {
      return { ok: false, code: "definition-not-pinned" };
    }
    if (definition.status === "retired") return { ok: false, code: "definition-retired" };

    const own = await computeContractDigest(definition);
    if (ladder === null) return { ok: false, code: "evidence-requirements-changed" };
    const honest = computeTierLadderDigest(ladder);
    if (honest !== pinned.ladderDigest) {
      // The ladder embeds the WHOLE contract digest. Compare the actual tier
      // requirements with the trusted bundle to distinguish a metadata edit
      // from changed evidence, without substituting the pin's contract digest.
      const bundledLadder = await compileTierLadder(BUNDLED_DEFINITIONS[pinned.csdUrl]!);
      if (computeTierLadderDigest(bundledLadder) !== pinned.ladderDigest ||
          canonicalize(ladder.tiers) !== canonicalize(bundledLadder.tiers)) {
        return { ok: false, code: "evidence-requirements-changed" };
      }
      return { ok: false, code: "definition-changed" };
    }
    if (own !== pinned.contractDigest.toLowerCase()) return { ok: false, code: "pin-inconsistent" };
    const pins = requiredRegistryPins(definition.evidence!, k);
    if (!pins.ok) return { ok: false, code: "evidence-requirements-changed" };
    return {
      ok: true,
      csdUrl: pinned.csdUrl,
      csdVersion: pinned.csdVersion,
      contractDigest: own,
      ladderDigest: honest,
      tier: k as AssuranceTier,
      ladder,
      program,
      programHash: accepted.programHash,
      registryPins: pins.pins,
    };
  } catch {
    // Compilation, hashing and registry-pin extraction all fail closed.
    return { ok: false, code: "evidence-requirements-changed" };
  }
}
