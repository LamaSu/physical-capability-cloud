import type { CSD } from "./schema.js";

export type ProfileNarrowingRule =
  | "type"
  | "required"
  | "visibility"
  | "number-range"
  | "number-unit"
  | "enum-options"
  | "enum-multi"
  | "string-length"
  | "constraint"
  | "evidence"
  | "composition"
  | "new-parameter";

export const PROFILE_NARROWING_RULES: readonly ProfileNarrowingRule[] = Object.freeze([
  "type",
  "required",
  "visibility",
  "number-range",
  "number-unit",
  "enum-options",
  "enum-multi",
  "string-length",
  "constraint",
  "evidence",
  "composition",
  "new-parameter",
]);

export class CsdProfileWidensBaseError extends Error {
  readonly url: string;
  readonly base: CSD["baseDefinition"];
  readonly rule: ProfileNarrowingRule;
  readonly key: string | null;

  constructor(csd: CSD, rule: ProfileNarrowingRule, key: string | null) {
    super(`CSD profile widens its base (${rule})`);
    this.name = "CsdProfileWidensBaseError";
    this.url = csd.url;
    this.base = csd.baseDefinition;
    this.rule = rule;
    this.key = key;
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aProto = Object.getPrototypeOf(a);
  const bProto = Object.getPrototypeOf(b);
  if ((aProto !== Object.prototype && aProto !== null)
    || (bProto !== Object.prototype && bProto !== null)) {
    return false;
  }
  const aObject = a as Record<string, unknown>;
  const bObject = b as Record<string, unknown>;
  const aKeys = Object.keys(aObject).filter((key) => aObject[key] !== undefined);
  const bKeys = new Set(Object.keys(bObject).filter((key) => bObject[key] !== undefined));
  return aKeys.length === bKeys.size
    && aKeys.every((key) => bKeys.has(key) && sameJson(aObject[key], bObject[key]));
}

export function assertNarrows(csd: CSD, parent: CSD): void {
  // Preserve X's order, then B's, including every duplicate on either side.
  const parameterPairs = csd.parameters.flatMap((x) =>
    parent.parameters.filter((b) => b.key === x.key).map((b) => ({ x, b })),
  );

  // Each pass checks one rule so an earlier rule always wins across all pairs.
  for (const { x, b } of parameterPairs) {
    if (x.type !== b.type) throw new CsdProfileWidensBaseError(csd, "type", x.key);
  }
  for (const { x, b } of parameterPairs) {
    if (b.required && !x.required) throw new CsdProfileWidensBaseError(csd, "required", x.key);
  }
  for (const { x, b } of parameterPairs) {
    if (!sameJson(x.visibleWhen, b.visibleWhen)) {
      throw new CsdProfileWidensBaseError(csd, "visibility", x.key);
    }
  }
  for (const { x, b } of parameterPairs) {
    if (x.type === "number" && b.type === "number" && (x.min < b.min || x.max > b.max)) {
      throw new CsdProfileWidensBaseError(csd, "number-range", x.key);
    }
  }
  for (const { x, b } of parameterPairs) {
    if (x.type === "number" && b.type === "number" && x.unit !== b.unit) {
      throw new CsdProfileWidensBaseError(csd, "number-unit", x.key);
    }
  }
  for (const { x, b } of parameterPairs) {
    if (x.type === "enum" && b.type === "enum"
      && x.options.some((option) => !b.options.some((baseOption) => baseOption.value === option.value))) {
      throw new CsdProfileWidensBaseError(csd, "enum-options", x.key);
    }
  }
  for (const { x, b } of parameterPairs) {
    if (x.type === "enum" && b.type === "enum" && x.multi === true && b.multi !== true) {
      throw new CsdProfileWidensBaseError(csd, "enum-multi", x.key);
    }
  }
  for (const { x, b } of parameterPairs) {
    if (x.type === "string" && b.type === "string" && b.maxLength !== undefined
      && (x.maxLength === undefined || x.maxLength > b.maxLength)) {
      throw new CsdProfileWidensBaseError(csd, "string-length", x.key);
    }
  }

  for (const x of csd.constraints) {
    for (const b of parent.constraints) {
      if (x.key === b.key && !sameJson(x, b)) {
        throw new CsdProfileWidensBaseError(csd, "constraint", x.key);
      }
    }
  }
  const parentConstraintKeys = new Set(parent.constraints.map((b) => b.key));
  for (const x of csd.constraints) {
    if (parentConstraintKeys.has(x.key)) continue;
    for (const action of x.then) {
      if (action.action !== "setMin" && action.action !== "setMax") continue;
      if (!action.param || action.value === undefined) continue;
      const value = typeof action.value === "number" ? action.value : parseFloat(action.value);
      for (const b of parent.parameters) {
        if (b.key !== action.param || b.type !== "number") continue;
        if (!Number.isFinite(value)
          || (action.action === "setMin" && value < b.min)
          || (action.action === "setMax" && value > b.max)) {
          throw new CsdProfileWidensBaseError(csd, "constraint", x.key);
        }
      }
    }
  }

  if (csd.evidence !== undefined) {
    const parentEvidence = parent.evidence ?? {};
    const tiers = new Set([
      ...Object.keys(parentEvidence),
      ...Object.keys(csd.evidence),
    ]);
    for (const tier of [...tiers].sort()) {
      const x = csd.evidence[tier];
      const b = parentEvidence[tier];
      if (!Object.hasOwn(csd.evidence, tier) || !Object.hasOwn(parentEvidence, tier)
        || x === undefined || b === undefined
        || (b.required ?? []).some((item) => !(x.required ?? []).includes(item))
        || (b.primitives ?? []).some((ref) => !(x.primitives ?? []).some((item) => sameJson(ref, item)))) {
        throw new CsdProfileWidensBaseError(csd, "evidence", tier);
      }
    }
  }
  if (csd.composition !== undefined && !sameJson(csd.composition, parent.composition)) {
    throw new CsdProfileWidensBaseError(csd, "composition", null);
  }
  if (csd.kind !== "extension") {
    const parentParameterKeys = new Set(parent.parameters.map((b) => b.key));
    for (const x of csd.parameters) {
      if (!parentParameterKeys.has(x.key)) {
        throw new CsdProfileWidensBaseError(csd, "new-parameter", x.key);
      }
    }
  }
}
