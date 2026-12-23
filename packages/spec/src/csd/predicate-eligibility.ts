/** Pure predicate evaluation. Every normalized scalar is an integer / denominator. */
import { z } from "zod";
import { KNOWN_UNITS, PredicateSchema, QuantitySchema, type Predicate, type Quantity } from "./composition.js";

export const REASON_CODES = Object.freeze([
  "within-bounds",
  "outside-bounds",
  "uncertainty-overlaps-bound",
  "uncertainty-overlaps-bound-no-repeat",
  "unit-incompatible",
  "fact-missing",
  "evidence-missing",
  "value-mismatch",
  "value-type-mismatch",
  "invalid-predicate",
  "invalid-fact",
  "invalid-range",
  "bound-uncertainty-unsupported",
  "predicate-kind-unsupported",
] as const);

export type ReasonCode = (typeof REASON_CODES)[number];
export type EligibilityStatus = "satisfied" | "contradicted" | "unresolved";
export interface EligibilityOptions {
  repeatAllowed: boolean;
  requiredEvidence?: readonly string[];
}
export interface PredicateFact {
  quantity?: Quantity;
  value?: string | number | boolean;
  evidence?: readonly string[];
}
export type PredicateFacts = Readonly<Record<string, PredicateFact>>;

type OperandRole = "value" | "minimum" | "maximum" | "left" | "right";
type BaseUnit = "m" | "kg" | "s" | "K" | "mol" | "A" | "cd" | "L" | "m/s" | "mol/L" | "Pa" | "J";
export interface NormalizedOperand {
  role: OperandRole;
  unit: BaseUnit;
  /** Integer numerators in the base unit, all sharing denominator across the snapshot. */
  value: string;
  low: string;
  high: string;
  denominator: string;
}
export interface PredicateEligibilityResult {
  status: EligibilityStatus;
  reason: ReasonCode;
  factKeys: string[];
  remedy?: "repeat-measurement";
  missingEvidence?: string[];
  snapshot: { predicate: unknown; operands: NormalizedOperand[] };
}
export interface EligibilityResult {
  status: EligibilityStatus;
  results: PredicateEligibilityResult[];
}

interface Rational { numerator: bigint; denominator: bigint }

function gcd(a: bigint, b: bigint): bigint {
  if (a < 0n) a = -a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function rational(numerator: bigint, denominator = 1n): Rational {
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

/** Parse String(number), including e-notation, without doing any Number arithmetic. */
function decimal(text: string): Rational {
  const [mantissa, exponent = "0"] = text.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const power = BigInt(exponent) - BigInt(fraction.length);
  const numerator = BigInt(whole + fraction);
  return power >= 0n
    ? rational(numerator * 10n ** power)
    : rational(numerator, 10n ** -power);
}

function add(a: Rational, b: Rational): Rational {
  return rational(a.numerator * b.denominator + b.numerator * a.denominator, a.denominator * b.denominator);
}
function subtract(a: Rational, b: Rational): Rational {
  return add(a, { numerator: -b.numerator, denominator: b.denominator });
}
function multiply(a: Rational, b: Rational): Rational {
  return rational(a.numerator * b.numerator, a.denominator * b.denominator);
}
function compare(a: Rational, b: Rational): -1 | 0 | 1 {
  const difference = a.numerator * b.denominator - b.numerator * a.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

interface UnitDefinition { baseUnit: BaseUnit; factor: Rational; offset: Rational }
function unit(baseUnit: BaseUnit, factor: string, divisor = "1", offset = "0"): UnitDefinition {
  return { baseUnit, factor: multiply(decimal(factor), rational(1n, BigInt(divisor))), offset: decimal(offset) };
}

// Base value = (input value + offset) * factor. Uncertainty uses only factor.
const UNITS = {
  m: unit("m", "1"), mm: unit("m", "1e-3"), cm: unit("m", "1e-2"), km: unit("m", "1000"),
  kg: unit("kg", "1"), g: unit("kg", "1e-3"), mg: unit("kg", "1e-6"), ug: unit("kg", "1e-9"),
  s: unit("s", "1"), ms: unit("s", "1e-3"), min: unit("s", "60"), h: unit("s", "3600"),
  K: unit("K", "1"), degC: unit("K", "1", "1", "273.15"), degF: unit("K", "5", "9", "459.67"),
  mol: unit("mol", "1"), mmol: unit("mol", "1e-3"),
  A: unit("A", "1"), mA: unit("A", "1e-3"),
  cd: unit("cd", "1"),
  L: unit("L", "1"), mL: unit("L", "1e-3"), uL: unit("L", "1e-6"), m3: unit("L", "1000"),
  "m/s": unit("m/s", "1"), "km/h": unit("m/s", "1000", "3600"),
  "mol/L": unit("mol/L", "1"), "mmol/L": unit("mol/L", "1e-3"), "umol/L": unit("mol/L", "1e-6"),
  Pa: unit("Pa", "1"), kPa: unit("Pa", "1000"), bar: unit("Pa", "100000"), atm: unit("Pa", "101325"),
  J: unit("J", "1"), kJ: unit("J", "1000"), cal: unit("J", "4.184"),
} satisfies Record<(typeof KNOWN_UNITS)[number], UnitDefinition>;

interface ExactOperand {
  role: OperandRole;
  unit: BaseUnit;
  value: Rational;
  low: Rational;
  high: Rational;
}
function normalize(quantity: Quantity, role: OperandRole): ExactOperand {
  const definition = UNITS[quantity.unit as keyof typeof UNITS];
  const value = multiply(add(decimal(String(quantity.value)), definition.offset), definition.factor);
  const uncertainty = multiply(decimal(String(quantity.uncertainty ?? 0)), definition.factor);
  return { role, unit: definition.baseUnit, value, low: subtract(value, uncertainty), high: add(value, uncertainty) };
}
function snapshotOperands(operands: readonly ExactOperand[]): NormalizedOperand[] {
  let denominator = 1n;
  for (const operand of operands) {
    for (const scalar of [operand.value, operand.low, operand.high]) {
      denominator = denominator / gcd(denominator, scalar.denominator) * scalar.denominator;
    }
  }
  const scaled = (scalar: Rational) => String(scalar.numerator * (denominator / scalar.denominator));
  return operands.map((operand) => ({
    role: operand.role, unit: operand.unit,
    value: scaled(operand.value), low: scaled(operand.low), high: scaled(operand.high),
    denominator: String(denominator),
  }));
}

/** Copy plain data without invoking accessors/toJSON; reject cycles and custom prototypes. */
function copyData(input: unknown, ancestors = new Set<object>()): unknown {
  if (input === null || typeof input !== "object") {
    if (typeof input === "function" || typeof input === "symbol") throw new TypeError("not data");
    return input;
  }
  const prototype = Object.getPrototypeOf(input);
  if (ancestors.has(input) || Object.getOwnPropertySymbols(input).length > 0
    || (Array.isArray(input) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)) {
    throw new TypeError("not plain acyclic data");
  }
  const next = new Set(ancestors).add(input);
  const copy = Array.isArray(input) ? new Array(input.length) : Object.create(prototype);
  for (const key of Object.getOwnPropertyNames(input)) {
    if (Array.isArray(input) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
    if (!Object.hasOwn(descriptor, "value")) throw new TypeError("accessor");
    Object.defineProperty(copy, key, {
      value: copyData(descriptor.value, next), enumerable: descriptor.enumerable, writable: true, configurable: true,
    });
  }
  return copy;
}

const FactSchema = z.object({
  quantity: QuantitySchema.optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  evidence: z.array(z.string()).optional(),
}).strict();
const OptionsSchema = z.object({ repeatAllowed: z.boolean(), requiredEvidence: z.array(z.string()).optional() }).strict();
type StateRef = Extract<Predicate, { kind: "exists" }>["subject"];
type QuantityExpression = Extract<Predicate, { kind: "comparison" }>["left"];
type ValueExpression = Extract<Predicate, { kind: "equals" }>["left"];
type Issue = { reason: ReasonCode; missingEvidence?: string[] };

function factKeysForPredicate(predicate: Predicate): string[] {
  let refs: StateRef[];
  switch (predicate.kind) {
    case "exists": refs = [predicate.subject]; break;
    case "equals":
    case "comparison":
      refs = [predicate.left, predicate.right].flatMap((operand) => operand.kind === "ref" ? [operand.ref] : []);
      break;
    case "within-range":
      refs = [predicate.value, predicate.minimum, predicate.maximum]
        .flatMap((operand) => operand.kind === "ref" ? [operand.ref] : []);
      break;
    default: return [];
  }
  return [...new Set(refs.map((ref) => `${ref.kind}:${ref.id}`))];
}

/** Referenced fact keys in evaluation order, from plain predicate data only. Never throws. */
export function predicateFactKeys(predicate: unknown): string[] {
  try {
    const parsed = PredicateSchema.safeParse(copyData(predicate));
    return parsed.success ? factKeysForPredicate(parsed.data) : [];
  } catch {
    return [];
  }
}

/**
 * Evaluate one predicate against known facts, with no I/O or input mutation.
 * Invalid options (including an absent repeatAllowed) are invalid-predicate.
 * Uncopyable malformed predicates have a null predicate snapshot.
 */
export function evaluatePredicate(
  predicate: unknown, facts: unknown, options: EligibilityOptions,
): PredicateEligibilityResult {
  let predicateCopy: unknown = null;
  let factKeys: string[] = [];
  const operands: ExactOperand[] = [];
  const result = (
    status: EligibilityStatus, reason: ReasonCode,
    extra: { remedy?: "repeat-measurement"; missingEvidence?: string[] } = {},
  ): PredicateEligibilityResult => ({
    status, reason, factKeys: [...factKeys], ...extra,
    snapshot: { predicate: predicateCopy, operands: snapshotOperands(operands) },
  });

  try {
    predicateCopy = copyData(predicate);
    const parsed = PredicateSchema.safeParse(predicateCopy);
    if (parsed.success) factKeys = factKeysForPredicate(parsed.data);
    const parsedOptions = OptionsSchema.safeParse(copyData(options));
    if (!parsed.success || !parsedOptions.success) return result("unresolved", "invalid-predicate");
    const input = parsed.data;
    const settings = parsedOptions.data;
    if (input.kind === "has-type" || input.kind === "has-state" || input.kind === "authorized") {
      return result("unresolved", "predicate-kind-unsupported");
    }

    let issue: Issue | undefined;
    const fail = (reason: ReasonCode, missingEvidence?: string[]): undefined => {
      issue ??= { reason, ...(missingEvidence === undefined ? {} : { missingEvidence }) };
      return undefined;
    };
    const knownFacts = new Map<string, PredicateFact>();
    const resolveFact = (ref: StateRef): PredicateFact | undefined => {
      const key = `${ref.kind}:${ref.id}`;
      if (knownFacts.has(key)) return knownFacts.get(key);
      try {
        if (facts === null || typeof facts !== "object" || Array.isArray(facts)) return fail("invalid-fact");
        const descriptor = Object.getOwnPropertyDescriptor(facts, key);
        if (descriptor === undefined) return fail("fact-missing");
        if (!Object.hasOwn(descriptor, "value")) return fail("invalid-fact");
        const candidate: unknown = descriptor.value;
        if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return fail("invalid-fact");
        const prototype = Object.getPrototypeOf(candidate);
        if (prototype !== Object.prototype && prototype !== null) return fail("invalid-fact");
        // Evidence takes precedence over malformed or contradictory quantity/value fields.
        const evidenceDescriptor = Object.getOwnPropertyDescriptor(candidate, "evidence");
        if (evidenceDescriptor && !Object.hasOwn(evidenceDescriptor, "value")) return fail("invalid-fact");
        const evidence = FactSchema.shape.evidence.safeParse(copyData(evidenceDescriptor?.value));
        if (!evidence.success) return fail("invalid-fact");
        const missing = [...new Set(settings.requiredEvidence ?? [])]
          .filter((kind) => !evidence.data?.includes(kind));
        if (missing.length > 0) return fail("evidence-missing", missing);
        const fact = FactSchema.safeParse(copyData(candidate));
        if (!fact.success) return fail("invalid-fact");
        knownFacts.set(key, fact.data);
        return fact.data;
      } catch {
        return fail("invalid-fact");
      }
    };
    const resolveQuantity = (expression: QuantityExpression, role: OperandRole): Quantity | undefined => {
      const quantity = expression.kind === "literal" ? expression.quantity : resolveFact(expression.ref)?.quantity;
      if (quantity === undefined) return issue === undefined ? fail("invalid-fact") : undefined;
      operands.push(normalize(quantity, role));
      return quantity;
    };
    const resolveValue = (expression: ValueExpression): PredicateFact["value"] => {
      if (expression.kind === "literal") return expression.value;
      const fact = resolveFact(expression.ref);
      if (fact === undefined) return undefined;
      return fact.value === undefined ? fail("invalid-fact") : fact.value;
    };
    const unresolved = (problem: Issue) => result("unresolved", problem.reason,
      problem.missingEvidence === undefined ? {} : { missingEvidence: problem.missingEvidence });

    if (input.kind === "exists") {
      resolveFact(input.subject);
      return issue ? unresolved(issue) : result("satisfied", "within-bounds");
    }
    if (input.kind === "equals") {
      const left = resolveValue(input.left);
      const right = resolveValue(input.right);
      if (issue) return unresolved(issue);
      if (typeof left !== typeof right) return result("unresolved", "value-type-mismatch");
      return left === right ? result("satisfied", "within-bounds") : result("contradicted", "value-mismatch");
    }

    const quantities = input.kind === "comparison"
      ? [resolveQuantity(input.left, "left"), resolveQuantity(input.right, "right")]
      : [resolveQuantity(input.value, "value"), resolveQuantity(input.minimum, "minimum"), resolveQuantity(input.maximum, "maximum")];
    if (issue) return unresolved(issue);
    if (quantities.slice(1).some((quantity) => quantity!.uncertainty !== undefined)) {
      return result("unresolved", "bound-uncertainty-unsupported");
    }
    const [measurement, lower, upper] = operands;
    if (operands.some((operand) => operand.unit !== measurement.unit)) return result("unresolved", "unit-incompatible");

    let inside: boolean;
    let outside: boolean;
    if (input.kind === "within-range") {
      if (compare(lower.value, upper.value) > 0) return result("unresolved", "invalid-range");
      inside = compare(measurement.low, lower.value) >= 0 && compare(measurement.high, upper.value) <= 0;
      outside = compare(measurement.high, lower.value) < 0 || compare(measurement.low, upper.value) > 0;
    } else {
      const low = compare(measurement.low, lower.value);
      const high = compare(measurement.high, lower.value);
      switch (input.operator) {
        case "lt": inside = high < 0; outside = low >= 0; break;
        case "lte": inside = high <= 0; outside = low > 0; break;
        case "gt": inside = low > 0; outside = high <= 0; break;
        case "gte": inside = low >= 0; outside = high < 0; break;
      }
    }
    if (inside) return result("satisfied", "within-bounds");
    if (outside) return result("contradicted", "outside-bounds");
    return settings.repeatAllowed
      ? result("unresolved", "uncertainty-overlaps-bound", { remedy: "repeat-measurement" })
      : result("contradicted", "uncertainty-overlaps-bound-no-repeat");
  } catch {
    return result("unresolved", "invalid-predicate");
  }
}

/** Results preserve input order. Contradicted takes precedence over unresolved. */
export function evaluateEligibility(
  predicates: readonly unknown[], facts: unknown, options: EligibilityOptions,
): EligibilityResult {
  let results: PredicateEligibilityResult[];
  try {
    // Copy array entries individually so one malformed entry cannot hide other predicates.
    if (!Array.isArray(predicates)) throw new TypeError("not a predicate list");
    results = Array.from({ length: predicates.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(predicates, String(index));
      return evaluatePredicate(descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined, facts, options);
    });
  } catch {
    results = [evaluatePredicate(null, facts, options)];
  }
  const status = results.some((result) => result.status === "contradicted") ? "contradicted"
    : results.some((result) => result.status === "unresolved") ? "unresolved" : "satisfied";
  return { status, results };
}
