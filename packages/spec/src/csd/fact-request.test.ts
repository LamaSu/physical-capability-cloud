import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalize } from "../util/canonical.js";
import type { Predicate } from "./composition.js";
import {
  evaluateEligibility,
  type EligibilityOptions,
  type PredicateFacts,
} from "./predicate-eligibility.js";
import {
  FactAnswerSchema,
  FactRequestSchema,
  attachAnswer,
  createFactRequest,
  rerunQualification,
  type FactRequest,
  type RecordedFactAnswer,
} from "./fact-request.js";

const NOW = "2026-01-01T12:00:00.000Z";
const DEADLINE = "2026-01-01T12:10:00.000Z";
const OBSERVED = "2026-01-01T11:59:00.000Z";
const options: EligibilityOptions = { repeatAllowed: true };
const ref = (id: string, kind: "fact" | "asset" | "node-output" = "fact") =>
  ({ kind: "ref" as const, ref: { kind, id } });
const literal = (value: number) => ({ kind: "literal" as const, quantity: { value, unit: "mm" } });
const bore = (): Predicate => ({
  kind: "within-range", value: ref("bore"), minimum: literal(19.95), maximum: literal(20.05),
});
const second = (): Predicate => ({
  kind: "equals", left: ref("ready"), right: { kind: "literal", value: true },
});
const predicates = (): Predicate[] => [bore(), second()];
const knownFacts = (): PredicateFacts => ({ "fact:ready": { value: true, evidence: ["inspection"] } });
const straddlingFacts = (): PredicateFacts => ({
  ...knownFacts(),
  "fact:bore": { quantity: { value: 20.04, unit: "mm", uncertainty: 0.02 }, evidence: ["inspection"] },
});
const input = (overrides: Record<string, unknown> = {}) => ({
  requestId: "qualification-bore",
  requestRevision: 1,
  predicates: predicates(),
  facts: knownFacts(),
  options,
  predicateIndex: 0,
  unit: "mm",
  acceptedSources: ["measurement"],
  allowedRecipients: ["operator:shop-a", "inspector:independent"],
  maxAgeSeconds: 300,
  deadline: DEADLINE,
  now: NOW,
  ...overrides,
});
const response = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  responder: "operator:shop-a",
  quantity: { value: 20.02, unit: "mm", uncertainty: 0.01 },
  source: "measurement",
  observedAt: OBSERVED,
  evidence: ["inspection"],
  ...overrides,
});
function question(overrides: Record<string, unknown> = {}): FactRequest {
  const result = createFactRequest(input(overrides));
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.factRequest;
}
function attach(
  factRequest: FactRequest,
  answer: unknown = response(),
  priorAnswers: RecordedFactAnswer[] = [],
  now = NOW,
): RecordedFactAnswer[] {
  const result = attachAnswer(factRequest, priorAnswers, answer, now);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.answers;
}
const rerun = (
  factRequest: FactRequest,
  answers: RecordedFactAnswer[] = [],
  overrides: Record<string, unknown> = {},
) => rerunQualification({
  factRequest,
  requestId: "qualification-bore",
  requestRevision: 1,
  predicates: predicates(),
  facts: knownFacts(),
  options,
  answers,
  now: NOW,
  ...overrides,
});
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("private versioned fact requests", () => {
  it("asks privately for the missing bore and leaves qualification unresolved without an answer", () => {
    const factRequest = question();
    expect(factRequest).toMatchObject({
      requestId: "qualification-bore", requestRevision: 1, factKey: "fact:bore", unit: "mm",
      acceptedSources: ["measurement"], allowedRecipients: ["operator:shop-a", "inspector:independent"],
      maxAgeSeconds: 300, deadline: DEADLINE, createdAt: NOW, visibility: "private",
      predicatesDigest: `sha256:${createHash("sha256").update(canonicalize(predicates()), "utf8").digest("hex")}`,
    });
    expect(FactRequestSchema.safeParse(factRequest).success).toBe(true);
    expect(rerun(factRequest)).toMatchObject({
      ok: true, status: "unresolved", answerValid: false,
      results: [{ reason: "fact-missing" }, { status: "satisfied" }],
    });
  });

  it.each(["private", "restricted", "public"] as const)("preserves explicit %s visibility", (visibility) => {
    const factRequest = question({ visibility });
    attach(factRequest);
    rerun(factRequest);
    expect(factRequest.visibility).toBe(visibility);
  });

  it("qualifies a fresh allowed measurement and reuses the unchanged full predicate list", () => {
    const factRequest = question();
    const answers = attach(factRequest);
    expect(answers).toEqual([{ ...response(), qualifying: true }]);
    const result = rerun(factRequest, answers);
    expect(result).toMatchObject({ ok: true, answerValid: true, status: "satisfied" });
    if (!result.ok) throw new Error(result.reason);
    expect({ status: result.status, results: result.results }).toEqual(evaluateEligibility(
      predicates(),
      { ...knownFacts(), "fact:bore": { quantity: response().quantity, evidence: ["inspection"] } },
      options,
    ));
  });

  it("records an out-of-range measurement as a valid answer while contradicting qualification", () => {
    const factRequest = question();
    const answers = attach(factRequest, response({ quantity: { value: 20.09, unit: "mm", uncertainty: 0.01 } }));
    expect(rerun(factRequest, answers)).toMatchObject({
      ok: true, answerValid: true, status: "contradicted", results: [{ reason: "outside-bounds" }, {}],
    });
  });

  it("records an unaccepted source without using it as the missing fact", () => {
    const factRequest = question();
    const answers = attach(factRequest, response({ source: "declaration" }));
    expect(answers[0]).toMatchObject({ source: "declaration", qualifying: false });
    expect(rerun(factRequest, answers)).toMatchObject({
      ok: true, answerValid: false, status: "unresolved", results: [{ reason: "fact-missing" }, {}],
    });
  });

  it.each([
    ["stranger", { responder: "operator:stranger" }, NOW, "recipient-not-allowed"],
    ["deadline", {}, "2026-01-01T12:10:00.001Z", "deadline-passed"],
    ["unit", { quantity: { value: 2.002, unit: "cm", uncertainty: 0.001 } }, NOW, "unit-mismatch"],
    ["zero version", { version: 0 }, NOW, "version-conflict"],
    ["negative version", { version: -1 }, NOW, "version-conflict"],
    ["version", { version: 2 }, NOW, "version-conflict"],
    ["stale", { observedAt: "2026-01-01T11:54:59.999Z" }, NOW, "stale"],
    ["future", { observedAt: "2026-01-01T12:00:00.001Z" }, NOW, "stale"],
  ] as const)("refuses a %s answer with a stable reason", (_name, change, now, reason) => {
    expect(attachAnswer(question(), [], response(change), now)).toEqual({ ok: false, reason });
  });

  it("accepts the exact deadline and exact maximum age boundaries", () => {
    const factRequest = question();
    expect(attachAnswer(factRequest, [], response({ observedAt: "2026-01-01T11:55:00.000Z" }), NOW).ok)
      .toBe(true);
    expect(attachAnswer(factRequest, [], response({ observedAt: DEADLINE }), DEADLINE).ok).toBe(true);
  });

  it("increments answer versions and lets version two supersede version one", () => {
    const factRequest = question();
    const first = attach(factRequest, response({ quantity: { value: 20.09, unit: "mm", uncertainty: 0.01 } }));
    expect(rerun(factRequest, first)).toMatchObject({ status: "contradicted", answerValid: true });
    const answers = attach(factRequest, response({ version: 2 }), first);
    expect(answers.map((answer) => answer.version)).toEqual([1, 2]);
    expect(rerun(factRequest, answers)).toMatchObject({ ok: true, status: "satisfied", answerValid: true });
    expect(attachAnswer(factRequest, answers, response({ version: 2 }), NOW))
      .toEqual({ ok: false, reason: "version-conflict" });
    expect(attachAnswer(factRequest, first, response({ version: 3 }), NOW))
      .toEqual({ ok: false, reason: "version-conflict" });
  });

  it.each([
    { requestId: "different-request" },
    { requestId: "" },
    { requestRevision: 2 },
    { requestRevision: 0 },
    { requestRevision: 1.5 },
    { predicates: [{ kind: "unknown" }] },
    { predicates: [bore()] },
    { predicates: [second(), bore()] },
    { predicates: [{ ...bore(), maximum: literal(20.10) }, second()] },
  ])("refuses a changed request on rerun: %j", (change) => {
    const factRequest = question();
    expect(rerun(factRequest, attach(factRequest), change)).toEqual({ ok: false, reason: "request-changed" });
  });

  it("ignores object key order when committing the unchanged predicates", () => {
    const factRequest = question();
    const reordered: Predicate[] = [{
      maximum: literal(20.05), minimum: literal(19.95), value: ref("bore"), kind: "within-range",
    }, second()];
    expect(rerun(factRequest, attach(factRequest), { predicates: reordered })).toMatchObject({
      ok: true, status: "satisfied", answerValid: true,
    });
  });

  it.each([20.02, 20.09])("refuses an already resolved bore measurement of %s mm", (value) => {
    expect(createFactRequest(input({ facts: {
      ...knownFacts(), "fact:bore": { quantity: { value, unit: "mm", uncertainty: 0.01 } },
    } }))).toEqual({ ok: false, reason: "predicate-not-missing" });
  });

  it("refuses an unresolved predicate whose remedy is a repeat measurement", () => {
    expect(createFactRequest(input({ facts: {
      ...knownFacts(), "fact:bore": { quantity: { value: 20.04, unit: "mm", uncertainty: 0.02 } },
    } }))).toEqual({ ok: false, reason: "predicate-not-missing" });
  });

  it("refuses the same repeat-measurement case when repeatPermitted is false", () => {
    expect(createFactRequest(input({ facts: straddlingFacts(), repeatPermitted: false })))
      .toEqual({ ok: false, reason: "predicate-not-missing" });
  });

  it("asks privately for a repeat of a bound-straddling bore when explicitly permitted", () => {
    const creation = deepFreeze(input({ facts: straddlingFacts(), repeatPermitted: true }));
    const before = structuredClone(creation);
    const result = createFactRequest(creation);
    expect(creation).toEqual(before);
    if (!result.ok) throw new Error(result.reason);
    expect(result.factRequest).toMatchObject({
      factKey: "fact:bore", remedy: "repeat-measurement", visibility: "private",
      predicatesDigest: `sha256:${createHash("sha256").update(canonicalize(predicates()), "utf8").digest("hex")}`,
    });
    expect(result.factRequest.priorObservation).toEqual(straddlingFacts()["fact:bore"]);
    expect(FactRequestSchema.safeParse(result.factRequest).success).toBe(true);
  });

  it("refuses a repeat request when the evaluator options forbid repeats, whatever repeatPermitted says", () => {
    expect(createFactRequest(input({
      facts: straddlingFacts(), options: { repeatAllowed: false }, repeatPermitted: true,
    }))).toEqual({ ok: false, reason: "predicate-not-missing" });
  });

  it.each([20.02, 20.09])("refuses an already resolved %s mm bore even when repeats are permitted", (value) => {
    expect(createFactRequest(input({ repeatPermitted: true, facts: {
      ...knownFacts(), "fact:bore": { quantity: { value, unit: "mm", uncertainty: 0.01 } },
    } }))).toEqual({ ok: false, reason: "predicate-not-missing" });
  });

  it("asks a normal missing-fact question for a missing bore when repeats are permitted", () => {
    const factRequest = question({ repeatPermitted: true });
    expect(factRequest.factKey).toBe("fact:bore");
    expect("remedy" in factRequest).toBe(false);
    expect("priorObservation" in factRequest).toBe(false);
  });

  it("leaves a repeat request unresolved on rerun without an answer", () => {
    const factRequest = question({ facts: straddlingFacts(), repeatPermitted: true });
    expect(rerun(factRequest, [], { facts: straddlingFacts() })).toMatchObject({
      ok: true, status: "unresolved", answerValid: false, results: [{ reason: "uncertainty-overlaps-bound" }, {}],
    });
  });

  it("satisfies qualification with a resolving repeat answer without changing the given facts", () => {
    const factRequest = question({ facts: straddlingFacts(), repeatPermitted: true });
    const answers = attach(factRequest, response({ quantity: { value: 20.02, unit: "mm", uncertainty: 0.01 } }));
    const facts = straddlingFacts();
    expect(rerun(factRequest, answers, { facts })).toMatchObject({
      ok: true, status: "satisfied", answerValid: true,
    });
    expect(facts).toEqual(straddlingFacts());
    expect(facts["fact:bore"].quantity).toEqual({ value: 20.04, unit: "mm", uncertainty: 0.02 });
  });

  it("contradicts qualification with an out-of-range repeat answer", () => {
    const factRequest = question({ facts: straddlingFacts(), repeatPermitted: true });
    const answers = attach(factRequest, response({ quantity: { value: 20.09, unit: "mm", uncertainty: 0.01 } }));
    expect(rerun(factRequest, answers, { facts: straddlingFacts() })).toMatchObject({
      ok: true, answerValid: true, status: "contradicted", results: [{ reason: "outside-bounds" }, {}],
    });
  });

  it("rejects a fact request carrying only one of remedy and priorObservation", () => {
    const factRequest = question({ facts: straddlingFacts(), repeatPermitted: true });
    const { remedy, priorObservation, ...plain } = factRequest;
    expect(FactRequestSchema.safeParse({ ...plain, remedy }).success).toBe(false);
    expect(FactRequestSchema.safeParse({ ...plain, priorObservation }).success).toBe(false);
    expect(FactRequestSchema.safeParse(plain).success).toBe(true);
  });

  it.each(["2026-01-01T11:59:59.999Z", NOW])("refuses a deadline at or before now (%s)", (deadline) => {
    expect(createFactRequest(input({ deadline }))).toEqual({ ok: false, reason: "deadline-passed" });
  });

  it("refuses an out-of-range predicate index", () => {
    expect(createFactRequest(input({ predicateIndex: 2 })))
      .toEqual({ ok: false, reason: "predicate-index-out-of-range" });
  });

  it("rechecks a second unresolved predicate after the bore is answered", () => {
    const factRequest = question({ facts: {} });
    const result = rerun(factRequest, attach(factRequest), { facts: {} });
    expect(result).toMatchObject({
      ok: true, answerValid: true, status: "unresolved",
      results: [{ status: "satisfied" }, { status: "unresolved", reason: "fact-missing" }],
    });
  });

  it("rechecks a second contradicted predicate after the bore is answered", () => {
    const facts = { "fact:ready": { value: false } };
    const factRequest = question({ facts });
    expect(rerun(factRequest, attach(factRequest), { facts })).toMatchObject({
      ok: true, answerValid: true, status: "contradicted",
      results: [{ status: "satisfied" }, { reason: "value-mismatch" }],
    });
  });

  it("asks for the actually missing second referenced operand", () => {
    const changedPredicates: Predicate[] = [{
      kind: "comparison", operator: "lte", left: ref("bore"), right: ref("limit", "node-output"),
    }, second()];
    const facts = { ...knownFacts(), "fact:bore": { quantity: { value: 20, unit: "mm" } } };
    const factRequest = question({ predicates: changedPredicates, facts });
    expect(factRequest.factKey).toBe("node-output:limit");
    const answers = attach(factRequest, response({ quantity: { value: 20.05, unit: "mm" } }));
    expect(rerun(factRequest, answers, { predicates: changedPredicates, facts })).toMatchObject({
      ok: true, status: "satisfied", answerValid: true,
    });
  });

  it("accepts a scalar value answer for an unresolved equality", () => {
    const changedPredicates: Predicate[] = [second(), { kind: "exists", subject: { kind: "asset", id: "bore" } }];
    const facts = { "asset:bore": {} };
    const factRequest = question({ predicates: changedPredicates, facts });
    const answers = attach(factRequest, {
      version: 1, responder: "operator:shop-a", value: true,
      source: "measurement", observedAt: OBSERVED, evidence: ["inspection"],
    });
    expect(rerun(factRequest, answers, { predicates: changedPredicates, facts })).toMatchObject({
      ok: true, status: "satisfied", answerValid: true,
    });
  });

  it("can request missing evidence and inherits the evaluator evidence requirements", () => {
    const facts = {
      ...knownFacts(), "fact:bore": { quantity: { value: 20.09, unit: "mm", uncertainty: 0.01 } },
    };
    const settings = { ...options, requiredEvidence: ["inspection"] };
    const factRequest = question({ facts, options: settings });
    expect(factRequest.requiredEvidence).toEqual(["inspection"]);
    expect(rerun(factRequest, [], { facts, options: settings })).toMatchObject({
      status: "unresolved", answerValid: false, results: [{ reason: "evidence-missing" }, {}],
    });
    const inadequate = attach(factRequest, response({ evidence: [] }));
    expect(inadequate[0].qualifying).toBe(false);
    expect(rerun(factRequest, inadequate, { facts, options: settings })).toMatchObject({
      status: "unresolved", answerValid: false, results: [{ reason: "evidence-missing" }, {}],
    });
    expect(rerun(factRequest, attach(factRequest), { facts, options: settings })).toMatchObject({
      status: "satisfied", answerValid: true,
    });
  });

  it("uses explicit question evidence requirements when supplied", () => {
    const factRequest = question({ requiredEvidence: ["calibration"], options: { ...options, requiredEvidence: ["inspection"] } });
    expect(factRequest.requiredEvidence).toEqual(["calibration"]);
    expect(attach(factRequest)[0].qualifying).toBe(false);
    expect(attach(factRequest, response({ evidence: ["calibration", "inspection"] }))[0].qualifying).toBe(true);
  });

  it("rechecks freshness and validUntil at the supplied rerun time", () => {
    const factRequest = question();
    const answers = attach(factRequest, response({ validUntil: NOW }));
    expect(rerun(factRequest, answers)).toMatchObject({ status: "satisfied", answerValid: true });
    expect(rerun(factRequest, answers, { now: "2026-01-01T12:00:00.001Z" })).toMatchObject({
      status: "unresolved", answerValid: false, results: [{ reason: "fact-missing" }, {}],
    });
    const fresh = attach(factRequest);
    expect(rerun(factRequest, fresh, { now: "2026-01-01T12:04:00.000Z" })).toMatchObject({
      status: "satisfied", answerValid: true,
    });
    expect(rerun(factRequest, fresh, { now: "2026-01-01T12:04:00.001Z" })).toMatchObject({
      status: "unresolved", answerValid: false,
    });
    expect(rerun(factRequest, fresh, { now: "2026-01-01T11:58:59.999Z" })).toMatchObject({
      status: "unresolved", answerValid: false,
    });
  });

  it.each([
    { source: "declaration" },
    { validUntil: "2026-01-01T12:01:00.000Z" },
    { observedAt: "2026-01-01T11:56:00.000Z" },
  ])("chooses the latest still-qualifying fresh answer when a newer answer is unusable: %j", (change) => {
    const factRequest = question();
    const first = attach(factRequest, response({ observedAt: NOW }));
    const answers = attach(factRequest, response({
      version: 2, quantity: { value: 20.09, unit: "mm", uncertainty: 0.01 }, ...change,
    }), first);
    expect(rerun(factRequest, answers, { now: "2026-01-01T12:02:00.000Z" })).toMatchObject({
      ok: true, status: "satisfied", answerValid: true,
    });
  });

  it.each([
    { requestRevision: 0 },
    { requestRevision: 1.5 },
    { unit: "furlong" },
    { acceptedSources: [] },
    { allowedRecipients: [] },
    { allowedRecipients: ["operator:shop-a", "operator:shop-a"] },
    { maxAgeSeconds: 0 },
    { maxAgeSeconds: 0.5 },
    { deadline: "not-a-date" },
    { now: "not-a-date" },
    { options: {} },
    { predicates: [{ kind: "within-range" }] },
  ])("refuses malformed request input: %j", (change) => {
    expect(createFactRequest(input(change))).toEqual({ ok: false, reason: "invalid-request" });
  });

  it.each([
    { version: 1.5 },
    { responder: "" },
    { quantity: { value: Number.NaN, unit: "mm" } },
    { quantity: { value: 20.02, unit: "mm", uncertainty: -0.01 } },
    { quantity: { value: 20.02, unit: "furlong" } },
    { quantity: undefined },
    { value: 20.02 },
    { observedAt: "not-a-date" },
    { validUntil: "not-a-date" },
    { evidence: [42] },
  ])("refuses malformed answer input: %j", (change) => {
    const answer = response(change);
    expect(FactAnswerSchema.safeParse(answer).success).toBe(false);
    expect(attachAnswer(question(), [], answer, NOW)).toEqual({ ok: false, reason: "invalid-answer" });
  });

  it("is deterministic, uses the supplied clock, and does not mutate any input", () => {
    const clock = vi.spyOn(Date, "now").mockImplementation(() => { throw new Error("implicit clock used"); });
    try {
      const creation = deepFreeze(input());
      const beforeCreation = structuredClone(creation);
      const first = createFactRequest(creation);
      expect(createFactRequest(creation)).toEqual(first);
      expect(creation).toEqual(beforeCreation);
      if (!first.ok) throw new Error(first.reason);
      const factRequest = deepFreeze(first.factRequest);
      const initial = deepFreeze([] as RecordedFactAnswer[]);
      const answer = deepFreeze(response());
      const beforeAnswer = structuredClone(answer);
      const attachment = attachAnswer(factRequest, initial, answer, NOW);
      expect(attachAnswer(factRequest, initial, answer, NOW)).toEqual(attachment);
      expect(answer).toEqual(beforeAnswer);
      expect(initial).toEqual([]);
      if (!attachment.ok) throw new Error(attachment.reason);
      const rerunInput = deepFreeze({
        factRequest, requestId: creation.requestId, requestRevision: creation.requestRevision,
        predicates: creation.predicates, facts: creation.facts, options: creation.options,
        answers: attachment.answers, now: NOW,
      });
      const beforeRerun = structuredClone(rerunInput);
      const result = rerunQualification(rerunInput);
      expect(result).toMatchObject({ ok: true, status: "satisfied", answerValid: true });
      expect(rerunQualification(rerunInput)).toEqual(result);
      expect(rerunInput).toEqual(beforeRerun);
      expect(factRequest).toEqual(first.factRequest);
    } finally {
      clock.mockRestore();
    }
  });
});
