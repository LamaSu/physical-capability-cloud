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
 *     resolved tier and program, and returns the step's entry.
 *   - `checkPackageAgainstMap` returns one verdict per entry, in order.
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

/** An `event-present-independent` stage of the committed program. */
export interface RequirementIndependence {
  stageId: string;
  eventType: string;
  allowedProvenance: readonly string[];
}

export interface RequirementMapEntry {
  nodeId: string;
  csdUrl: string;
  csdVersion: string;
  contractDigest: `sha256:${string}`;
  tierKey: string;
  tier: AssuranceTier;
  kernelId: string;
  requirementKind: "required" | "none-required";
  requirements: readonly EvidenceRequirement[];
  /** The resolved ladder's AND of OR-groups for the tier. */
  requiredEventTypes: readonly (readonly string[])[];
  independence: readonly RequirementIndependence[];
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
  | "invalid-definition";

export type RequirementMapEntryResult =
  | { ok: true; entry: RequirementMapEntry }
  | { ok: false; code: RequirementMapFailureCode };

/** An authenticated evidence package for one plan node. */
export interface EvidencePackageForMap {
  nodeId: string;
  kernelId: string;
  labelHash?: string | null;
  events?: readonly EvidenceEvent[];
}

export type PackageVerdictCode =
  | "invalid-input"
  | "missing-step"
  | "unmapped-package"
  | "substituted-device"
  | "label-mismatch"
  | "simulated"
  | "no-evidence"
  | "missing-evidence"
  | "met";

export type PackageVerdict =
  | { nodeId: string | null; verdict: Exclude<PackageVerdictCode, "missing-evidence"> }
  | { nodeId: string; verdict: "missing-evidence"; missing: readonly string[] };

// ── Helpers ──────────────────────────────────────────────────────────────────

type Data = Record<string, unknown>;

const EVENT_TYPES = new Set<string>(EVIDENCE_EVENT_TYPES);
const PROGRAM_HASH = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^[1-9][0-9]*$/;
const UINT64_LIMIT = 1n << 64n;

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

interface ParsedStep {
  nodeId: string;
  tierKey: string;
  committedProgramHash: string | null;
  kernelId: string;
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
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(kernelId) || canonicalTier(tierKey) === null) return null;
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
    committedProgramHash: committedProgramHash as string | null,
    kernelId,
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
 * resolved program (null at tier 0).
 *
 * A tier is refused as unsupported when any of its primitives binds something
 * other than an evidence event type (a payload or bundle field such as
 * `commitment.labelHash`): `checkPackageAgainstMap` reads event types, the
 * kernel, the label and provenance, so it could report such a field as met
 * without ever checking it.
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

    const mapped = requirementsForTier(ownedDefinition, tierKey);
    if (!mapped.ok) return fail(mapped.code);

    const independence: RequirementIndependence[] = [];
    for (const stage of resolved.program?.stages ?? []) {
      if (stage.predicate !== "event-present-independent") continue;
      independence.push({
        stageId: stage.id,
        eventType: stage.eventType ?? "",
        allowedProvenance: [...(stage.allowedProvenance ?? [])],
      });
    }

    const entry: RequirementMapEntry = {
      nodeId: parsedStep.nodeId,
      csdUrl: resolved.csdUrl,
      csdVersion: resolved.csdVersion,
      contractDigest: resolved.contractDigest,
      tierKey,
      tier: resolved.tier,
      kernelId: parsedStep.kernelId,
      requirementKind: mapped.kind,
      requirements: mapped.requirements.map((r) => ({ ...r })),
      requiredEventTypes: ladderTier.requiredEventTypes.map((group) => [...group]),
      independence,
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
  requirementKind: "required" | "none-required";
  requiredEventTypes: string[][];
  independence: { eventType: string; allowedProvenance: string[] }[];
  labelHash: string | null;
}

interface ParsedPackage {
  nodeId: string;
  kernelId: string;
  labelHash: string | null;
  events: Data[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function parseEntry(raw: unknown): ParsedEntry | null {
  if (!isData(raw)) return null;
  const nodeId = own(raw, "nodeId");
  const kernelId = own(raw, "kernelId");
  const requirementKind = own(raw, "requirementKind");
  const requiredEventTypes = own(raw, "requiredEventTypes");
  const independence = own(raw, "independence");
  const labelHash = own(raw, "labelHash");
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(kernelId) ||
      (requirementKind !== "required" && requirementKind !== "none-required") ||
      !Array.isArray(requiredEventTypes) ||
      !requiredEventTypes.every((group) => isStringArray(group) && group.length > 0) ||
      !Array.isArray(independence) ||
      (labelHash !== null && !isNonEmptyString(labelHash))) return null;
  const stages: ParsedEntry["independence"] = [];
  for (const stage of independence) {
    if (!isData(stage)) return null;
    const eventType = own(stage, "eventType");
    const allowedProvenance = own(stage, "allowedProvenance");
    if (!isNonEmptyString(eventType) || !isStringArray(allowedProvenance) || allowedProvenance.length === 0) return null;
    stages.push({ eventType, allowedProvenance });
  }
  return {
    nodeId,
    kernelId,
    requirementKind,
    requiredEventTypes: requiredEventTypes as string[][],
    independence: stages,
    labelHash,
  };
}

function parsePackage(raw: unknown): ParsedPackage | null {
  if (!isData(raw)) return null;
  const nodeId = own(raw, "nodeId");
  const kernelId = own(raw, "kernelId");
  const labelHash = Object.hasOwn(raw, "labelHash") ? raw.labelHash : null;
  const events = Object.hasOwn(raw, "events") ? raw.events : [];
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(kernelId) ||
      (labelHash !== null && !isNonEmptyString(labelHash)) ||
      !Array.isArray(events) ||
      !events.every((event) => isData(event) && isNonEmptyString(own(event, "type")))) return null;
  return { nodeId, kernelId, labelHash, events: events as Data[] };
}

function provenanceOf(event: Data): unknown {
  const payload = own(event, "payload");
  return isData(payload) ? own(payload, "provenance") : undefined;
}

function verdictFor(entry: ParsedEntry, pkg: ParsedPackage | undefined, unmapped: boolean): PackageVerdict {
  const nodeId = entry.nodeId;
  if (pkg === undefined) return { nodeId, verdict: "missing-step" };
  if (unmapped) return { nodeId, verdict: "unmapped-package" };
  if (pkg.kernelId !== entry.kernelId) return { nodeId, verdict: "substituted-device" };
  if (entry.labelHash !== null && pkg.labelHash !== entry.labelHash) return { nodeId, verdict: "label-mismatch" };
  if (pkg.events.some((event) => isFabricated(event as unknown as EvidenceEvent))) return { nodeId, verdict: "simulated" };
  if (entry.requirementKind === "required" && pkg.events.length === 0) return { nodeId, verdict: "no-evidence" };
  const present = new Set(pkg.events.map((event) => event.type as string));
  for (const group of entry.requiredEventTypes) {
    if (!group.some((type) => present.has(type))) return { nodeId, verdict: "missing-evidence", missing: [...group] };
  }
  for (const stage of entry.independence) {
    const independent = pkg.events.some((event) => event.type === stage.eventType &&
      stage.allowedProvenance.some((label) => label === provenanceOf(event)));
    if (!independent) return { nodeId, verdict: "missing-evidence", missing: [stage.eventType] };
  }
  return { nodeId, verdict: "met" };
}

/**
 * One verdict per map entry, in entry order, judged against authenticated
 * packages (the caller authenticates them; this reads their data only).
 * Precedence: missing-step, unmapped-package, substituted-device,
 * label-mismatch, simulated, no-evidence, missing-evidence, met.
 *
 * A package for a node the map does not name, or a second package for one
 * node, makes every packaged entry `unmapped-package`. Entries or packages
 * that are not plain data (a getter, a proxy, a malformed field) are refused
 * as `invalid-input` without being read; when the entry list itself cannot be
 * read, the one verdict is `invalid-input` with a null nodeId, so a caller
 * that requires every verdict to be met still fails closed. Never throws.
 */
export function checkPackageAgainstMap(entries: unknown, packages: unknown): readonly PackageVerdict[] {
  try {
    const entriesCopy = plainDataCopy(entries);
    if (!entriesCopy.ok || !Array.isArray(entriesCopy.value)) {
      return deepFreeze([{ nodeId: null, verdict: "invalid-input" }]);
    }
    const parsedEntries = (entriesCopy.value as unknown[]).map(parseEntry);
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
      return deepFreeze(parsedEntries.map(invalid));
    }

    const byNode = new Map<string, ParsedPackage>();
    let unmapped = false;
    for (const pkg of parsedPackages as ParsedPackage[]) {
      if (!nodeCounts.has(pkg.nodeId) || byNode.has(pkg.nodeId)) unmapped = true;
      else byNode.set(pkg.nodeId, pkg);
    }

    return deepFreeze(parsedEntries.map((entry) =>
      entry === null || nodeCounts.get(entry.nodeId) !== 1
        ? invalid(entry)
        : verdictFor(entry, byNode.get(entry.nodeId), unmapped)));
  } catch {
    return deepFreeze([{ nodeId: null, verdict: "invalid-input" }]);
  }
}
