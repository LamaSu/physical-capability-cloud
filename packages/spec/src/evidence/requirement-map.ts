/**
 * A pure, offline map from each submitted plan step to the evidence its pinned
 * capability definition commits to, and a check of authenticated evidence
 * packages against that map.
 *
 * Nothing calls this yet. It authorizes nothing: it never funds, accepts or
 * settles, and it adds no signature, key or message format. The definition is
 * always the caller's document, verified against its pin by
 * `resolvePinnedDefinition`; this module keeps no definitions of its own.
 *
 *   - `requirementsForTier` reads one tier of a definition: one requirement per
 *     primitive, in definition order. It is synchronous.
 *   - `requirementMapEntry` resolves the step's pin, checks the step against the
 *     resolved tier and program, and returns the step's entry. Every stage of
 *     the program is carried into the entry or the mapping is refused.
 *   - `checkPackageAgainstMap` returns one verdict per entry, in order, then
 *     one verdict per package no entry received. It is never empty.
 *
 * Every entry names who produces the step's evidence (`producer`: the step's
 * kernel and operator) and, for each independence stage, who confirms it
 * (`verifier`: a kernel and operator distinct from the producer's on both
 * counts). The step supplies both; this module holds no list of operators,
 * kernels or services.
 *
 * Every entry also records the evidence format it commits to,
 * `evidenceFormat: EVIDENCE_FORMAT_V1`, and a package must declare exactly that
 * format. No other format is accepted, coerced or downgraded.
 *
 * Fail closed: anything this module cannot fully check (a tier requirement
 * that is not an event type, a program predicate it does not know) refuses
 * the mapping instead of being dropped, so no verdict reads `met` for a
 * requirement nobody checked.
 *
 * Every input is read once, as plain data (`plainDataCopy`): no caller getter,
 * proxy trap, toJSON or iterator runs, and nothing is coerced. Results are
 * deeply frozen. The same input always gives the same result.
 */

import type { EvidenceRequirement } from "../csd/composition-commitment.js";
import { CsdSchema } from "../csd/schema.js";
import { EVIDENCE_EVENT_TYPES, type EvidenceEvent } from "../types/evidence.js";
import type { AssuranceTier } from "../types/common.js";
import { isProxy, plainDataCopy } from "../util/plain-data.js";
import { tierNumber } from "./committed-program.js";
import { isFabricated } from "./is-fabricated.js";
import { isMeasurementProfileDigest, type MeasurementProfileDigest } from "./measurement-profile.js";
import { resolvePinnedDefinition, type PinnedDefinitionFailureCode } from "./pinned-definition.js";

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * Evidence format 1: the only format a map entry commits to and the only one
 * `checkPackageAgainstMap` accepts from a package. It has the same value as
 * `VNEXT.EVIDENCE_PACKAGE_FORMAT_V1` in packages/contracts/ts/vnext/compiler.ts
 * (the escrow's evidence-commitment layout label). It is not a package body's
 * own `packageFormat`.
 */
export const EVIDENCE_FORMAT_V1 = 1 as const;

/**
 * Requirements use the composition commitment's EvidenceRequirement shape:
 * requirementId is `${tierKey}.${index}`, evidenceTypeId the primitive id.
 */
export type RequirementsForTierResult =
  | { ok: true; kind: "required"; requirements: readonly EvidenceRequirement[] }
  | { ok: true; kind: "none-required"; requirements: readonly [] }
  | { ok: false; code: "no-mapping" | "unsupported-tier" | "invalid-definition" };

/** A plan step as submitted. Extra members are allowed and ignored. */
export interface RequirementMapStep {
  nodeId: string;
  tierKey: string;
  /** The program hash the step committed to; null at tier 0. */
  committedProgramHash: `0x${string}` | null;
  /** The kernel the step was accepted on. */
  kernelId: string;
  /** The operator of the producing kernel. Non-empty. */
  operatorId: string;
  /**
   * Who independently confirms the step's `event-present-independent` stages:
   * a kernel and operator, both non-empty, with no other members. Required
   * when the program has such a stage, and then both must differ from the
   * producer's.
   */
  independentVerifier?: RequirementParty;
  /** UnitConfig.reclaimAt, UTC Unix seconds: a positive uint64 as a bigint, safe integer or canonical decimal string. */
  reclaimAt: bigint | number | string;
  measurementProfileDigest?: MeasurementProfileDigest;
  inputs?: {
    labelHash?: string;
    measurementProfileDigest?: MeasurementProfileDigest;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** A kernel and the operator who runs it. */
export interface RequirementParty {
  kernelId: string;
  operatorId: string;
}

/** An `event-present-independent` stage of the committed program. */
export interface RequirementIndependence {
  stageId: string;
  eventType: string;
  allowedProvenance: readonly string[];
  /**
   * The step's `independentVerifier`, or null when the step names none. Only
   * an event of `eventType` from this kernel, carrying an allowed provenance
   * label, satisfies the stage.
   */
  verifier: RequirementParty | null;
}

export interface RequirementMapEntry {
  nodeId: string;
  csdUrl: string;
  csdVersion: string;
  contractDigest: `sha256:${string}`;
  tierKey: string;
  tier: AssuranceTier;
  kernelId: string;
  /** Who produces the evidence: `kernelId` is the entry's kernelId. */
  producer: RequirementParty;
  /** The evidence format the entry commits to: always EVIDENCE_FORMAT_V1. */
  evidenceFormat: typeof EVIDENCE_FORMAT_V1;
  requirementKind: "required" | "none-required";
  requirements: readonly EvidenceRequirement[];
  /**
   * The resolved ladder's AND of OR-groups for the tier, then one one-type
   * group per program `event-present` stage whose type is not already a
   * one-type group, in program order.
   */
  requiredEventTypes: readonly (readonly string[])[];
  independence: readonly RequirementIndependence[];
  /** The program's `event-absent` event types, in program order; [] at tier 0. */
  absentEventTypes: readonly string[];
  measurementProfileDigest: MeasurementProfileDigest | null;
  /** reclaimAt as a canonical decimal string. */
  deadline: string;
  programHash: `0x${string}` | null;
  labelHash: string | null;
}

export type RequirementMapFailureCode =
  | PinnedDefinitionFailureCode
  | "invalid-step"
  | "tier-mismatch"
  | "no-mapping"
  | "invalid-definition"
  | "independence-not-separate";

export type RequirementMapEntryResult =
  | { ok: true; entry: RequirementMapEntry }
  | { ok: false; code: RequirementMapFailureCode };

/**
 * An authenticated evidence package for one plan node. Every event must own a
 * `source` object with a non-empty string `kernelId`: the device is read from
 * the events, not only from this wrapper. Every event must also own a string
 * `timestamp` of the form `YYYY-MM-DDTHH:MM:SS[.sss]Z` naming a real UTC
 * calendar instant. An absent `labelHash` or `measurementProfileDigest` reads
 * as null. `operatorId` names the operator that produced the package.
 * `evidenceFormat` must be exactly the number EVIDENCE_FORMAT_V1; a package
 * that does not own it reads `unsupported-format`.
 */
export interface EvidencePackageForMap {
  nodeId: string;
  kernelId: string;
  operatorId: string;
  evidenceFormat: typeof EVIDENCE_FORMAT_V1;
  labelHash?: string | null;
  measurementProfileDigest?: MeasurementProfileDigest | null;
  events?: readonly EvidenceEvent[];
}

export type PackageVerdictCode =
  | "invalid-input"
  | "no-steps"
  | "missing-step"
  | "unmapped-package"
  | "unsupported-format"
  | "substituted-device"
  | "substituted-producer"
  | "label-mismatch"
  | "measurement-mismatch"
  | "simulated"
  | "late-evidence"
  | "no-evidence"
  | "not-independent"
  | "forbidden-evidence"
  | "missing-evidence"
  | "met";

export type PackageVerdict =
  | { nodeId: string | null; verdict: Exclude<PackageVerdictCode, "no-steps" | "forbidden-evidence" | "missing-evidence"> }
  | { nodeId: null; verdict: "no-steps" }
  | { nodeId: string; verdict: "forbidden-evidence"; present: readonly string[] }
  | { nodeId: string; verdict: "missing-evidence"; missing: readonly string[] };

// ── Helpers ──────────────────────────────────────────────────────────────────

type Data = Record<string, unknown>;

const EVENT_TYPES = new Set<string>(EVIDENCE_EVENT_TYPES);
const PROGRAM_HASH = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^[1-9][0-9]*$/;
const UINT64_LIMIT = 1n << 64n;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isData(value: unknown): value is Data {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function own(value: Data, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Data)[key]);
  }
  return value;
}

/** A frozen plain-data copy of a result built here; it never fails on data this module builds. */
function frozenCopy<T>(value: T): T {
  const copied = plainDataCopy(value);
  if (!copied.ok) throw new TypeError(copied.reason);
  return deepFreeze(copied.value as T);
}

/** The canonical tier number of `tierKey`, or null for a malformed key. Never coerces. */
function canonicalTier(tierKey: unknown): number | null {
  if (typeof tierKey !== "string") return null;
  const k = tierNumber(tierKey);
  return k !== null && Number.isSafeInteger(k) && tierKey === `tier${k}` ? k : null;
}

/**
 * The caller's pin as owned plain data, or null. Unlike `plainDataCopy` alone it
 * also refuses an own key the copy would drop silently (an undefined value, a
 * symbol, a non-enumerable key), so no extra key is erased before the resolver
 * sees the pin. A proxy is refused before any reflection can run its traps.
 */
function pinCopy(pin: unknown): unknown {
  if (pin === null || typeof pin !== "object") return pin;
  if (isProxy === null || isProxy(pin)) return null;
  const copied = plainDataCopy(pin);
  if (!copied.ok || !isData(copied.value)) return null;
  return Reflect.ownKeys(pin).length === Object.keys(copied.value).length ? copied.value : null;
}

/** reclaimAt as a canonical decimal string: a positive uint64, never coerced from another form. */
function deadlineOf(reclaimAt: unknown): string | null {
  let value: bigint;
  if (typeof reclaimAt === "bigint") value = reclaimAt;
  else if (typeof reclaimAt === "number" && Number.isSafeInteger(reclaimAt)) value = BigInt(reclaimAt);
  else if (typeof reclaimAt === "string" && DECIMAL.test(reclaimAt)) value = BigInt(reclaimAt);
  else return null;
  return value > 0n && value < UINT64_LIMIT ? value.toString() : null;
}

/** A plain-data party: exactly a non-empty string kernelId and operatorId. Null otherwise. */
function partyOf(value: unknown): RequirementParty | null {
  if (!isData(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "kernelId") || !Object.hasOwn(value, "operatorId")) return null;
  const kernelId = value.kernelId;
  const operatorId = value.operatorId;
  return isNonEmptyString(kernelId) && isNonEmptyString(operatorId) ? { kernelId, operatorId } : null;
}

/** True unless `verifier` is a party whose kernel and operator both differ from the producer's. */
function sharesProducer(producer: RequirementParty, verifier: RequirementParty | null): boolean {
  return verifier === null || verifier.kernelId === producer.kernelId || verifier.operatorId === producer.operatorId;
}

interface ParsedStep {
  nodeId: string;
  tierKey: string;
  /** Validated against PROGRAM_HASH, then lowercased. */
  committedProgramHash: string | null;
  kernelId: string;
  operatorId: string;
  independentVerifier: RequirementParty | null;
  deadline: string;
  measurementProfileDigest: MeasurementProfileDigest | null;
  labelHash: string | null;
}

/**
 * Read the step once. Its top level is read by own data descriptors (reclaimAt
 * may be a bigint, which JSON data cannot carry); every nested value goes
 * through `plainDataCopy`. Null for any malformed or conflicting step.
 */
function parseStep(step: unknown): ParsedStep | null {
  if (step === null || typeof step !== "object" || Array.isArray(step)) return null;
  if (isProxy === null || isProxy(step)) return null;
  const prototype = Object.getPrototypeOf(step);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const fields: Data = Object.create(null);
  let reclaimAt: unknown;
  for (const key of Reflect.ownKeys(step)) {
    if (typeof key !== "string") return null;
    const descriptor = Object.getOwnPropertyDescriptor(step, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) return null;
    if (key === "reclaimAt") reclaimAt = descriptor.value;
    else if (key === "__proto__") return null;
    else fields[key] = descriptor.value;
  }
  const copied = plainDataCopy(fields);
  if (!copied.ok || !isData(copied.value)) return null;
  const data = copied.value;

  const nodeId = own(data, "nodeId");
  const tierKey = own(data, "tierKey");
  const committedProgramHash = own(data, "committedProgramHash");
  const kernelId = own(data, "kernelId");
  const operatorId = own(data, "operatorId");
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(kernelId) || !isNonEmptyString(operatorId) ||
      canonicalTier(tierKey) === null) return null;
  let independentVerifier: RequirementParty | null = null;
  if (Object.hasOwn(data, "independentVerifier")) {
    independentVerifier = partyOf(data.independentVerifier);
    if (independentVerifier === null) return null;
  }
  if (committedProgramHash !== null &&
      !(typeof committedProgramHash === "string" && PROGRAM_HASH.test(committedProgramHash))) return null;
  const deadline = deadlineOf(reclaimAt);
  if (deadline === null) return null;

  let inputs: Data | null = null;
  if (Object.hasOwn(data, "inputs")) {
    const raw = data.inputs;
    if (!isData(raw)) return null;
    inputs = raw;
  }
  const digests: MeasurementProfileDigest[] = [];
  for (const holder of [data, inputs]) {
    if (holder === null || !Object.hasOwn(holder, "measurementProfileDigest")) continue;
    const digest = holder.measurementProfileDigest;
    if (!isMeasurementProfileDigest(digest)) return null;
    digests.push(digest);
  }
  if (digests.length === 2 && digests[0] !== digests[1]) return null;

  let labelHash: string | null = null;
  if (inputs !== null && Object.hasOwn(inputs, "labelHash")) {
    if (!isNonEmptyString(inputs.labelHash)) return null;
    labelHash = inputs.labelHash;
  }

  return {
    nodeId,
    tierKey: tierKey as string,
    committedProgramHash: committedProgramHash === null ? null : (committedProgramHash as string).toLowerCase(),
    kernelId,
    operatorId,
    independentVerifier,
    deadline,
    measurementProfileDigest: digests[0] ?? null,
    labelHash,
  };
}

// ── requirementsForTier ──────────────────────────────────────────────────────

/**
 * The evidence one tier of a definition commits to: one requirement per
 * primitive, in order. A tier maps to nothing only when it says so explicitly
 * (primitives: [] and required: []); a tier without a primitives field, or
 * with requirements but no primitives, has no mapping.
 */
export function requirementsForTier(definition: unknown, tierKey: unknown): RequirementsForTierResult {
  let document: unknown;
  try {
    const copied = plainDataCopy(definition);
    if (!copied.ok || !isData(copied.value) || !CsdSchema.safeParse(copied.value).success) {
      return deepFreeze({ ok: false, code: "invalid-definition" });
    }
    document = copied.value;
  } catch {
    return deepFreeze({ ok: false, code: "invalid-definition" });
  }

  const k = canonicalTier(tierKey);
  if (k === null) return deepFreeze({ ok: false, code: "unsupported-tier" });
  const key = tierKey as string;

  const evidence = own(document as Data, "evidence");
  if (!isData(evidence)) return deepFreeze({ ok: false, code: "no-mapping" });
  const tier = own(evidence, key);
  if (!isData(tier) || !Object.hasOwn(tier, "primitives")) return deepFreeze({ ok: false, code: "no-mapping" });
  const primitives = tier.primitives;
  const required = own(tier, "required");
  if (!Array.isArray(primitives) || !Array.isArray(required)) return deepFreeze({ ok: false, code: "no-mapping" });

  if (primitives.length === 0) {
    return required.length === 0
      ? deepFreeze({ ok: true, kind: "none-required", requirements: [] as [] })
      : deepFreeze({ ok: false, code: "no-mapping" });
  }
  const requirements: EvidenceRequirement[] = [];
  for (let i = 0; i < primitives.length; i++) {
    const primitive: unknown = primitives[i];
    const id = isData(primitive) ? own(primitive, "id") : undefined;
    if (!isNonEmptyString(id)) return deepFreeze({ ok: false, code: "invalid-definition" });
    requirements.push({ requirementId: `${key}.${i}`, evidenceTypeId: id, tier: k });
  }
  return deepFreeze({ ok: true, kind: "required", requirements });
}

// ── requirementMapEntry ──────────────────────────────────────────────────────

/**
 * The map entry for one submitted plan step under its pin. The pin and the
 * definition are verified by `resolvePinnedDefinition`, whose failures pass
 * through unchanged. Then the step must name the pinned tier and commit to the
 * resolved program (null at tier 0). The step's program hash is validated as
 * 0x plus 64 hex digits and lowercased before the comparison; the entry keeps
 * the resolver's lowercase hash. The entry's `evidenceFormat` is always
 * EVIDENCE_FORMAT_V1; a step member named `evidenceFormat` is ignored like any
 * other extra member.
 *
 * `checkPackageAgainstMap` reads event types, the kernel, the label, the
 * measurement profile digest, event timestamps against the deadline and
 * provenance only, so a tier is refused as `unsupported-tier` when it requires
 * anything else, since a package could then be reported met without that
 * requirement ever being checked:
 *   - any of its primitives binds something other than an evidence event type
 *     (a payload or bundle field such as `commitment.labelHash`);
 *   - its compiled ladder has non-empty `nonEventRequirements` (fields such as
 *     `jobId` or `pageCount`, which the presence of an event cannot prove);
 *   - its program has a stage whose predicate is not one of the four below, or
 *     an event stage with no evidence-vocabulary event type.
 *
 * Every program stage is carried into the entry:
 *   - `event-present`: its event type becomes a one-type required group,
 *     unless the entry already has exactly that one-type group;
 *   - `event-present-independent`: an `independence` item whose verifier is
 *     the step's `independentVerifier`;
 *   - `event-absent`: its event type joins `absentEventTypes`, in order;
 *   - `not-simulated`: the check's `simulated` verdict covers it.
 *
 * The entry's `producer` is the step's kernel and operator. When the program
 * has an `event-present-independent` stage, the mapping is refused as
 * `independence-not-separate` unless the step names an `independentVerifier`
 * whose kernelId and operatorId both differ from the producer's: a producer
 * cannot confirm its own evidence. This runs after the stage walk, so an
 * unsupported stage still reads `unsupported-tier`.
 */
export async function requirementMapEntry(
  step: unknown,
  pin: unknown,
  definition: unknown,
  nowSeconds: unknown,
): Promise<RequirementMapEntryResult> {
  const fail = (code: RequirementMapFailureCode): RequirementMapEntryResult => deepFreeze({ ok: false, code });
  try {
    // Every caller value is read here, once, before the first await.
    const parsedStep = parseStep(step);
    const ownedPin = pinCopy(pin);
    if (ownedPin === null && pin !== null) return fail("invalid-pin");
    let ownedDefinition: unknown = definition;
    if (definition !== null && typeof definition === "object") {
      const copied = plainDataCopy(definition);
      ownedDefinition = copied.ok ? copied.value : undefined;
    }

    const resolved = await resolvePinnedDefinition(ownedPin, ownedDefinition, nowSeconds);
    if (!resolved.ok) return fail(resolved.code);

    if (parsedStep === null) return fail("invalid-step");
    const tierKey = `tier${resolved.tier}`;
    if (parsedStep.tierKey !== tierKey) return fail("tier-mismatch");
    if (parsedStep.committedProgramHash !== resolved.programHash) return fail("program-mismatch");

    const ladderTier = resolved.ladder.tiers[resolved.tier];
    if (ladderTier === undefined || ladderTier.tier !== resolved.tier) return fail("unsupported-tier");
    if (ladderTier.primitives.some((p) => p.bind !== null && !EVENT_TYPES.has(p.bind))) return fail("unsupported-tier");
    if (ladderTier.nonEventRequirements.length !== 0) return fail("unsupported-tier");

    const mapped = requirementsForTier(ownedDefinition, tierKey);
    if (!mapped.ok) return fail(mapped.code);

    const requiredEventTypes: string[][] = ladderTier.requiredEventTypes.map((group) => [...group]);
    const independence: RequirementIndependence[] = [];
    const absentEventTypes: string[] = [];
    for (const stage of resolved.program?.stages ?? []) {
      const predicate: string = stage.predicate;
      if (predicate === "not-simulated") continue;
      if (predicate !== "event-present" && predicate !== "event-present-independent" && predicate !== "event-absent") {
        return fail("unsupported-tier");
      }
      const eventType = stage.eventType;
      if (typeof eventType !== "string" || !EVENT_TYPES.has(eventType)) return fail("unsupported-tier");
      if (predicate === "event-present") {
        if (!requiredEventTypes.some((group) => group.length === 1 && group[0] === eventType)) {
          requiredEventTypes.push([eventType]);
        }
      } else if (predicate === "event-absent") {
        absentEventTypes.push(eventType);
      } else {
        independence.push({
          stageId: stage.id,
          eventType,
          allowedProvenance: [...(stage.allowedProvenance ?? [])],
          verifier: parsedStep.independentVerifier === null ? null : { ...parsedStep.independentVerifier },
        });
      }
    }

    const producer: RequirementParty = { kernelId: parsedStep.kernelId, operatorId: parsedStep.operatorId };
    if (independence.length > 0 && sharesProducer(producer, parsedStep.independentVerifier)) {
      return fail("independence-not-separate");
    }

    const entry: RequirementMapEntry = {
      nodeId: parsedStep.nodeId,
      csdUrl: resolved.csdUrl,
      csdVersion: resolved.csdVersion,
      contractDigest: resolved.contractDigest,
      tierKey,
      tier: resolved.tier,
      kernelId: parsedStep.kernelId,
      producer,
      evidenceFormat: EVIDENCE_FORMAT_V1,
      requirementKind: mapped.kind,
      requirements: mapped.requirements.map((r) => ({ ...r })),
      requiredEventTypes,
      independence,
      absentEventTypes,
      measurementProfileDigest: parsedStep.measurementProfileDigest,
      deadline: parsedStep.deadline,
      programHash: resolved.programHash,
      labelHash: parsedStep.labelHash,
    };
    return deepFreeze({ ok: true, entry: frozenCopy(entry) });
  } catch {
    // The resolver never throws; any other failure here is a malformed input.
    return fail("invalid-input");
  }
}

// ── checkPackageAgainstMap ───────────────────────────────────────────────────

interface ParsedEntry {
  nodeId: string;
  kernelId: string;
  producer: RequirementParty;
  requirementKind: "required" | "none-required";
  requiredEventTypes: string[][];
  independence: { eventType: string; allowedProvenance: string[]; verifier: RequirementParty | null }[];
  absentEventTypes: string[];
  labelHash: string | null;
  measurementProfileDigest: MeasurementProfileDigest | null;
  /** reclaimAt as a canonical decimal string of UTC seconds. */
  deadline: string;
}

interface ParsedPackage {
  nodeId: string;
  kernelId: string;
  operatorId: string;
  /** True only when the package owns `evidenceFormat` that is exactly EVIDENCE_FORMAT_V1. */
  formatV1: boolean;
  labelHash: string | null;
  measurementProfileDigest: MeasurementProfileDigest | null;
  events: Data[];
  /** Each event's instant in UTC milliseconds, in event order. */
  instants: bigint[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function parseEntry(raw: unknown): ParsedEntry | null {
  if (!isData(raw)) return null;
  const nodeId = own(raw, "nodeId");
  const kernelId = own(raw, "kernelId");
  const producer = partyOf(own(raw, "producer"));
  if (producer === null || producer.kernelId !== kernelId) return null;
  if (own(raw, "evidenceFormat") !== EVIDENCE_FORMAT_V1) return null;
  const requirementKind = own(raw, "requirementKind");
  const requiredEventTypes = own(raw, "requiredEventTypes");
  const independence = own(raw, "independence");
  const absentEventTypes = own(raw, "absentEventTypes");
  const labelHash = own(raw, "labelHash");
  const deadline = own(raw, "deadline");
  if (!Object.hasOwn(raw, "measurementProfileDigest")) return null;
  const measurementProfileDigest = raw.measurementProfileDigest;
  if (measurementProfileDigest !== null && !isMeasurementProfileDigest(measurementProfileDigest)) return null;
  if (typeof deadline !== "string" || !DECIMAL.test(deadline) || BigInt(deadline) >= UINT64_LIMIT) return null;
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(kernelId) ||
      (requirementKind !== "required" && requirementKind !== "none-required") ||
      !Array.isArray(requiredEventTypes) ||
      !requiredEventTypes.every((group) => isStringArray(group) && group.length > 0) ||
      !Array.isArray(independence) ||
      !isStringArray(absentEventTypes) ||
      (labelHash !== null && !isNonEmptyString(labelHash))) return null;
  const stages: ParsedEntry["independence"] = [];
  for (const stage of independence) {
    if (!isData(stage)) return null;
    const eventType = own(stage, "eventType");
    const allowedProvenance = own(stage, "allowedProvenance");
    if (!isNonEmptyString(eventType) || !isStringArray(allowedProvenance) || allowedProvenance.length === 0) return null;
    if (!Object.hasOwn(stage, "verifier")) return null;
    const rawVerifier = stage.verifier;
    const verifier = rawVerifier === null ? null : partyOf(rawVerifier);
    if (rawVerifier !== null && verifier === null) return null;
    stages.push({ eventType, allowedProvenance, verifier });
  }
  return {
    nodeId,
    kernelId,
    producer,
    requirementKind,
    requiredEventTypes: requiredEventTypes as string[][],
    independence: stages,
    absentEventTypes,
    labelHash,
    measurementProfileDigest,
    deadline,
  };
}

/**
 * The UTC milliseconds a timestamp names, or null. Only the form
 * `YYYY-MM-DDTHH:MM:SS[.sss]Z` is read, and only when it names a real calendar
 * instant: the date and time fields must survive a round trip through Date, so
 * `2026-02-30` or `24:00:00` is refused rather than rolled over. Never coerces.
 */
function instantOf(timestamp: unknown): bigint | null {
  if (typeof timestamp !== "string" || !TIMESTAMP.test(timestamp)) return null;
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) === timestamp.slice(0, 19) ? BigInt(ms) : null;
}

/**
 * A readable event owns a non-empty string type, a source object with a
 * non-empty string kernelId and a timestamp `instantOf` reads.
 */
function isReadableEvent(event: unknown): event is Data {
  if (!isData(event) || !isNonEmptyString(own(event, "type"))) return false;
  if (instantOf(own(event, "timestamp")) === null) return false;
  const source = own(event, "source");
  return isData(source) && isNonEmptyString(own(source, "kernelId"));
}

function parsePackage(raw: unknown): ParsedPackage | null {
  if (!isData(raw)) return null;
  const nodeId = own(raw, "nodeId");
  const kernelId = own(raw, "kernelId");
  const operatorId = own(raw, "operatorId");
  const formatV1 = own(raw, "evidenceFormat") === EVIDENCE_FORMAT_V1;
  const labelHash = Object.hasOwn(raw, "labelHash") ? raw.labelHash : null;
  const measurementProfileDigest = Object.hasOwn(raw, "measurementProfileDigest") ? raw.measurementProfileDigest : null;
  const events = Object.hasOwn(raw, "events") ? raw.events : [];
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(kernelId) || !isNonEmptyString(operatorId) ||
      (labelHash !== null && !isNonEmptyString(labelHash)) ||
      (measurementProfileDigest !== null && !isMeasurementProfileDigest(measurementProfileDigest)) ||
      !Array.isArray(events) ||
      !events.every(isReadableEvent)) return null;
  const readable = events as Data[];
  return {
    nodeId,
    kernelId,
    operatorId,
    formatV1,
    labelHash,
    measurementProfileDigest,
    events: readable,
    instants: readable.map((event) => instantOf(own(event, "timestamp")) as bigint),
  };
}

function provenanceOf(event: Data): unknown {
  const payload = own(event, "payload");
  return isData(payload) ? own(payload, "provenance") : undefined;
}

/** True when the event's source.kernelId and its own payload.kernelId (when present) are both exactly `kernelId`. */
function isOnKernel(event: Data, kernelId: string): boolean {
  if (own(own(event, "source") as Data, "kernelId") !== kernelId) return false;
  const payload = own(event, "payload");
  return !(isData(payload) && Object.hasOwn(payload, "kernelId") && payload.kernelId !== kernelId);
}

/**
 * True when the wrapper names a kernel other than the producer's, or an event
 * is on neither the producer kernel nor, with that item's own event type, the
 * verifier kernel of an independence item.
 */
function namesOtherKernel(pkg: ParsedPackage, entry: ParsedEntry): boolean {
  if (pkg.kernelId !== entry.producer.kernelId) return true;
  return pkg.events.some((event) => !isOnKernel(event, entry.producer.kernelId) &&
    !entry.independence.some((stage) => stage.verifier !== null && event.type === stage.eventType &&
      isOnKernel(event, stage.verifier.kernelId)));
}

function verdictFor(entry: ParsedEntry, pkg: ParsedPackage | undefined, unmapped: boolean): PackageVerdict {
  const nodeId = entry.nodeId;
  if (pkg === undefined) return { nodeId, verdict: "missing-step" };
  if (unmapped) return { nodeId, verdict: "unmapped-package" };
  if (!pkg.formatV1) return { nodeId, verdict: "unsupported-format" };
  if (namesOtherKernel(pkg, entry)) return { nodeId, verdict: "substituted-device" };
  if (pkg.operatorId !== entry.producer.operatorId) return { nodeId, verdict: "substituted-producer" };
  if (entry.labelHash !== null && pkg.labelHash !== entry.labelHash) return { nodeId, verdict: "label-mismatch" };
  if (entry.measurementProfileDigest !== null && pkg.measurementProfileDigest !== entry.measurementProfileDigest) {
    return { nodeId, verdict: "measurement-mismatch" };
  }
  if (pkg.events.some((event) => isFabricated(event as unknown as EvidenceEvent))) return { nodeId, verdict: "simulated" };
  const deadlineMs = BigInt(entry.deadline) * 1000n;
  if (pkg.instants.some((instant) => instant >= deadlineMs)) return { nodeId, verdict: "late-evidence" };
  if (entry.requirementKind === "required" && pkg.events.length === 0) return { nodeId, verdict: "no-evidence" };
  if (entry.independence.some((stage) => sharesProducer(entry.producer, stage.verifier))) {
    return { nodeId, verdict: "not-independent" };
  }
  const present = new Set(pkg.events.map((event) => event.type as string));
  const forbidden = entry.absentEventTypes.find((type) => present.has(type));
  if (forbidden !== undefined) return { nodeId, verdict: "forbidden-evidence", present: [forbidden] };
  for (const group of entry.requiredEventTypes) {
    if (!group.some((type) => present.has(type))) return { nodeId, verdict: "missing-evidence", missing: [...group] };
  }
  for (const stage of entry.independence) {
    // Every verifier is a separate party here: not-independent was ruled out above.
    const verifierKernel = (stage.verifier as RequirementParty).kernelId;
    const independent = pkg.events.some((event) => event.type === stage.eventType &&
      isOnKernel(event, verifierKernel) &&
      stage.allowedProvenance.some((label) => label === provenanceOf(event)));
    if (!independent) return { nodeId, verdict: "missing-evidence", missing: [stage.eventType] };
  }
  return { nodeId, verdict: "met" };
}

/**
 * Verdicts for authenticated packages against map entries (the caller
 * authenticates them; this reads their data only): one verdict per entry, in
 * entry order, then one `unmapped-package` verdict per package no entry
 * received, in package order. Precedence per entry: missing-step,
 * unmapped-package, unsupported-format, substituted-device,
 * substituted-producer, label-mismatch, measurement-mismatch, simulated,
 * late-evidence, no-evidence, not-independent, forbidden-evidence,
 * missing-evidence, met. Simulated proof therefore reads `simulated` even when
 * it is also late.
 *
 * The result is never empty and never all `met` while some input went
 * unjudged:
 *   - an empty entry list gives `{nodeId: null, verdict: 'no-steps'}` first;
 *   - a package no entry received (its node is not named by exactly one
 *     readable entry, or a second package for one node) adds its own
 *     `unmapped-package` verdict and makes every packaged entry
 *     `unmapped-package` too;
 *   - `unsupported-format` when the package does not own an `evidenceFormat`
 *     that is exactly the number EVIDENCE_FORMAT_V1 (1). Nothing is coerced:
 *     2, 0, "1", null, 1.5 or an absent member all read `unsupported-format`,
 *     never `invalid-input`, and before any device or producer check;
 *   - the device is read from the events: `substituted-device` when the
 *     package kernelId differs from the producer's kernel, or an event's
 *     `source.kernelId` or own `payload.kernelId` names another kernel. The
 *     one exception is an event of an independence item's own event type
 *     whose source and payload kernel are both that item's verifier kernel;
 *   - `substituted-producer` when the package's `operatorId` is not the
 *     entry's `producer.operatorId`;
 *   - `not-independent` when an independence item has a null verifier, or one
 *     sharing the producer's kernelId or operatorId;
 *   - an independence item is satisfied only by an event of its type, on its
 *     verifier's kernel, carrying one of its allowed provenance labels; a
 *     labelled event on the producer kernel is `missing-evidence`;
 *   - `measurement-mismatch` when the entry names a measurement profile
 *     digest and the package's (null when absent) is not exactly it; an
 *     entry with a null digest ignores the package's, as with labelHash;
 *   - `late-evidence` when any event's timestamp is at or after the entry's
 *     deadline (UTC seconds), compared in whole milliseconds as bigints;
 *   - `forbidden-evidence` names the first of the entry's `absentEventTypes`
 *     the package holds.
 *
 * Entries or packages that are not plain data (a getter, a proxy, a malformed
 * field, an event without a `source.kernelId` or a readable `timestamp`, a
 * package without a non-empty string `operatorId`, an entry without a
 * canonical `deadline`, an own `measurementProfileDigest`, a `producer` on
 * its kernel, an own `evidenceFormat` that is exactly the number 1 or, on
 * each independence item, a verifier that is null or a well-formed party)
 * are refused as `invalid-input`
 * without being read: an unreadable entry gets its own `invalid-input`, and an
 * unreadable package list or package makes every entry `invalid-input` (with
 * no entries, `no-steps` is followed by one `invalid-input` with a null
 * nodeId). When the entry list itself cannot be read, the one verdict is
 * `invalid-input` with a null nodeId. Never throws.
 */
export function checkPackageAgainstMap(entries: unknown, packages: unknown): readonly PackageVerdict[] {
  try {
    const entriesCopy = plainDataCopy(entries);
    if (!entriesCopy.ok || !Array.isArray(entriesCopy.value)) {
      return deepFreeze([{ nodeId: null, verdict: "invalid-input" }]);
    }
    const parsedEntries = (entriesCopy.value as unknown[]).map(parseEntry);
    const head: PackageVerdict[] = parsedEntries.length === 0 ? [{ nodeId: null, verdict: "no-steps" }] : [];
    const nodeCounts = new Map<string, number>();
    for (const entry of parsedEntries) {
      if (entry !== null) nodeCounts.set(entry.nodeId, (nodeCounts.get(entry.nodeId) ?? 0) + 1);
    }
    const invalid = (entry: ParsedEntry | null): PackageVerdict => ({ nodeId: entry?.nodeId ?? null, verdict: "invalid-input" });

    const packagesCopy = plainDataCopy(packages);
    const parsedPackages = packagesCopy.ok && Array.isArray(packagesCopy.value)
      ? (packagesCopy.value as unknown[]).map(parsePackage)
      : null;
    if (parsedPackages === null || parsedPackages.some((p) => p === null)) {
      return deepFreeze(parsedEntries.length === 0
        ? [...head, { nodeId: null, verdict: "invalid-input" }]
        : parsedEntries.map(invalid));
    }

    const byNode = new Map<string, ParsedPackage>();
    const unreceived: PackageVerdict[] = [];
    for (const pkg of parsedPackages as ParsedPackage[]) {
      if (nodeCounts.get(pkg.nodeId) !== 1 || byNode.has(pkg.nodeId)) {
        unreceived.push({ nodeId: pkg.nodeId, verdict: "unmapped-package" });
      } else {
        byNode.set(pkg.nodeId, pkg);
      }
    }
    const unmapped = unreceived.length > 0;

    const judged = parsedEntries.map((entry) =>
      entry === null || nodeCounts.get(entry.nodeId) !== 1
        ? invalid(entry)
        : verdictFor(entry, byNode.get(entry.nodeId), unmapped));
    return deepFreeze([...head, ...judged, ...unreceived]);
  } catch {
    return deepFreeze([{ nodeId: null, verdict: "invalid-input" }]);
  }
}
