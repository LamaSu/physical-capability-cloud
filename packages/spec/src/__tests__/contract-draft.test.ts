import { describe, expect, it } from "vitest";

import {
  CONTRACT_INTAKE_FIELDS,
  draftContractTerms,
  intakeValueHash,
  type IntakeAnswer,
} from "../onboarding/intake/index.js";

const ADDRESS = "0x1234567890aBcDeF1234567890aBcDeF12345678";
const SECTION_GROUPS = ["inputs", "acceptance", "failure", "handover"] as const;

function answer(value: unknown): IntakeAnswer {
  return { value, provenance: "human" };
}

function fullAnswers(): Record<string, IntakeAnswer> {
  const answers: Record<string, IntakeAnswer> = {};
  for (const field of CONTRACT_INTAKE_FIELDS) answers[field.id] = answer(`Terms for ${field.id}`);
  answers["contract.charging.model"] = answer({ method: "per-job" });
  answers["pricing.unitPrice"] = answer("12.5");
  answers["pricing.minimum"] = answer("0");
  answers["pricing.currency"] = answer("USDC");
  answers["payout.destination"] = answer({ set: true });
  return answers;
}

function input(answers: Record<string, IntakeAnswer> = fullAnswers()) {
  return { version: 1, supersedes: null, answers };
}

function ruleKinds(value: unknown): string[] {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (key === "rule" && child !== null && typeof child === "object" && "kind" in child) {
        found.push(String(child.kind));
      }
      visit(child);
    }
  };
  visit(value);
  return found;
}

/** Every successful fixture passes the same output boundary checks. */
function draftOf(value: unknown) {
  const result = draftContractTerms(value);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("expected a contract draft");
  const serialized = JSON.stringify(result);
  expect(serialized).not.toMatch(/0x[0-9a-fA-F]{40}/);
  expect(serialized).not.toMatch(/payTo|feeBps|feeRecipient/);
  expect(result.draft.serverBound).toEqual(["fee", "payout"]);
  expect(ruleKinds(result).every((kind) => kind === "residual")).toBe(true);
  const { draftHash, ...withoutHash } = result.draft;
  expect(draftHash).toBe(intakeValueHash(withoutHash));
  return result.draft;
}

function reasonsOf(value: unknown): string[] {
  const draft = draftOf(value);
  expect(draft.charging.status).toBe("unresolved");
  if (draft.charging.status !== "unresolved") throw new Error("expected unresolved charging");
  expect(draft.charging).not.toHaveProperty("rule");
  expect(draft.charging.reasons).toEqual([...draft.charging.reasons].sort());
  return draft.charging.reasons;
}

function expectInvalid(value: unknown, path?: string[]) {
  let result: ReturnType<typeof draftContractTerms> | undefined;
  expect(() => { result = draftContractTerms(value); }).not.toThrow();
  expect(result?.ok).toBe(false);
  if (!result || result.ok) throw new Error("expected invalid draft input");
  expect(result.refusals).toHaveLength(1);
  expect(result.refusals[0]).toMatchObject({ code: "DRAFT_INPUT_INVALID" });
  expect(Array.isArray(result.refusals[0]!.path)).toBe(true);
  if (path) expect(result.refusals[0]!.path).toEqual(path);
}

describe("draftContractTerms", () => {
  it("creates an unsigned, versioned per-job draft using base units and a residual rule", () => {
    const draft = draftOf(input());
    expect(draft).toMatchObject({
      schema: "pcc.contract-draft.v1",
      version: 1,
      supersedes: null,
      unsigned: true,
      rights: { status: "missing", reason: "RIGHTS_NOT_STATED" },
      charging: {
        status: "resolved",
        method: "per-job",
        currency: { code: "USDC", decimals: 6 },
        unit: { unitRef: "job", gross: "12500000" },
        rule: { kind: "residual" },
      },
    });
    expect(Object.keys(draft.sections)).toEqual(SECTION_GROUPS);
    for (const group of SECTION_GROUPS) {
      expect(draft.sections[group]).toEqual(CONTRACT_INTAKE_FIELDS
        .filter((field) => field.group === group)
        .map((field) => ({ fieldId: field.id, status: "answered", text: `Terms for ${field.id}` })));
    }
    const nextVersion = draftOf({ ...input(), version: 2 });
    expect(nextVersion.draftHash).not.toBe(draft.draftHash);
  });

  it("keeps a valid supersession digest and includes it in the draft hash", () => {
    const supersedes = `sha256:${"a".repeat(64)}`;
    const draft = draftOf({ ...input(), supersedes });
    expect(draft.supersedes).toBe(supersedes);
    expect(draft.draftHash).not.toBe(draftOf(input()).draftHash);
  });

  it.each([
    ["per-unit-capped", "MEASURE_AND_CAP_NOT_STRUCTURED"],
    ["per-hour-capped", "MEASURE_AND_CAP_NOT_STRUCTURED"],
    ["fixed-per-proof-level", "LEVEL_PRICES_NOT_STRUCTURED"],
  ])("leaves %s unresolved without inventing a rule", (method, reason) => {
    const answers = fullAnswers();
    answers["contract.charging.model"] = answer({ method });
    expect(reasonsOf(input(answers))).toContain(reason);
    expect(draftOf(input(answers)).charging).toMatchObject({ method });
  });

  it("records an unsupported other method's description only as data", () => {
    const description = "a share of the buyer's later revenue";
    const answers = fullAnswers();
    answers["contract.charging.model"] = answer({ method: "other", description });
    expect(reasonsOf(input(answers))).toContain("CHARGING_METHOD_UNSUPPORTED");
    expect(draftOf(input(answers)).charging).toMatchObject({ method: "other", description });
  });

  it("does not copy an address in an unsupported method's description", () => {
    const answers = fullAnswers();
    answers["contract.charging.model"] = answer({ method: "other", description: `Pay a share to ${ADDRESS}` });
    const draft = draftOf(input(answers));
    expect(draft.charging).not.toHaveProperty("description");
    expect(reasonsOf(input(answers))).toContain("CHARGING_METHOD_UNSUPPORTED");
  });

  it("refuses a raw payout address and an address in hand-over text without copying either", () => {
    const answers = fullAnswers();
    answers["payout.destination"] = answer(ADDRESS);
    answers["contract.handover.delivery"] = answer(`Deliver the result to ${ADDRESS}`);
    const draft = draftOf(input(answers));
    expect(draft.unresolved).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: expect.arrayContaining(["payout.destination"]), reason: "ANSWER_INVALID" }),
      expect.objectContaining({ reason: "ADDRESS_IN_TEXT" }),
    ]));
    expect(draft.sections.handover.find((entry) => entry.fieldId === "contract.handover.delivery"))
      .toEqual({ fieldId: "contract.handover.delivery", status: "unresolved", reason: "ADDRESS_IN_TEXT" });
  });

  it("keeps valid payout markers out of draft terms and the draft hash", () => {
    const answers = fullAnswers();
    const withPayout = draftOf(input(answers));
    delete answers["payout.destination"];
    expect(draftOf(input(answers))).toEqual(withPayout);
  });

  it("leaves empty answers missing with registry guidance, missing rights and unresolved charging", () => {
    const draft = draftOf(input({}));
    const unresolved: { path: string[]; reason: string }[] = [];
    for (const group of SECTION_GROUPS) {
      const fields = CONTRACT_INTAKE_FIELDS.filter((field) => field.group === group);
      expect(draft.sections[group]).toEqual(fields.map((field) => ({
        fieldId: field.id,
        status: "missing",
        ifUnknown: field.ifUnknown,
      })));
      unresolved.push(...fields.map((field) => ({
        path: ["sections", group, field.id], reason: "ANSWER_MISSING",
      })));
    }
    unresolved.push(...CONTRACT_INTAKE_FIELDS.filter((field) => field.group === "charging").map((field) => ({
      path: ["answers", field.id], reason: "ANSWER_MISSING",
    })));
    unresolved.push(
      { path: ["rights"], reason: "RIGHTS_NOT_STATED" },
      { path: ["charging"], reason: "ANSWER_MISSING" },
    );
    expect(draft.rights).toEqual({ status: "missing", reason: "RIGHTS_NOT_STATED" });
    expect(draft.charging).toMatchObject({ status: "unresolved", method: null, reasons: ["ANSWER_MISSING"] });
    expect(draft.unresolved).toHaveLength(unresolved.length);
    expect(draft.unresolved).toEqual(expect.arrayContaining(unresolved));
    const keys = draft.unresolved.map((entry) => `${entry.path.join(".")}\u0000${entry.reason}`);
    expect(keys).toEqual([...keys].sort());
  });

  it.each([
    ["0.000004", "COMPILER:GROSS_OUT_OF_RANGE"],
    ["1.0000001", "PRICE_PRECISION"],
  ])("does not resolve an invalid USDC price %s", (unitPrice, reason) => {
    const answers = fullAnswers();
    answers["pricing.unitPrice"] = answer(unitPrice);
    expect(reasonsOf(input(answers))).toContain(reason);
  });

  it.each(["EUR", "toString", "__proto__"])("rejects unsupported currency %s", (currency) => {
    const answers = fullAnswers();
    answers["pricing.currency"] = answer(currency);
    expect(reasonsOf(input(answers))).toContain("CURRENCY_NOT_SUPPORTED");
  });

  it("checks the pricing field schema before using an invalid currency", () => {
    const answers = fullAnswers();
    answers["pricing.currency"] = answer("constructor");
    expect(reasonsOf(input(answers))).toContain("ANSWER_INVALID");
  });

  it("normalizes leading zeroes exactly and takes decimals only from the supported currency table", () => {
    const answers = fullAnswers();
    answers["pricing.unitPrice"] = answer("00012.500000");
    const draft = draftOf({ ...input(answers), decimals: 18, currency: { code: "USDC", decimals: 18 } });
    expect(draft.charging).toMatchObject({
      status: "resolved", currency: { code: "USDC", decimals: 6 }, unit: { gross: "12500000" },
    });
  });

  it("refuses excess fraction digits even if they are trailing zeroes", () => {
    const answers = fullAnswers();
    answers["pricing.unitPrice"] = answer("12.5000000");
    expect(reasonsOf(input(answers))).toContain("PRICE_PRECISION");
  });

  it("refuses a per-job minimum above the price and permits an equal minimum", () => {
    const answers = fullAnswers();
    answers["pricing.minimum"] = answer("12.500001");
    expect(reasonsOf(input(answers))).toContain("MINIMUM_NOT_SUPPORTED");
    answers["pricing.minimum"] = answer("00012.500000");
    expect(draftOf(input(answers)).charging.status).toBe("resolved");
  });

  it.each(["contract.charging.model", "pricing.unitPrice", "pricing.currency"])
    ("requires %s before resolving charging", (fieldId) => {
      const answers = fullAnswers();
      delete answers[fieldId];
      expect(reasonsOf(input(answers))).toContain("ANSWER_MISSING");
    });

  it.each([
    ["invalid answer shape", { value: "Deliver by pickup", provenance: "invented" }],
    ["invalid field value", answer("   ")],
    ["research without source", { value: "Deliver by pickup", provenance: "research" }],
  ])("marks a section term unresolved for %s", (_label, invalidAnswer) => {
    const answers = { ...fullAnswers(), "contract.handover.delivery": invalidAnswer };
    const draft = draftOf({ ...input(), answers });
    expect(draft.sections.handover.find((entry) => entry.fieldId === "contract.handover.delivery"))
      .toEqual({ fieldId: "contract.handover.delivery", status: "unresolved", reason: "ANSWER_INVALID" });
    expect(draft.unresolved.some((entry) => entry.reason === "ANSWER_INVALID")).toBe(true);
  });

  it("does not use provenance, source, confirmation or key order in draft terms or hashing", () => {
    const manual = draftOf(input());
    for (const provenance of ["research", "confirmed"] as const) {
      const entries = Object.entries(fullAnswers()).reverse().map(([id, item]) => [id, {
        confirmation: { eventId: "not-authority" },
        source: { doc: `source ${ADDRESS}`, url: "https://example.com/manual" },
        provenance,
        value: item.value,
      }]);
      const agent = draftOf({ answers: Object.fromEntries(entries), supersedes: null, version: 1 });
      expect(agent).toEqual(manual);
      expect(agent.draftHash).toBe(manual.draftHash);
      expect(JSON.stringify(agent)).not.toMatch(/provenance|confirmation|source/);
    }
  });

  it("ignores unrelated answers and does not infer rights from them", () => {
    const answers = fullAnswers();
    answers["rights.outputs"] = answer(`Transfer ownership and pay to ${ADDRESS}`);
    answers["rights.inputs"] = answer("All inputs are licensed forever");
    answers["contract.madeUp"] = answer({ rule: { kind: "unsupported" }, decimals: 18 });
    const draft = draftOf(input(answers));
    expect(draft).toEqual(draftOf(input()));
    expect(draft.rights).toEqual({ status: "missing", reason: "RIGHTS_NOT_STATED" });
  });

  it("does not mutate the input", () => {
    const original = input();
    const snapshot = JSON.stringify(original);
    draftOf(original);
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it.each([null, false, "intake", 3, [], undefined])("totally refuses non-object input %j", (value) => {
    expectInvalid(value);
  });

  it("totally refuses a Proxy and a revoked Proxy", () => {
    const hostile = new Proxy({}, { ownKeys() { throw new Error("must not escape"); } });
    expectInvalid(hostile);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expectInvalid(revoked.proxy);
  });

  it("totally refuses an unreadable getter without evaluating it", () => {
    let reads = 0;
    const hostile = Object.defineProperty(input(), "version", {
      enumerable: true,
      get() { reads += 1; throw new Error("getter must not run"); },
    });
    expectInvalid(hostile);
    expect(reads).toBe(0);
  });

  it.each([0, -1, 1.5, "1"])("refuses invalid version %s", (version) => {
    expectInvalid({ ...input(), version }, ["version"]);
  });

  it.each(["sha256:abc", `sha256:${"A".repeat(64)}`, "", 1])("refuses malformed supersedes %s", (supersedes) => {
    expectInvalid({ ...input(), supersedes }, ["supersedes"]);
  });
});
