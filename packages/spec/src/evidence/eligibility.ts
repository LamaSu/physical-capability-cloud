/**
 * Evidence-eligibility lint (spec §5) — the concrete tier-eligibility rule.
 *
 * The rule (report-only first, then the oracle — same logic both places):
 *
 *   A CSD is tier-N eligible iff for every k ≤ N its tier-k evidence set
 *     (a) is non-empty,
 *     (b) references only status:"active" primitives (unknown/reserved make the
 *         containing tier ineligible), each with tierSupport ∋ k,
 *     (c) satisfies dependency closure (every dependsOn present in the same or
 *         lower tier),
 *     (d) for k ≥ 2 includes ≥1 Family-G (human-attestation) primitive — the
 *         tier≥2 human floor the oracle already enforces, and
 *     (e) for k ≥ 1 includes ≥1 primitive that is NOT decl.self_attested (the
 *         typed tier-0 floor grants only tier 0).
 *   Anything else (an unknown id, a reserved primitive, a free-text-only
 *   required[]) makes THAT tier ineligible, so for k ≥ 1 the CSD caps below
 *   it: at tier 0 when it sits in tier 1, at tier k-1 when it sits in tier k.
 *   An unknown/reserved primitive in tier 0 blocks ascent while retaining the
 *   listable tier-0 floor. Tiers below an ineligible higher tier do not depend
 *   on it, and the ascent is monotone. Tier 0 is the permissionless on-ramp.
 *
 * This is REPORT-ONLY by default: it returns an ELIGIBLE/CAPPED(reason) verdict;
 * callers do not (yet) reject registration on it. Pass
 * `requireImplementedVerifier: true` for the oracle-enforcing path, where a
 * referenced primitive whose verifier has not shipped caps its tier (spec §8
 * stub policy). Verifier stubs are surfaced as advisories in report-only mode.
 */

import {
  EVIDENCE_PRIMITIVES,
  HUMAN_ATTESTATION_FAMILY,
  type EvidencePrimitiveDef,
} from "./primitives.js";
import type { CSD, CsdEvidenceTier } from "../csd/schema.js";

const TIER_KEY = /^tier([0-3])$/;

export interface TierEligibility {
  tier: number;
  /** Strict result of the tier's checks. */
  eligible: boolean;
  /** Empty when eligible; else the capping reasons. */
  reasons: string[];
  /** Advisory (non-capping in report-only): referenced primitives whose verifier
   *  is not yet live. Becomes a capping reason under requireImplementedVerifier. */
  stubVerifierPrimitives: string[];
}

export interface CsdEligibilityReport {
  url: string;
  verdict: "ELIGIBLE" | "CAPPED";
  /** Highest tier N for which tiers 0..N are all eligible. Always ≥ 0: tier 0 is
   *  the permissionless, always-listable floor. */
  eligibleTier: number;
  /** Highest tier the CSD declares evidence for. */
  declaredTier: number;
  perTier: TierEligibility[];
  /** First capping reason (from the tier that capped), when CAPPED. */
  cappedReason?: string;
}

export interface EligibilityOptions {
  /** Primitive index to resolve ids against. Defaults to the v1 vocabulary. */
  index?: ReadonlyMap<string, EvidencePrimitiveDef>;
  /** Oracle-enforcing mode (spec §8 stub policy): a referenced primitive whose
   *  verifierStatus !== "live" caps its tier. Default false = report-only lint. */
  requireImplementedVerifier?: boolean;
}

function defaultIndex(): ReadonlyMap<string, EvidencePrimitiveDef> {
  return new Map(EVIDENCE_PRIMITIVES.map((d) => [d.id, d]));
}

/**
 * `value[key]` when it is an own property of `value`; an inherited value reads as
 * undefined. Null and undefined throw, as a plain read does.
 */
function ownValue(value: unknown, key: string): unknown {
  return Object.hasOwn(value as object, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * The elements of a tier's primitives, one at a time. An array's `length` is read
 * once, each index below it is checked once as an own property, and each element
 * the array owns is read once, when the loop reaches it. At the first index the
 * array doesn't own, a TypeError is thrown and no later index is read, so no
 * prototype can fill a hole. A primitive string yields its characters, as for...of
 * does. Any other value throws a TypeError before an element is read.
 */
function* ownElements(values: unknown): Generator<unknown, void, undefined> {
  if (typeof values === "string") {
    yield* values;
    return;
  }
  if (!Array.isArray(values)) throw new TypeError("a tier's primitives is neither an array nor a string");
  const length = values.length;
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(values, i)) throw new TypeError(`a tier's primitives has no own element at index ${i}`);
    yield values[i];
  }
}

/**
 * Evaluate one tier's structured `primitives[]` against the rule. `priorIds` is
 * the set of primitive ids present in strictly-lower tiers (for same-or-lower
 * dependency closure).
 */
function evaluateTier(
  k: number,
  tier: CsdEvidenceTier,
  index: ReadonlyMap<string, EvidencePrimitiveDef>,
  priorIds: ReadonlySet<string>,
  requireVerifier: boolean,
): TierEligibility {
  const reasons: string[] = [];
  const stubVerifierPrimitives: string[] = [];
  const refs = (ownValue(tier, "primitives") ?? []) as NonNullable<CsdEvidenceTier["primitives"]>;

  // Legacy free-text-only tier (no structured primitives[]).
  if (refs.length === 0) {
    if (k >= 1) {
      reasons.push(
        `tier${k}: no structured primitives[] — legacy free-text required[] caps the CSD below tier ${k}`,
      );
    }
    return { tier: k, eligible: reasons.length === 0, reasons, stubVerifierPrimitives };
  }

  // same-or-lower id set for dependency closure.
  const availableIds = new Set(priorIds);
  for (const ref of ownElements(refs)) availableIds.add(ownValue(ref, "id") as string);

  let hasNonDecl = false;
  let hasHumanAttestation = false;
  const capEffect = k === 0
    ? "blocks ascent above the listable tier-0 floor"
    : `caps the CSD below tier ${k}`;

  for (const ref of ownElements(refs)) {
    const id = ownValue(ref, "id") as string;
    const def = index.get(id);
    if (!def) {
      reasons.push(`tier${k}: unknown primitive "${id}" — ${capEffect}`);
      continue;
    }
    if (def.status !== "active") {
      reasons.push(
        `tier${k}: primitive "${id}" is status:${def.status} — ${capEffect}`,
      );
      continue;
    }
    if (!def.tierSupport.some((t) => t.tier === k)) {
      reasons.push(`tier${k}: primitive "${id}" does not support tier ${k}`);
    }
    if (def.verifierStatus !== "live") {
      stubVerifierPrimitives.push(id);
      if (requireVerifier) {
        reasons.push(
          `tier${k}: primitive "${id}" verifier not implemented (${def.verifierStatus})`,
        );
      }
    }
    for (const dep of def.dependsOn ?? []) {
      if (!availableIds.has(dep)) {
        reasons.push(
          `tier${k}: primitive "${id}" depends on "${dep}" absent from tier ≤ ${k}`,
        );
      }
    }
    if (def.id !== "decl.self_attested") hasNonDecl = true;
    if (def.family === HUMAN_ATTESTATION_FAMILY) hasHumanAttestation = true;
  }

  if (k >= 1 && !hasNonDecl) {
    reasons.push(
      `tier${k}: only decl.self_attested — tiers above 0 require a non-declaration primitive`,
    );
  }
  if (k >= 2 && !hasHumanAttestation) {
    reasons.push(
      `tier${k}: no human-attestation (Family-G) primitive — the tier≥2 human floor`,
    );
  }

  return { tier: k, eligible: reasons.length === 0, reasons, stubVerifierPrimitives };
}

/**
 * Compute the tier-eligibility report for a CSD's evidence map.
 *
 * Only needs `url` + `evidence`, so it works on partial CSDs and CSD drafts.
 * It reads options only as own properties, so an inherited one never counts.
 * It reads evidence only as own properties, so an inherited value never counts.
 */
export function computeCsdEligibility(
  csd: Pick<CSD, "url" | "evidence">,
  options: EligibilityOptions = {},
): CsdEligibilityReport {
  const index = (Object.hasOwn(options, "index") ? options.index : undefined) ?? defaultIndex();
  const requireVerifier =
    (Object.hasOwn(options, "requireImplementedVerifier") ? options.requireImplementedVerifier : undefined) ?? false;
  const evidence = (ownValue(csd, "evidence") ?? {}) as NonNullable<CSD["evidence"]>;

  const declaredTiers: number[] = [];
  for (const key of Object.keys(evidence)) {
    const m = TIER_KEY.exec(key);
    if (m) declaredTiers.push(Number(m[1]));
  }
  const declaredTier = declaredTiers.length ? Math.max(...declaredTiers) : 0;

  // Evaluate tiers 0..3 in order, accumulating a cumulative id set for
  // same-or-lower dependency closure.
  const cumulativeIds = new Set<string>();
  const perTier: TierEligibility[] = [];
  for (let k = 0; k <= 3; k++) {
    const tier = ownValue(evidence, `tier${k}`) as CsdEvidenceTier | undefined;
    if (!tier) continue;
    perTier.push(evaluateTier(k, tier, index, cumulativeIds, requireVerifier));
    const primitives = (ownValue(tier, "primitives") ?? []) as NonNullable<CsdEvidenceTier["primitives"]>;
    for (const ref of ownElements(primitives)) cumulativeIds.add(ownValue(ref, "id") as string);
  }

  // eligibleTier: highest N such that tiers 0..N all exist and are eligible.
  // Tier 0 is the always-listable floor: eligibleTier is never below 0, but an
  // unknown/reserved ref AT tier 0 blocks any ascent (still listable, capped at 0).
  const tier0 = perTier.find((p) => p.tier === 0);
  const tier0Blocks = tier0 !== undefined && !tier0.eligible;
  let eligibleTier = 0;
  if (!tier0Blocks) {
    for (let k = 1; k <= 3; k++) {
      const t = perTier.find((p) => p.tier === k);
      if (t && t.eligible && eligibleTier === k - 1) eligibleTier = k;
      else break;
    }
  }

  const capped = eligibleTier < declaredTier;
  const cappingTier = perTier.find((p) => p.tier === eligibleTier + 1);
  const cappedReason = capped
    ? tier0Blocks && tier0
      ? tier0.reasons[0]
      : (cappingTier?.reasons[0] ?? `tier ${eligibleTier + 1} not eligible`)
    : undefined;

  return {
    url: csd.url,
    verdict: capped ? "CAPPED" : "ELIGIBLE",
    eligibleTier,
    declaredTier,
    perTier,
    cappedReason,
  };
}
