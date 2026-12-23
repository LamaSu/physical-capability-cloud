import { describe, expect, it } from "vitest";
import type { Predicate } from "./composition.js";
import {
  evaluateEligibility,
  evaluatePredicate,
  predicateFactKeys,
  REASON_CODES,
  type EligibilityOptions,
  type PredicateFacts,
} from "./predicate-eligibility";

const options: EligibilityOptions = { repeatAllowed: true };
const ref = (id = "bore", kind: "fact" | "asset" | "node-output" = "fact") =>
  ({ kind: "ref" as const, ref: { kind, id } });
const literal = (value: number, unit = "mm", uncertainty?: number) => ({
  kind: "literal" as const,
  quantity: { value, unit, ...(uncertainty === undefined ? {} : { uncertainty }) },
});
const range = (): Predicate => ({
  kind: "within-range", value: ref(), minimum: literal(19.95), maximum: literal(20.05),
});
const facts = (value: number, uncertainty?: number, unit = "mm"): PredicateFacts => ({
  "fact:bore": { quantity: literal(value, unit, uncertainty).quantity },
});
const comparison = (operator: "lt" | "lte" | "gt" | "gte", bound = 20.05): Predicate => ({
  kind: "comparison", operator, left: ref(), right: literal(bound),
});
const equals = (left: unknown, right: unknown) => ({ kind: "equals", left, right });
const value = (item: string | number | boolean) => ({ kind: "literal", value: item });

describe("predicate fact keys", () => {
  it.each([
    {
      name: "contradicted material equality",
      predicate: equals(ref("material"), value("paper-A4")),
      known: { "fact:material": { value: "polyester-film" } },
      expected: { status: "contradicted", reason: "value-mismatch", factKeys: ["fact:material"] },
    },
    {
      name: "comparison with a missing right operand",
      predicate: { kind: "comparison", operator: "lte", left: ref("a"), right: ref("b") },
      known: { "fact:a": { quantity: literal(20).quantity } },
      expected: { status: "unresolved", reason: "fact-missing", factKeys: ["fact:a", "fact:b"] },
    },
    {
      name: "equality references in left-to-right order",
      predicate: equals(ref("material", "asset"), ref("material", "node-output")),
      known: { "asset:material": { value: "paper-A4" }, "node-output:material": { value: "paper-A4" } },
      expected: { status: "satisfied", reason: "within-bounds", factKeys: ["asset:material", "node-output:material"] },
    },
    {
      name: "range references in value-minimum-maximum order",
      predicate: {
        kind: "within-range", value: ref("width", "node-output"),
        minimum: ref("minimum"), maximum: ref("maximum", "asset"),
      },
      known: {
        "node-output:width": { quantity: literal(20).quantity },
        "fact:minimum": { quantity: literal(19).quantity },
        "asset:maximum": { quantity: literal(21).quantity },
      },
      expected: {
        status: "satisfied", reason: "within-bounds", factKeys: ["node-output:width", "fact:minimum", "asset:maximum"],
      },
    },
    {
      name: "range references deduplicated at their first position",
      predicate: { kind: "within-range", value: ref("width"), minimum: ref("minimum"), maximum: ref("width") },
      known: { "fact:width": { quantity: literal(20).quantity }, "fact:minimum": { quantity: literal(19).quantity } },
      expected: { status: "satisfied", reason: "within-bounds", factKeys: ["fact:width", "fact:minimum"] },
    },
    {
      name: "literal-only comparison",
      predicate: { kind: "comparison", operator: "lte", left: literal(20), right: literal(21) },
      known: {},
      expected: { status: "satisfied", reason: "within-bounds", factKeys: [] },
    },
    {
      name: "literal-only range",
      predicate: { kind: "within-range", value: literal(20), minimum: literal(19), maximum: literal(21) },
      known: {},
      expected: { status: "satisfied", reason: "within-bounds", factKeys: [] },
    },
  ])("names $name", ({ predicate, known, expected }) => {
    const result = evaluatePredicate(predicate, known, options);
    expect(result).toMatchObject(expected);
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
  });

  it.each([
    [20.02, 0.01, "satisfied", "within-bounds"],
    [20.04, 0.01, "satisfied", "within-bounds"],
    [20.04, 0.02, "unresolved", "uncertainty-overlaps-bound"],
    [20.09, 0.01, "contradicted", "outside-bounds"],
  ] as const)("names fact:width for section 5.2 vector %s ± %s", (measurement, uncertainty, status, reason) => {
    const predicate = { ...range(), value: ref("width") };
    const result = evaluatePredicate(predicate, {
      "fact:width": { quantity: literal(measurement, "mm", uncertainty).quantity },
    }, options);
    expect(result).toMatchObject({ status, reason, factKeys: ["fact:width"] });
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
  });

  it("names an exists subject when required evidence is missing", () => {
    const predicate = { kind: "exists", subject: { kind: "fact", id: "calibrated" } };
    const result = evaluatePredicate(predicate, { "fact:calibrated": {} }, {
      ...options, requiredEvidence: ["calibration"],
    });
    expect(result).toMatchObject({
      status: "unresolved", reason: "evidence-missing", missingEvidence: ["calibration"], factKeys: ["fact:calibrated"],
    });
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
  });

  it("keeps independent keys across different fact sets and statuses", () => {
    const predicate = equals(ref("material"), value("paper-A4"));
    const keys = predicateFactKeys(predicate);
    const results = [
      { "fact:material": { value: "paper-A4" }, "fact:unused": { value: "extra" } },
      { "fact:material": { value: "polyester-film" } },
      {},
    ].map((known) => evaluatePredicate(predicate, known, options));
    expect(results.map((result) => result.status)).toEqual(["satisfied", "contradicted", "unresolved"]);
    for (const result of results) {
      expect(result.factKeys).toEqual(["fact:material"]);
      expect(result.factKeys).toEqual(keys);
      expect(result.factKeys).not.toBe(keys);
    }
    results[0].factKeys.push("fact:injected");
    expect(results[1].factKeys).toEqual(["fact:material"]);
    expect(results[2].factKeys).toEqual(["fact:material"]);
    expect(keys).toEqual(["fact:material"]);
    expect(predicateFactKeys(predicate)).toEqual(["fact:material"]);
  });

  it("returns independent empty arrays for invalid predicates", () => {
    const first = evaluatePredicate(null, {}, options);
    const second = evaluatePredicate(null, {}, options);
    const keys = predicateFactKeys(null);
    first.factKeys.push("fact:injected");
    keys.push("fact:injected");
    expect(second.factKeys).toEqual([]);
    expect(predicateFactKeys(null)).toEqual([]);
  });

  it("rejects nested getters without invoking them", () => {
    let reads = 0;
    const predicate = equals(ref("material"), Object.defineProperty({ kind: "literal" }, "value", {
      get() { reads++; throw new Error("read"); },
    }));
    const result = evaluatePredicate(predicate, {}, options);
    expect(result).toMatchObject({ reason: "invalid-predicate", factKeys: [] });
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
    expect(reads).toBe(0);
  });
});

describe("exact predicate eligibility", () => {
  it.each([
    [20.02, 0.01, "satisfied", "within-bounds"],
    [20.04, 0.01, "satisfied", "within-bounds"],
    [20.04, 0.02, "unresolved", "uncertainty-overlaps-bound"],
    [20.09, 0.01, "contradicted", "outside-bounds"],
    [19.94, 0.01, "unresolved", "uncertainty-overlaps-bound"],
    [19.93, 0.01, "contradicted", "outside-bounds"],
  ] as const)("range: %s ± %s mm is %s", (measurement, uncertainty, status, reason) => {
    const result = evaluatePredicate(range(), facts(measurement, uncertainty), options);
    expect(result).toMatchObject({ status, reason });
    expect(result.remedy).toBe(status === "unresolved" ? "repeat-measurement" : undefined);
  });

  it("contradicts an overlap when repeat measurement is disallowed", () => {
    const result = evaluatePredicate(range(), facts(20.04, 0.02), { repeatAllowed: false });
    expect(result).toMatchObject({
      status: "contradicted", reason: "uncertainty-overlaps-bound-no-repeat",
    });
    expect(result.remedy).toBeUndefined();
  });

  it("converts metre bounds to the same dimension exactly", () => {
    const predicate = { ...range(), minimum: literal(0.01995, "m"), maximum: literal(0.02005, "m") };
    expect(evaluatePredicate(predicate, facts(20.04, 0.01), options)).toMatchObject({
      status: "satisfied", reason: "within-bounds",
    });
  });

  it.each([
    ["lt", 20.05, undefined, "contradicted"],
    ["lte", 20.05, undefined, "satisfied"],
    ["gt", 20.05, undefined, "contradicted"],
    ["gte", 20.05, undefined, "satisfied"],
    ["lt", 20.04, 0.01, "unresolved"],
    ["lte", 20.04, 0.01, "satisfied"],
    ["gt", 20.06, 0.01, "unresolved"],
    ["gte", 20.06, 0.01, "satisfied"],
    ["lt", 20.06, 0.01, "contradicted"],
    ["lte", 20.06, 0.01, "unresolved"],
    ["gt", 20.04, 0.01, "contradicted"],
    ["gte", 20.04, 0.01, "unresolved"],
  ] as const)("%s handles value %s ± %s at an exact boundary", (operator, measurement, uncertainty, status) => {
    expect(evaluatePredicate(comparison(operator), facts(measurement, uncertainty), options).status)
      .toBe(status);
  });

  it("rejects conversion across dimensions", () => {
    expect(evaluatePredicate(range(), facts(20, 0, "kg"), options)).toMatchObject({
      status: "unresolved", reason: "unit-incompatible",
    });
  });

  it("requires compatible minimum and maximum dimensions too", () => {
    expect(evaluatePredicate({ ...range(), maximum: literal(30, "kg") }, facts(20), options))
      .toMatchObject({ status: "unresolved", reason: "unit-incompatible" });
  });

  it.each([
    ["m", 1, "m", 1], ["mm", 1000, "m", 1], ["cm", 100, "m", 1], ["km", 1, "m", 1000],
    ["kg", 1, "kg", 1], ["g", 1000, "kg", 1], ["mg", 1e6, "kg", 1], ["ug", 1e9, "kg", 1],
    ["s", 1, "s", 1], ["ms", 1000, "s", 1], ["min", 1, "s", 60], ["h", 1, "s", 3600],
    ["K", 273.15, "K", 273.15], ["degC", 0, "K", 273.15], ["degF", 32, "K", 273.15],
    ["mol", 1, "mol", 1], ["mmol", 1000, "mol", 1],
    ["A", 1, "A", 1], ["mA", 1000, "A", 1], ["cd", 1, "cd", 1],
    ["L", 1, "L", 1], ["mL", 1000, "L", 1], ["uL", 1e6, "L", 1], ["m3", 1, "L", 1000],
    ["m/s", 1, "m/s", 1], ["km/h", 36, "m/s", 10],
    ["mol/L", 1, "mol/L", 1], ["mmol/L", 1000, "mol/L", 1], ["umol/L", 1e6, "mol/L", 1],
    ["Pa", 1, "Pa", 1], ["kPa", 1, "Pa", 1000], ["bar", 1, "Pa", 100000], ["atm", 1, "Pa", 101325],
    ["J", 1, "J", 1], ["kJ", 1, "J", 1000], ["cal", 1, "J", 4.184],
  ] as const)("normalizes %s exactly (value %s, base %s)", (unit, measurement, baseUnit, expected) => {
    const predicate = {
      kind: "within-range", value: literal(measurement, unit),
      minimum: literal(expected, baseUnit), maximum: literal(expected, baseUnit),
    };
    const result = evaluatePredicate(predicate, {}, options);
    expect(result).toMatchObject({ status: "satisfied", reason: "within-bounds" });
    expect(result.snapshot.operands.every((operand) => operand.unit === baseUnit)).toBe(true);
  });

  it("scales Fahrenheit uncertainty without applying an offset to it", () => {
    const predicate = {
      kind: "within-range", value: literal(32, "degF", 9),
      minimum: literal(268.15, "K"), maximum: literal(278.15, "K"),
    };
    expect(evaluatePredicate(predicate, {}, options)).toMatchObject({ status: "satisfied" });
  });

  it.each([
    [1e-7, 1e-8, 9e-8, 1.1e-7],
    [-1e-7, 1e-8, -1.1e-7, -9e-8],
    [1e21, 1e20, 9e20, 1.1e21],
    [0, Number.MIN_VALUE, -Number.MIN_VALUE, Number.MIN_VALUE],
  ])("handles shortest decimal/e-notation %s ± %s", (measurement, uncertainty, minimum, maximum) => {
    expect(evaluatePredicate({
      kind: "within-range", value: literal(measurement, "m", uncertainty),
      minimum: literal(minimum, "m"), maximum: literal(maximum, "m"),
    }, {}, options)).toMatchObject({ status: "satisfied", reason: "within-bounds" });
  });

  it("does not collapse adjacent shortest decimals to the same value", () => {
    expect(evaluatePredicate({
      kind: "comparison", operator: "lt",
      left: literal(0.30000000000000004, "m"), right: literal(0.3, "m"),
    }, {}, options)).toMatchObject({ status: "contradicted", reason: "outside-bounds" });
  });

  it("compares nonterminating conversions without rounding in either direction", () => {
    const predicate = {
      kind: "comparison", operator: "lt", left: literal(1, "km/h"), right: literal(0.2777777777777778, "m/s"),
    };
    expect(evaluatePredicate(predicate, {}, options))
      .toMatchObject({ status: "satisfied", reason: "within-bounds" });
    expect(evaluatePredicate({ ...predicate, operator: "gte" }, {}, options))
      .toMatchObject({ status: "contradicted", reason: "outside-bounds" });
  });

  it("does not overflow finite inputs during interval arithmetic", () => {
    expect(evaluatePredicate({
      kind: "comparison", operator: "gt",
      left: literal(Number.MAX_VALUE, "km", Number.MAX_VALUE), right: literal(0, "m"),
    }, {}, options)).toMatchObject({ status: "unresolved", reason: "uncertainty-overlaps-bound" });
  });

  it("lists missing evidence kinds before comparing the value", () => {
    expect(evaluatePredicate(range(), {
      "fact:bore": { quantity: { value: 999, unit: "mm" }, evidence: ["self-declared"] },
    }, { ...options, requiredEvidence: ["independent-inspection"] })).toMatchObject({
      status: "unresolved", reason: "evidence-missing", missingEvidence: ["independent-inspection"],
    });
  });

  it("checks missing evidence before parsing a malformed fact value", () => {
    expect(evaluatePredicate(range(), {
      "fact:bore": { quantity: { value: NaN, unit: "mm" }, evidence: ["self-declared"] },
    }, { ...options, requiredEvidence: ["inspection", "inspection", "calibration"] })).toMatchObject({
      status: "unresolved", reason: "evidence-missing", missingEvidence: ["inspection", "calibration"],
    });
  });

  it("checks evidence before copying cyclic or non-data fact values", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const quantity of [cycle, () => {}, Symbol("bad quantity")]) {
      expect(evaluatePredicate(range(), {
        "fact:bore": { quantity, evidence: ["self-declared"] },
      }, { ...options, requiredEvidence: ["inspection"] })).toMatchObject({
        status: "unresolved", reason: "evidence-missing", missingEvidence: ["inspection"],
      });
    }
  });

  it("accepts all required evidence and reports absent evidence", () => {
    expect(evaluatePredicate(range(), {
      "fact:bore": { ...facts(20)["fact:bore"], evidence: ["inspection", "calibration"] },
    }, { ...options, requiredEvidence: ["inspection", "calibration"] }).status).toBe("satisfied");
    expect(evaluatePredicate(range(), facts(20), { ...options, requiredEvidence: ["inspection"] }))
      .toMatchObject({ reason: "evidence-missing", missingEvidence: ["inspection"] });
  });

  it("requires evidence on both referenced operands, including bounds", () => {
    const predicate = { kind: "comparison", operator: "lte", left: ref(), right: ref("limit") };
    expect(evaluatePredicate(predicate, {
      "fact:bore": { ...facts(20)["fact:bore"], evidence: ["inspection"] },
      "fact:limit": { quantity: { value: 21, unit: "mm" } },
    }, { ...options, requiredEvidence: ["inspection"] })).toMatchObject({ reason: "evidence-missing" });
  });

  it("leaves a new buyer predicate unresolved when its fact is absent", () => {
    expect(evaluatePredicate({ ...range(), value: ref("surface-finish") }, facts(20), options))
      .toMatchObject({ status: "unresolved", reason: "fact-missing" });
  });

  it("resolves quantity bounds from facts and detects reversed ranges after conversion", () => {
    const predicate = { kind: "within-range", value: ref(), minimum: ref("min"), maximum: ref("max") };
    const known = { ...facts(20), "fact:min": { quantity: { value: 0.021, unit: "m" } },
      "fact:max": { quantity: { value: 20, unit: "mm" } } };
    expect(evaluatePredicate(predicate, known, options))
      .toMatchObject({ status: "unresolved", reason: "invalid-range" });
  });

  it("allows a zero-width range", () => {
    expect(evaluatePredicate({ ...range(), minimum: literal(20), maximum: literal(20) }, facts(20), options))
      .toMatchObject({ status: "satisfied", reason: "within-bounds" });
  });

  it.each(["minimum", "maximum", "right"] as const)("refuses uncertainty on %s bounds", (role) => {
    for (const uncertainty of [0, 0.01]) {
      const predicate = role === "right"
        ? { ...comparison("lte"), right: literal(20.05, "mm", uncertainty) }
        : { ...range(), [role]: literal(role === "minimum" ? 19.95 : 20.05, "mm", uncertainty) };
      expect(evaluatePredicate(predicate, facts(20), options))
        .toMatchObject({ status: "unresolved", reason: "bound-uncertainty-unsupported" });
    }
  });

  it("also refuses uncertainty on a referenced bound", () => {
    expect(evaluatePredicate({ ...comparison("lte"), right: ref("limit") }, {
      ...facts(20), "fact:limit": { quantity: { value: 21, unit: "mm", uncertainty: 0.1 } },
    }, options)).toMatchObject({ status: "unresolved", reason: "bound-uncertainty-unsupported" });
  });

  it.each(["fact", "asset", "node-output"] as const)("exists resolves %s presence", (kind) => {
    const predicate = { kind: "exists", subject: { kind, id: "thing" } };
    expect(evaluatePredicate(predicate, { [`${kind}:thing`]: {} }, options))
      .toMatchObject({ status: "satisfied", reason: "within-bounds" });
    expect(evaluatePredicate(predicate, {}, options))
      .toMatchObject({ status: "unresolved", reason: "fact-missing" });
  });

  it("exists also respects evidence requirements", () => {
    expect(evaluatePredicate({ kind: "exists", subject: { kind: "fact", id: "bore" } }, facts(20), {
      ...options, requiredEvidence: ["inspection"],
    })).toMatchObject({ status: "unresolved", reason: "evidence-missing" });
  });

  it("does not treat inherited facts as present", () => {
    const inherited = Object.create(facts(20));
    expect(evaluatePredicate(range(), inherited, options)).toMatchObject({ reason: "fact-missing" });
  });

  it.each([
    ["ready", "ready", "satisfied", "within-bounds"],
    ["ready", "busy", "contradicted", "value-mismatch"],
    [2, 2, "satisfied", "within-bounds"],
    [2, 3, "contradicted", "value-mismatch"],
    [true, true, "satisfied", "within-bounds"],
    [true, false, "contradicted", "value-mismatch"],
    [2, "2", "unresolved", "value-type-mismatch"],
    [false, 0, "unresolved", "value-type-mismatch"],
  ] as const)("equals compares %s with %s", (left, right, status, reason) => {
    const predicate = equals(value(left), value(right));
    const result = evaluatePredicate(predicate, {}, options);
    expect(result).toMatchObject({ status, reason, factKeys: [] });
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
  });

  it("equals supports fact/fact and literal/fact values without coercion", () => {
    const known = { "fact:left": { value: false }, "fact:right": { value: false } };
    expect(evaluatePredicate(equals(ref("left"), ref("right")), known, options).status).toBe("satisfied");
    expect(evaluatePredicate(equals(value(false), ref("right")), known, options).status).toBe("satisfied");
    expect(evaluatePredicate(equals(ref("left"), ref("missing")), known, options).reason).toBe("fact-missing");
    expect(evaluatePredicate(equals(ref(), value(20)), facts(20), options).reason).toBe("invalid-fact");
  });

  it.each([
    { kind: "has-type", subject: { kind: "fact", id: "bore" }, semanticType: "length" },
    { kind: "has-state", subject: { kind: "fact", id: "bore" }, state: "ready" },
    { kind: "authorized", subject: { kind: "fact", id: "bore" }, action: "inspect", authorityRequirementRef: "owner" },
  ])("leaves $kind unsupported", (predicate) => {
    const result = evaluatePredicate(predicate, {}, options);
    expect(result).toMatchObject({ status: "unresolved", reason: "predicate-kind-unsupported", factKeys: [] });
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
  });

  it.each([
    null, undefined, [], {}, { kind: "unknown" }, { kind: "nope" }, { ...range(), extra: true },
    { ...comparison("lt"), operator: "eq" },
    { ...range(), minimum: literal(Infinity) }, { ...range(), maximum: literal(20, "unknown") },
    { ...range(), value: ref("") },
  ])("contains malformed predicates without throwing: %j", (predicate) => {
    const result = evaluatePredicate(predicate, facts(20), options);
    expect(result).toMatchObject({ status: "unresolved", reason: "invalid-predicate", factKeys: [] });
    expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
  });

  it.each([
    undefined, null, {}, { quantity: { value: NaN, unit: "mm" } },
    { quantity: { value: Infinity, unit: "mm" } }, { quantity: { value: "20", unit: "mm" } },
    { quantity: { value: 20, unit: "inch" } }, { quantity: { value: 20, unit: "mm", uncertainty: -1 } },
    { quantity: { value: 20, unit: "mm", uncertainty: Infinity } },
    { quantity: { value: 20, unit: "mm", extra: 1 } },
    { quantity: { value: 20, unit: "mm" }, value: null },
    { quantity: { value: 20, unit: "mm" }, evidence: "inspection" },
    { quantity: { value: 20, unit: "mm" }, extra: true },
  ])("contains malformed facts without throwing: %j", (fact) => {
    expect(evaluatePredicate(range(), { "fact:bore": fact }, options))
      .toMatchObject({ status: "unresolved", reason: "invalid-fact" });
  });

  it.each([null, undefined, [], "bad"])("contains invalid facts maps: %j", (known) => {
    expect(evaluatePredicate(range(), known, options))
      .toMatchObject({ status: "unresolved", reason: "invalid-fact" });
  });

  it("requires repeatAllowed with no runtime default", () => {
    for (const badOptions of [undefined, null, {}, { repeatAllowed: "true" }, { repeatAllowed: true, requiredEvidence: [1] }]) {
      expect(evaluatePredicate(range(), facts(20), badOptions as EligibilityOptions))
        .toMatchObject({ status: "unresolved", reason: "invalid-predicate", factKeys: predicateFactKeys(range()) });
    }
  });

  it("contains cyclic, accessor and proxy inputs without running accessors", () => {
    const cycle: Record<string, unknown> = { kind: "exists" };
    cycle.subject = cycle;
    let reads = 0;
    const accessor = Object.defineProperty({}, "kind", { get() { reads++; throw new Error("read"); } });
    const proxy = new Proxy({}, { ownKeys() { throw new Error("keys"); } });
    for (const predicate of [cycle, accessor, proxy]) {
      const result = evaluatePredicate(predicate, {}, options);
      expect(result).toMatchObject({ reason: "invalid-predicate", factKeys: [] });
      expect(predicateFactKeys(predicate)).toEqual(result.factKeys);
    }
    const invalidFact = Object.defineProperty({}, "quantity", { get() { reads++; throw new Error("read"); } });
    expect(evaluatePredicate(range(), { "fact:bore": invalidFact }, options).reason).toBe("invalid-fact");
    expect(reads).toBe(0);
  });

  it("returns input-order results and aggregates contradicted before unresolved", () => {
    const pass = range();
    const unresolved = { ...range(), value: ref("surface-finish") };
    const contradicted = comparison("gt", 100);
    const known = facts(20.02, 0.01);
    const mixed = evaluateEligibility([pass, unresolved], known, options);
    expect(mixed.status).toBe("unresolved");
    expect(mixed.results.map((result) => result.status)).toEqual(["satisfied", "unresolved"]);
    const rejected = evaluateEligibility([pass, contradicted, unresolved], known, options);
    expect(rejected.status).toBe("contradicted");
    expect(rejected.results.map((result) => result.status)).toEqual(["satisfied", "contradicted", "unresolved"]);
    expect(rejected.results.map((result) => result.snapshot.predicate)).toEqual([pass, contradicted, unresolved]);
    expect(evaluateEligibility([pass], known, options).status).toBe("satisfied");
    expect(evaluateEligibility([], known, options)).toEqual({ status: "satisfied", results: [] });
  });

  it("contains invalid predicate lists without throwing", () => {
    expect(evaluateEligibility(null as unknown as Predicate[], {}, options))
      .toMatchObject({ status: "unresolved", results: [{ reason: "invalid-predicate" }] });
  });

  it("snapshots exact base-unit integers with one shared denominator", () => {
    const result = evaluatePredicate(range(), facts(20.04, 0.01), options);
    expect(result.snapshot.operands).toEqual([
      { role: "value", unit: "m", value: "2004", low: "2003", high: "2005", denominator: "100000" },
      { role: "minimum", unit: "m", value: "1995", low: "1995", high: "1995", denominator: "100000" },
      { role: "maximum", unit: "m", value: "2005", low: "2005", high: "2005", denominator: "100000" },
    ]);
  });

  it("retains exact nonterminating rationals in snapshots", () => {
    const result = evaluatePredicate({
      kind: "comparison", operator: "lte", left: literal(1, "km/h"), right: literal(1, "m/s"),
    }, {}, options);
    expect(result.snapshot.operands).toEqual([
      { role: "left", unit: "m/s", value: "5", low: "5", high: "5", denominator: "18" },
      { role: "right", unit: "m/s", value: "18", low: "18", high: "18", denominator: "18" },
    ]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("copies the predicate deeply and never mutates any input", () => {
    const predicate = range();
    const known = facts(20.04, 0.01);
    const settings = { ...options, requiredEvidence: [] as string[] };
    const before = structuredClone({ predicate, known, settings });
    const result = evaluatePredicate(predicate, known, settings);
    expect(result.snapshot.predicate).toEqual(predicate);
    expect(result.snapshot.predicate).not.toBe(predicate);
    expect((result.snapshot.predicate as Extract<Predicate, { kind: "within-range" }>).value)
      .not.toBe((predicate as Extract<Predicate, { kind: "within-range" }>).value);
    expect({ predicate, known, settings }).toEqual(before);
    (result.snapshot.predicate as Extract<Predicate, { kind: "within-range" }>).minimum = literal(-100);
    expect({ predicate, known, settings }).toEqual(before);
  });

  it("accepts deeply frozen inputs", () => {
    function freeze<T>(input: T): T {
      if (input !== null && typeof input === "object") {
        Object.values(input).forEach(freeze);
        Object.freeze(input);
      }
      return input;
    }
    const predicate = freeze(range());
    expect(evaluatePredicate(predicate, freeze(facts(20.04, 0.01)), freeze(options)).status).toBe("satisfied");
  });

  it("exports exactly the frozen stable reason code vocabulary", () => {
    expect(Object.isFrozen(REASON_CODES)).toBe(true);
    expect(REASON_CODES).toEqual([
      "within-bounds", "outside-bounds", "uncertainty-overlaps-bound",
      "uncertainty-overlaps-bound-no-repeat", "unit-incompatible", "fact-missing", "evidence-missing",
      "value-mismatch", "value-type-mismatch", "invalid-predicate", "invalid-fact", "invalid-range",
      "bound-uncertainty-unsupported", "predicate-kind-unsupported",
    ]);
    const evaluations = [
      evaluatePredicate(range(), facts(20), options),
      evaluatePredicate(range(), facts(25), options),
      evaluatePredicate(range(), facts(20.04, 0.02), options),
      evaluatePredicate(range(), facts(20.04, 0.02), { repeatAllowed: false }),
      evaluatePredicate(range(), facts(20, 0, "kg"), options),
      evaluatePredicate(range(), {}, options),
      evaluatePredicate(range(), facts(20), { ...options, requiredEvidence: ["inspection"] }),
      evaluatePredicate(equals(value(1), value(2)), {}, options),
      evaluatePredicate(equals(value(1), value("1")), {}, options),
      evaluatePredicate(null, {}, options),
      evaluatePredicate(range(), { "fact:bore": {} }, options),
      evaluatePredicate({ ...range(), minimum: literal(30) }, facts(20), options),
      evaluatePredicate({ ...comparison("lt"), right: literal(21, "mm", 1) }, facts(20), options),
      evaluatePredicate({ kind: "has-state", subject: { kind: "fact", id: "bore" }, state: "ready" }, {}, options),
    ];
    expect(new Set(evaluations.map((result) => result.reason))).toEqual(new Set(REASON_CODES));
    evaluations.forEach((result) => expect(REASON_CODES).toContain(result.reason));
  });
});
