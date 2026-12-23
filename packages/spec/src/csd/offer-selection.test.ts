import { describe, expect, it } from "vitest";
import type { Predicate } from "./composition.js";
import type { PredicateFacts } from "./predicate-eligibility.js";
import { selectEligibleOffers } from "./offer-selection.js";

const asOf = "2026-12-23T12:34:56Z";
const ref = (id = "bore") => ({ kind: "ref" as const, ref: { kind: "fact" as const, id } });
const literal = (value: number, unit = "mm", uncertainty?: number) => ({
  kind: "literal" as const,
  quantity: { value, unit, ...(uncertainty === undefined ? {} : { uncertainty }) },
});
const range = (): Predicate => ({
  kind: "within-range", value: ref(), minimum: literal(19.95), maximum: literal(20.05),
});
const clearance = (): Predicate => ({
  kind: "comparison", operator: "gte", left: ref("clearance"), right: literal(1),
});
const exists = (id: string): Predicate => ({ kind: "exists", subject: { kind: "fact", id } });
const request = () => ({ id: "bore-request", version: 1, predicates: [range()], repeatAllowed: true });
const facts = (value: number, uncertainty = 0.01, unit = "mm"): PredicateFacts => ({
  "fact:bore": { quantity: literal(value, unit, uncertainty).quantity },
});
const offer = (offerId: string, value = 20.02, uncertainty = 0.01, unit = "mm") => ({
  offerId, facts: facts(value, uncertainty, unit),
});
const boreOffers = () => [
  offer("inside", 20.02), offer("boundary", 20.04),
  offer("overlap", 20.04, 0.02), offer("outside-private-id", 20.09),
];
function success(input: unknown) {
  const output = selectEligibleOffers(input);
  expect(output.ok).toBe(true);
  if (!output.ok) throw new Error(`selection failed: ${output.reason}`);
  return output;
}
function freeze<T>(input: T): T {
  if (input !== null && typeof input === "object") {
    Object.values(input).forEach(freeze);
    Object.freeze(input);
  }
  return input;
}

describe("offer selection", () => {
  it("selects complete bore intervals and permits repeat-measurement gaps", () => {
    const output = success({ request: request(), offers: boreOffers(), asOf });
    expect(output.eligible.map(({ offerId }) => offerId)).toEqual(["boundary", "inside"]);
    expect(output.unresolved).toEqual([{
      offerId: "overlap",
      gaps: [{ predicateIndex: 0, factKeys: ["fact:bore"], reason: "uncertainty-overlaps-bound", remedy: "repeat-measurement" }],
    }]);
    expect(output.excludedCount).toBe(1);
    expect(output.eligible[0].results).toEqual([{
      status: "satisfied", reason: "within-bounds", factKeys: ["fact:bore"],
      snapshot: {
        predicate: range(),
        operands: [
          { role: "value", unit: "m", value: "2004", low: "2003", high: "2005", denominator: "100000" },
          { role: "minimum", unit: "m", value: "1995", low: "1995", high: "1995", denominator: "100000" },
          { role: "maximum", unit: "m", value: "2005", low: "2005", high: "2005", denominator: "100000" },
        ],
      },
    }]);
  });

  it("excludes overlapping intervals when the request disallows repeats", () => {
    const output = success({ request: { ...request(), repeatAllowed: false }, offers: boreOffers(), asOf });
    expect(output.eligible.map(({ offerId }) => offerId)).toEqual(["boundary", "inside"]);
    expect(output.unresolved).toEqual([]);
    expect(output.excludedCount).toBe(2);
  });

  it("converts compatible units and reports incompatible units as gaps", () => {
    const output = success({ request: request(), offers: [
      offer("metres", 0.02004, 0.00001, "m"), offer("mass", 20.04, 0.01, "kg"),
    ], asOf });
    expect(output.eligible.map(({ offerId }) => offerId)).toEqual(["metres"]);
    expect(output.unresolved).toEqual([{
      offerId: "mass", gaps: [{ predicateIndex: 0, factKeys: ["fact:bore"], reason: "unit-incompatible" }],
    }]);
    expect(output.excludedCount).toBe(0);
  });

  it("uses the buyer's evidence requirement for every offer", () => {
    const output = success({
      request: { ...request(), requiredEvidence: ["independent-inspection"] },
      offers: [offer("missing-inspection"), {
        offerId: "inspected",
        facts: { "fact:bore": { ...facts(20.02)["fact:bore"], evidence: ["independent-inspection"] } },
      }], asOf,
    });
    expect(output.eligible.map(({ offerId }) => offerId)).toEqual(["inspected"]);
    expect(output.unresolved).toEqual([{
      offerId: "missing-inspection", gaps: [{
        predicateIndex: 0, factKeys: ["fact:bore"], reason: "evidence-missing", missingEvidence: ["independent-inspection"],
      }],
    }]);
    expect(output.excludedCount).toBe(0);
  });

  it("applies a new request version's added predicate to a formerly eligible offer", () => {
    const original = request();
    const offers = [offer("formerly-eligible")];
    expect(success({ request: original, offers, asOf }).eligible).toHaveLength(1);
    const updated = { ...original, version: 2, predicates: [range(), clearance()] };
    const output = success({ request: updated, offers, asOf });
    expect(output.eligible).toEqual([]);
    expect(output.unresolved).toEqual([{
      offerId: "formerly-eligible", gaps: [{ predicateIndex: 1, factKeys: ["fact:clearance"], reason: "fact-missing" }],
    }]);
    expect(output.request).toEqual(updated);
    expect(output.request.version).toBe(2);
    expect(output.request.predicates).toHaveLength(2);
  });

  it("requires all predicates and preserves every eligible predicate result", () => {
    const predicates = [range(), clearance()];
    const output = success({ request: { ...request(), predicates }, offers: [
      { ...offer("complete"), facts: { ...facts(20.02), "fact:clearance": { quantity: { value: 1, unit: "mm" } } } },
      { ...offer("failed-clearance"), facts: { ...facts(20.02), "fact:clearance": { quantity: { value: 0.9, unit: "mm" } } } },
    ], asOf });
    expect(output.eligible.map(({ offerId }) => offerId)).toEqual(["complete"]);
    expect(output.eligible[0].results.map(({ status }) => status)).toEqual(["satisfied", "satisfied"]);
    expect(output.eligible[0].results.map(({ factKeys }) => factKeys)).toEqual([["fact:bore"], ["fact:clearance"]]);
    expect(output.eligible[0].results.map(({ snapshot }) => snapshot.predicate)).toEqual(predicates);
    expect(output.unresolved).toEqual([]);
    expect(output.excludedCount).toBe(1);
  });

  it("keeps a later contradiction decisive after an earlier unresolved predicate", () => {
    const output = success({
      request: { ...request(), predicates: [clearance(), range()] },
      offers: [offer("contradicted-after-missing-fact", 20.09)], asOf,
    });
    expect(output.eligible).toEqual([]);
    expect(output.unresolved).toEqual([]);
    expect(output.excludedCount).toBe(1);
  });

  it("reports all unsatisfied predicates as ordered gaps and omits satisfied predicates", () => {
    const incompatibleRange = { ...range(), maximum: literal(20.05, "kg") };
    const output = success({
      request: { ...request(), predicates: [range(), clearance(), exists("present"), incompatibleRange] },
      offers: [{ offerId: "several-gaps", facts: { ...facts(20.04, 0.02), "fact:present": {} } }], asOf,
    });
    expect(output.eligible).toEqual([]);
    expect(output.unresolved).toEqual([{
      offerId: "several-gaps", gaps: [
        { predicateIndex: 0, factKeys: ["fact:bore"], reason: "uncertainty-overlaps-bound", remedy: "repeat-measurement" },
        { predicateIndex: 1, factKeys: ["fact:clearance"], reason: "fact-missing" },
        { predicateIndex: 3, factKeys: ["fact:bore"], reason: "unit-incompatible" },
      ],
    }]);
  });

  it("checks required evidence on every referenced predicate", () => {
    const output = success({
      request: { ...request(), predicates: [range(), clearance()], requiredEvidence: ["inspection"] },
      offers: [{ offerId: "partly-inspected", facts: {
        "fact:bore": { ...facts(20.02)["fact:bore"], evidence: ["inspection"] },
        "fact:clearance": { quantity: { value: 2, unit: "mm" } },
      } }], asOf,
    });
    expect(output.eligible).toEqual([]);
    expect(output.unresolved).toEqual([{
      offerId: "partly-inspected",
      gaps: [{ predicateIndex: 1, factKeys: ["fact:clearance"], reason: "evidence-missing", missingEvidence: ["inspection"] }],
    }]);
  });

  it("returns identical output after offers are shuffled", () => {
    const offers = boreOffers();
    const input = { request: request(), offers, asOf };
    expect(selectEligibleOffers({ ...input, offers: [offers[2], offers[0], offers[3], offers[1]] }))
      .toEqual(selectEligibleOffers(input));
  });

  it("sorts eligible and unresolved identifiers by UTF-16 code units", () => {
    const ids = ["\uE000", "ä", "\uDC00", "a", "😀", "Z", "\uD800"];
    const expected = ["Z", "a", "ä", "\uD800", "😀", "\uDC00", "\uE000"];
    const eligible = success({ request: request(), offers: ids.map((id) => offer(id)), asOf });
    expect(eligible.eligible.map(({ offerId }) => offerId)).toEqual(expected);
    const unresolved = success({ request: request(), offers: ids.map((offerId) => ({ offerId, facts: {} })), asOf });
    expect(unresolved.unresolved.map(({ offerId }) => offerId)).toEqual(expected);
  });

  it("rejects commercial or unknown offer fields", () => {
    for (const field of ["price", "rank", "score", "extra"]) {
      expect(selectEligibleOffers({ request: request(), offers: [{ ...offer("a"), [field]: 1 }], asOf }), field)
        .toEqual({ ok: false, reason: "invalid-offers" });
    }
  });

  it("rejects duplicate offer identifiers before selecting", () => {
    expect(selectEligibleOffers({ request: request(), offers: [offer("same"), offer("same", 20.09)], asOf }))
      .toEqual({ ok: false, reason: "duplicate-offer-id" });
  });

  it("rejects missing repeat permission, empty predicates and invalid request fields", () => {
    const { repeatAllowed: _repeatAllowed, ...withoutRepeat } = request();
    const invalid = [
      withoutRepeat, { ...request(), predicates: [] }, { ...request(), repeatAllowed: "true" },
      { ...request(), id: "" }, { ...request(), version: 0 }, { ...request(), version: 1.5 },
      { ...request(), predicates: [{ kind: "unknown" }] }, { ...request(), requiredEvidence: [1] },
      { ...request(), price: 10 },
    ];
    for (const buyerRequest of invalid) {
      expect(selectEligibleOffers({ request: buyerRequest, offers: [], asOf }))
        .toEqual({ ok: false, reason: "invalid-request" });
    }
  });

  it("contains malformed envelopes and asOf values without throwing", () => {
    const invalid = [null, undefined, [], "input", {},
      { request: request(), offers: [] },
      { request: request(), offers: [], asOf: "" },
      { request: request(), offers: [], asOf: 123 },
    ];
    for (const input of invalid) {
      expect(selectEligibleOffers(input)).toEqual({ ok: false, reason: "invalid-request" });
    }
  });

  it("rejects malformed offer lists, entries, identifiers and facts containers", () => {
    const invalid = [undefined, null, {}, [null], ["offer"], [{}],
      [{ offerId: "", facts: {} }], [{ offerId: 1, facts: {} }],
      [{ offerId: "a", facts: null }], [{ offerId: "a", facts: [] }],
      [{ offerId: "a", facts: "facts" }],
    ];
    for (const offers of invalid) {
      expect(selectEligibleOffers({ request: request(), offers, asOf }))
        .toEqual({ ok: false, reason: "invalid-offers" });
    }
  });

  it("accepts empty offers and echoes any nonempty asOf exactly", () => {
    const opaqueAsOf = "  buyer-supplied checkpoint  ";
    const buyerRequest = request();
    expect(selectEligibleOffers({ request: buyerRequest, offers: [], asOf: opaqueAsOf })).toEqual({
      ok: true, request: buyerRequest, asOf: opaqueAsOf, eligible: [], unresolved: [], excludedCount: 0,
    });
  });

  it("discloses neither contradicted identities nor offer values in gaps", () => {
    const output = success({ request: request(), offers: boreOffers(), asOf });
    expect(JSON.stringify(output)).not.toContain("outside-private-id");
    const allowedGapKeys = ["predicateIndex", "factKeys", "reason", "missingEvidence", "remedy"];
    for (const entry of output.unresolved) {
      expect(Object.keys(entry).sort()).toEqual(["gaps", "offerId"]);
      for (const gap of entry.gaps) {
        expect(Object.keys(gap).every((key) => allowedGapKeys.includes(key))).toBe(true);
        expect(gap).not.toHaveProperty("snapshot");
        expect(gap).not.toHaveProperty("value");
      }
    }
  });

  it("names every referenced fact in an unresolved predicate's gap", () => {
    const predicate: Predicate = {
      kind: "comparison", operator: "gte", left: ref("a"), right: ref("b"),
    };
    const output = success({
      request: { ...request(), predicates: [predicate] },
      offers: [{ offerId: "missing-right", facts: { "fact:a": { quantity: { value: 1, unit: "mm" } } } }], asOf,
    });
    expect(output.unresolved).toEqual([{
      offerId: "missing-right",
      gaps: [{ predicateIndex: 0, factKeys: ["fact:a", "fact:b"], reason: "fact-missing" }],
    }]);
  });

  it("keeps contradicted offer data private beside an unresolved offer", () => {
    const predicate: Predicate = {
      kind: "equals", left: ref("material"), right: { kind: "literal", value: "paper-A4" },
    };
    const output = success({
      request: { ...request(), predicates: [predicate] },
      offers: [
        { offerId: "contradicted-private-id", facts: {
          "fact:material": { value: "polyester-film" },
          "fact:private-key": { value: "private-offer-value" },
        } },
        { offerId: "unresolved", facts: {} },
      ], asOf,
    });
    expect(output.eligible).toEqual([]);
    expect(output.unresolved).toEqual([{
      offerId: "unresolved",
      gaps: [{ predicateIndex: 0, factKeys: ["fact:material"], reason: "fact-missing" }],
    }]);
    expect(output.excludedCount).toBe(1);
    const serialized = JSON.stringify(output);
    for (const privateDetail of [
      "contradicted-private-id", "polyester-film", "fact:private-key", "private-offer-value", "value-mismatch",
    ]) expect(serialized).not.toContain(privateDetail);
  });

  it("gives every gap its own mutable fact key array", () => {
    const input = {
      request: request(), offers: [{ offerId: "a", facts: {} }, { offerId: "b", facts: {} }], asOf,
    };
    const output = success(input);
    const firstKeys = output.unresolved[0].gaps[0].factKeys;
    const secondKeys = output.unresolved[1].gaps[0].factKeys;
    expect(firstKeys).not.toBe(secondKeys);
    firstKeys.push("fact:changed");
    expect(secondKeys).toEqual(["fact:bore"]);
    expect(success(input).unresolved[0].gaps[0].factKeys).toEqual(["fact:bore"]);
  });

  it("accepts deeply frozen input without changing any input data", () => {
    const input = freeze({ request: request(), offers: boreOffers(), asOf });
    const before = structuredClone(input);
    const output = success(input);
    expect(output.eligible).toHaveLength(2);
    expect(input).toEqual(before);
    expect(Object.isFrozen(input.request.predicates[0])).toBe(true);
    expect(Object.isFrozen(input.offers[0].facts["fact:bore"].quantity)).toBe(true);
  });

  it("deeply copies the response request and isolates eligible snapshots", () => {
    const input = { request: { ...request(), requiredEvidence: [] as string[] }, offers: [offer("a")], asOf };
    const before = structuredClone(input);
    const output = success(input);
    expect(output.request).toEqual(input.request);
    expect(output.request).not.toBe(input.request);
    expect(output.request.predicates).not.toBe(input.request.predicates);
    expect(output.request.predicates[0]).not.toBe(input.request.predicates[0]);
    expect(output.request.requiredEvidence).not.toBe(input.request.requiredEvidence);
    expect(output.eligible[0].results[0].snapshot.predicate).not.toBe(input.request.predicates[0]);
    output.request.predicates.push(clearance());
    output.request.requiredEvidence!.push("changed");
    (output.eligible[0].results[0].snapshot.predicate as Extract<Predicate, { kind: "within-range" }>).minimum = literal(-100);
    expect(input).toEqual(before);
    expect(output.request.predicates[0]).toEqual(range());
  });

  it("rejects cyclic request, offer and envelope data without throwing", () => {
    const cyclicPredicate: Record<string, unknown> = { kind: "exists" };
    cyclicPredicate.subject = cyclicPredicate;
    expect(selectEligibleOffers({ request: { ...request(), predicates: [cyclicPredicate] }, offers: [], asOf }))
      .toEqual({ ok: false, reason: "invalid-request" });
    const cyclicFacts: Record<string, unknown> = {};
    cyclicFacts["fact:bore"] = cyclicFacts;
    expect(selectEligibleOffers({ request: request(), offers: [{ offerId: "a", facts: cyclicFacts }], asOf }))
      .toEqual({ ok: false, reason: "invalid-offers" });
    const cyclicInput: Record<string, unknown> = { request: request(), offers: [], asOf };
    cyclicInput.self = cyclicInput;
    expect(selectEligibleOffers(cyclicInput).ok).toBe(false);
  });

  it("rejects accessors at every input layer without running them", () => {
    let reads = 0;
    const accessor = (object: object, key: string) => Object.defineProperty(object, key, {
      enumerable: true,
      get() { reads++; throw new Error("accessor must not run"); },
    });
    const inputs = [
      accessor({ request: request(), offers: [], asOf }, "asOf"),
      { request: accessor(request(), "id"), offers: [], asOf },
      { request: { ...request(), predicates: [accessor(range(), "value")] }, offers: [], asOf },
      { request: request(), offers: [accessor(offer("a"), "offerId")], asOf },
      { request: request(), offers: [{ offerId: "a", facts: accessor({}, "fact:bore") }], asOf },
      { request: request(), offers: [{ offerId: "a", facts: { "fact:bore": accessor({}, "quantity") } }], asOf },
    ];
    for (const input of inputs) expect(selectEligibleOffers(input).ok).toBe(false);
    expect(reads).toBe(0);
  });

  it("rejects custom prototypes, symbols, functions and throwing proxies as non-data", () => {
    const invalidFacts = [
      Object.create({ inherited: true }), { "fact:unused": Symbol("value") },
      { "fact:unused": () => {} }, Object.assign({}, { [Symbol("key")]: 1 }),
      new Proxy({}, { ownKeys() { throw new Error("keys unavailable"); } }),
    ];
    for (const known of invalidFacts) {
      expect(selectEligibleOffers({ request: request(), offers: [{ offerId: "a", facts: known }], asOf }))
        .toEqual({ ok: false, reason: "invalid-offers" });
    }
    expect(selectEligibleOffers({ request: Object.create(request()), offers: [], asOf }).ok).toBe(false);
  });

  it("accepts shared acyclic references and null-prototype plain data", () => {
    const sharedPredicate = range();
    const known = Object.assign(Object.create(null), facts(20.02));
    const output = success({
      request: { ...request(), predicates: [sharedPredicate, sharedPredicate] },
      offers: [{ offerId: "b", facts: known }, { offerId: "a", facts: known }], asOf,
    });
    expect(output.eligible.map(({ offerId }) => offerId)).toEqual(["a", "b"]);
    expect(output.eligible.every(({ results }) => results.length === 2)).toBe(true);
    expect(output.unresolved).toEqual([]);
    expect(output.excludedCount).toBe(0);
  });

  it("copies non-enumerable plain data but rejects hidden extra keys and accessors", () => {
    const buyerRequest = Object.defineProperty(request(), "requiredEvidence", { value: undefined });
    const known = Object.defineProperty({}, "fact:bore", { value: facts(20.02)["fact:bore"] });
    const output = success({ request: buyerRequest, offers: [{ offerId: "a", facts: known }], asOf });
    expect(output.eligible).toHaveLength(1);
    expect(output.request).toEqual(buyerRequest);
    expect(Object.hasOwn(output.request, "requiredEvidence")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(output.request, "requiredEvidence")?.enumerable).toBe(false);
    expect(selectEligibleOffers({
      request: Object.defineProperty(request(), "extra", { value: 1 }), offers: [], asOf,
    })).toEqual({ ok: false, reason: "invalid-request" });
    expect(selectEligibleOffers({
      request: request(), offers: [Object.defineProperty(offer("a"), "price", { value: 10 })], asOf,
    })).toEqual({ ok: false, reason: "invalid-offers" });
    let reads = 0;
    const accessorFacts = Object.defineProperty(facts(20.02), "unused", { get() { reads++; return 1; } });
    expect(selectEligibleOffers({ request: request(), offers: [{ offerId: "a", facts: accessorFacts }], asOf }))
      .toEqual({ ok: false, reason: "invalid-offers" });
    expect(reads).toBe(0);
  });
});
