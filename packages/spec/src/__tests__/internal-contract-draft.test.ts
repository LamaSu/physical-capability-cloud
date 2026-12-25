import { describe, expect, it, vi } from "vitest";
import { checkContractDraftClosed, draftContractTerms } from "../internal/contract-draft.js";
import {
  CONTRACT_INTAKE_FIELDS,
  type IntakeAnswer,
  type IntakeAuthority,
  type IntakeConfirmationEvent,
  type IntakeRecord,
} from "../onboarding/intake/index.js";
import { intakeValueHash } from "../onboarding/intake/confirmation.js";
import { amountCents } from "../pricing/registered-price.js";

// Two settlement tokens with too few decimals for cents; USDC is unchanged. The
// currency field schema accepts any short code, so it needs no mock.
vi.mock("../csd/accepted-plan-compiler.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../csd/accepted-plan-compiler.js")>();
  return {
    ...actual,
    SETTLEMENT_TOKEN_DECIMALS: Object.freeze({ ...actual.SETTLEMENT_TOKEN_DECIMALS, TOKEN0: 0, TOKEN1: 1 }),
  };
});

type DraftInput = { version: number; supersedes: string | null; intake: IntakeRecord };
type Issue = { path: string; reason: string };
type Section = "inputs" | "acceptance" | "failure" | "handover";
type Body = {
  schema: "pcc.internal.contract-draft.v1";
  version: number;
  supersedes: string | null;
  inputs: Record<string, unknown>;
  acceptance: Record<string, unknown>;
  failure: Record<string, unknown>;
  handover: Record<string, unknown>;
  charging: Record<string, unknown>;
  moneyTermsFrom: ["charging"];
  rights: { status: "missing"; reason: "RIGHTS_NOT_STATED" };
  serverBound: ["fee", "payout"];
  unresolved: Issue[];
};

const SUBJECT = { operatorRef: "operator:test", deviceRef: "device:test", projectRef: "project:test" };
const TERM = "Documented job terms";
const MODEL_FIELD = "contract.charging.model";
const PRICE_FIELDS = [MODEL_FIELD, "pricing.unitPrice", "pricing.minimum", "pricing.currency"] as const;
const QUEUE_FIELD = "contract.inputs.queue";
// The 15 contract text fields: every contract field outside the charging group.
const TEXT_FIELDS: readonly string[] = CONTRACT_INTAKE_FIELDS.filter((field) => field.group !== "charging").map((field) => field.id);
// The charging "other" description runs the same text checks.
const OTHER_FIELD = "other description";
const TEXT_TARGETS = [...TEXT_FIELDS, OTHER_FIELD];
// Statements that look like money or units; confirmed, they are copied as written and never set money.
const STATEMENTS = ["CAD files", "±2%", "Refund 10%", "料金2000円"];
// The ways a value can fail to be confirmed.
const OPEN_CASES = [
  "no confirmation event",
  "event confirmed by another principal",
  "event for another field",
  "confirmed, then one character changed",
  "provenance research",
  "provenance probe",
] as const;

function hash(value: unknown): string {
  const result = intakeValueHash(value);
  if (result === null) throw new Error("fixture must be exact JSON");
  return result;
}

function answer(field: string, value: unknown): IntakeAnswer {
  return { value, provenance: "human", confirmation: { eventId: `event:${field}` } };
}

function input(): DraftInput {
  const answers: Record<string, IntakeAnswer> = {};
  for (const field of CONTRACT_INTAKE_FIELDS) {
    if (field.group !== "charging") answers[field.id] = answer(field.id, TERM);
  }
  answers[MODEL_FIELD] = answer(MODEL_FIELD, { method: "per-job" });
  answers["pricing.unitPrice"] = answer("pricing.unitPrice", "12.5");
  answers["pricing.minimum"] = answer("pricing.minimum", "0");
  answers["pricing.currency"] = answer("pricing.currency", "USDC");
  return { version: 1, supersedes: null, intake: { schema: "pcc.device-intake.v1", answers } };
}

function event(fieldId: string, a: IntakeAnswer): IntakeConfirmationEvent {
  return {
    schema: "pcc.intake-confirmation.v1",
    eventId: a.confirmation!.eventId,
    fieldId,
    valueHash: hash(a.value),
    ...(a.source ? { sourceHash: hash(a.source) } : {}),
    confirmedBy: { principal: SUBJECT.operatorRef, authMethod: "session" },
    subject: { deviceRef: SUBJECT.deviceRef, projectRef: SUBJECT.projectRef },
    sequence: 1,
    confirmedAt: "2026-12-01T00:00:00Z",
    challenge: "authenticated-session-challenge",
    supersededBy: null,
    revoked: false,
  };
}

function authority(data: DraftInput, edit?: (events: Map<string, IntakeConfirmationEvent>) => void): IntakeAuthority {
  const events = new Map<string, IntakeConfirmationEvent>();
  for (const [field, a] of Object.entries(data.intake.answers)) {
    if (a.confirmation) events.set(a.confirmation.eventId, event(field, a));
  }
  edit?.(events);
  return {
    subject: { ...SUBJECT },
    resolveConfirmation: (id) => events.get(id) ?? null,
    payoutDestination: () => { throw new Error("drafts must not read payout destinations"); },
  };
}

function body(): Body {
  return {
    schema: "pcc.internal.contract-draft.v1",
    version: 1,
    supersedes: null,
    inputs: {
      files: { status: "answered", value: TERM },
      preparation: { status: "answered", value: TERM },
      execution: { status: "answered", value: TERM },
      queue: { status: "answered", value: TERM },
      runtime: { status: "answered", value: TERM },
      buyerResponsibilities: { status: "answered", value: TERM },
    },
    acceptance: {
      criteria: { status: "answered", value: TERM },
      reviewProcess: { status: "answered", value: TERM },
    },
    failure: {
      retry: { status: "answered", value: TERM },
      refund: { status: "answered", value: TERM },
      partialPayment: { status: "answered", value: TERM },
      spoiledMaterial: { status: "answered", value: TERM },
    },
    handover: {
      outputs: { status: "answered", value: TERM },
      delivery: { status: "answered", value: TERM },
      responsibility: { status: "answered", value: TERM },
    },
    charging: { status: "previewed", method: "per-job", currency: { code: "USDC", decimals: 6 }, gross: "12500000", minimum: "0" },
    moneyTermsFrom: ["charging"],
    rights: { status: "missing", reason: "RIGHTS_NOT_STATED" },
    serverBound: ["fee", "payout"],
    unresolved: [{ path: "rights", reason: "RIGHTS_NOT_STATED" }],
  };
}

function sorted(issues: Issue[]): Issue[] {
  return issues.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0);
}

function entry(expected: Body, field: string, value: unknown): void {
  const [section, name] = sectionPath(field);
  expected[section][name] = value;
}

function unresolved(expected: Body, field: string, reason: string): void {
  entry(expected, field, { status: "unresolved", reason });
  expected.unresolved = sorted([...expected.unresolved, { path: field, reason }]);
}

function chargingFailure(expected: Body, reason: string, fields: readonly string[]): void {
  expected.charging = { status: "unresolved", reason };
  expected.unresolved = sorted([...expected.unresolved, ...fields.map((path) => ({ path, reason }))]);
}

function expectDraft(data: unknown, expected: Body, auth?: IntakeAuthority) {
  const draft = { ...expected, draftHash: hash(expected) };
  expect(draftContractTerms(data, auth)).toEqual({ ok: true, draft });
  return draft;
}

function sectionPath(field: string): [Section, string] {
  const [, section, name] = field.split(".") as [string, Section, string];
  return [section, name];
}

function rehash<T extends { draftHash: string }>(draft: T): T {
  const { draftHash: _old, ...edited } = draft;
  draft.draftHash = hash(edited);
  return draft;
}

function textCase(target: string, value: string) {
  const data = input();
  const expected = body();
  if (target === OTHER_FIELD) {
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method: "other", description: value });
  } else {
    data.intake.answers[target] = answer(target, value);
  }
  return { data, expected, auth: authority(data) };
}

function expectAnswered(target: string, value: string) {
  const { data, expected, auth } = textCase(target, value);
  if (target === OTHER_FIELD) {
    chargingFailure(expected, "CHARGING_METHOD_UNSUPPORTED", [MODEL_FIELD]);
    expected.charging.description = value;
  } else entry(expected, target, { status: "answered", value });
  const draft = expectDraft(data, expected, auth);
  expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: sorted([
    ...(target === OTHER_FIELD ? [{ path: "charging", reason: "CHARGING_NOT_PREVIEWED" }] : []),
    ...expected.unresolved,
  ]) });
  return draft;
}

function expectRefused(target: string, value: string, reason: string) {
  const { data, expected, auth } = textCase(target, value);
  if (target === OTHER_FIELD) chargingFailure(expected, reason, [MODEL_FIELD]);
  else unresolved(expected, target, reason);
  const draft = expectDraft(data, expected, auth);
  expect(JSON.stringify(draft)).not.toContain(JSON.stringify(value).slice(1, -1));
  if (target !== OTHER_FIELD) {
    // The gate never takes the refused text, even with a recomputed hash.
    const forged = body();
    entry(forged, target, { status: "answered", value });
    expect(checkContractDraftClosed({ ...forged, draftHash: hash(forged) }, data, auth)).toEqual({
      ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }],
    });
  }
  return draft;
}

function hasOwnKey(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** An input whose `field` stays unconfirmed in the way `kind` names, and its authority. */
function openCase(field: string, kind: typeof OPEN_CASES[number]): { data: DraftInput; auth: IntakeAuthority } {
  const data = input();
  const id = (): string => data.intake.answers[field]!.confirmation!.eventId;
  switch (kind) {
    case "no confirmation event":
      return { data, auth: authority(data, (events) => { events.delete(id()); }) };
    case "event confirmed by another principal":
      return { data, auth: authority(data, (events) => {
        events.set(id(), { ...events.get(id())!, confirmedBy: { principal: "operator:other", authMethod: "session" } });
      }) };
    case "event for another field": {
      const other = field === "contract.inputs.files" ? "contract.inputs.preparation" : "contract.inputs.files";
      return { data, auth: authority(data, (events) => { events.set(id(), { ...events.get(id())!, fieldId: other }); }) };
    }
    case "confirmed, then one character changed": {
      // A one-character edit of the per-job model is no model at all, so the model starts from a confirmed 'other' description.
      if (field === MODEL_FIELD) data.intake.answers[field] = answer(field, { method: "other", description: TERM });
      const auth = authority(data);
      const changed: Record<string, unknown> = {
        [MODEL_FIELD]: { method: "other", description: `${TERM.slice(0, -1)}z` },
        "pricing.unitPrice": "12.6", "pricing.minimum": "1", "pricing.currency": "USDD",
      };
      data.intake.answers[field]!.value = hasOwnKey(changed, field) ? changed[field] : `${TERM.slice(0, -1)}z`;
      return { data, auth };
    }
    case "provenance research":
      data.intake.answers[field] = { ...data.intake.answers[field]!, provenance: "research", source: { doc: "machine-manual" } };
      return { data, auth: authority(data) };
    case "provenance probe":
      data.intake.answers[field] = { ...data.intake.answers[field]!, provenance: "probe" };
      return { data, auth: authority(data) };
  }
}

/** The draft `openCase` must give: the text entry, or charging, unresolved as NOT_CONFIRMED. */
function openExpected(field: string): Body {
  const expected = body();
  if (TEXT_FIELDS.includes(field)) unresolved(expected, field, "NOT_CONFIRMED");
  else chargingFailure(expected, "NOT_CONFIRMED", [field]);
  return expected;
}

/** The members that carry money, serialized; byte-compared against a draft built without the statement. */
function moneyMembers(draft: { charging: unknown; moneyTermsFrom: unknown; serverBound: unknown }): string {
  return JSON.stringify({ charging: draft.charging, moneyTermsFrom: draft.moneyTermsFrom, serverBound: draft.serverBound });
}

describe("internal unsigned contract draft", () => {
  it("copies the confirmed terms and exact price without any answer metadata or authority action", () => {
    const data = input();
    data.intake.answers["contract.inputs.files"]!.source = { doc: "operator-manual", section: "inputs" };
    const auth = authority(data);
    const payout = vi.spyOn(auth, "payoutDestination");
    const before = JSON.stringify(data);
    const draft = expectDraft(data, body(), auth);
    expect(JSON.stringify(data)).toBe(before);
    expect(payout).not.toHaveBeenCalled();
    const json = JSON.stringify(draft);
    for (const metadata of ["provenance", "confirmation", "source", "operator-manual", "event:", SUBJECT.operatorRef]) expect(json).not.toContain(metadata);
    expect(Object.keys(draft).sort()).toEqual([
      "acceptance", "charging", "draftHash", "failure", "handover", "inputs", "moneyTermsFrom", "rights", "schema", "serverBound", "supersedes", "unresolved", "version",
    ]);
  });

  it("is the private schema pcc.internal.contract-draft.v1, never pcc.contract-draft.v1", () => {
    const data = input();
    const auth = authority(data);
    const draft = expectDraft(data, body(), auth);
    expect(draft.schema).toBe("pcc.internal.contract-draft.v1");
    expect(draft.schema).not.toBe("pcc.contract-draft.v1");
    expect(JSON.stringify(draft)).not.toContain('"pcc.contract-draft.v1"');
    // The gate refuses a draft relabelled with the public-looking name, even with its hash recomputed.
    const relabelled = rehash({ ...draft, schema: "pcc.contract-draft.v1" });
    expect(checkContractDraftClosed(relabelled, data, auth)).toEqual({ ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] });
  });

  for (const target of TEXT_TARGETS) {
    describe(target, () => {
      it.each(["\u200b", "\u202e", "\u0000", "\u000b", "\u001b", "\u007f", "\u0085"])("refuses a control or format character as ANSWER_INVALID before the secret scan: %j", (character) => {
        expectRefused(target, `private key: 0x${"a".repeat(64)} $20${character}`, "ANSWER_INVALID");
      });

      it.each(["\ud800", "\udfff", "\udc00\ud800"])("refuses text that is not well-formed UTF-16 as ANSWER_INVALID: %j", (surrogate) => {
        expectRefused(target, `Lone ${surrogate} surrogate`, "ANSWER_INVALID");
      });

      it("keeps tab, LF, CR and a well-formed surrogate pair", () => {
        expectAnswered(target, "Terms\twith\nline\rbreaks \u{1F4E6}");
      });

      it.each([false, true])("normalizes before refusing and omitting secret text (fullwidth: %s)", (fullwidth) => {
        const secret = `private key: 0x${"a".repeat(64)}`;
        const value = fullwidth ? secret.replace(/[!-~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0)) : secret;
        expectRefused(target, value, "SECRET_IN_TEXT");
      });

      it("rejects a million code units as ANSWER_INVALID before scanning text", () => {
        const value = `${"1% ".repeat(333_333)}1`;
        expect(value.length).toBe(1_000_000);
        expectRefused(target, value, "ANSWER_INVALID");
      });

      it("keeps 2000 code units and refuses 2001, in draft and closure within one second", () => {
        const start = performance.now();
        const value = `${"1% ".repeat(666)}xx`;
        expect(value.length).toBe(2000);
        expectAnswered(target, value);
        expectRefused(target, `${value}x`, "ANSWER_INVALID");
        expect(performance.now() - start).toBeLessThan(1000);
      });
    });
  }

  it("uses the registry's exact missing-answer policy and sorts unresolved paths by code unit", () => {
    const data = input();
    const expected = body();
    for (const field of ["contract.inputs.files", "contract.failure.retry", "contract.acceptance.criteria"]) {
      delete data.intake.answers[field];
      entry(expected, field, { status: "missing", ifUnknown: CONTRACT_INTAKE_FIELDS.find((f) => f.id === field)!.ifUnknown });
      expected.unresolved.push({ path: field, reason: "MISSING_ANSWER" });
    }
    expected.unresolved = sorted(expected.unresolved);
    expectDraft(data, expected, authority(data));
  });

  it("preserves every registry missing policy when no selected answer exists", () => {
    const data = input();
    data.intake.answers = {};
    const expected = body();
    for (const field of CONTRACT_INTAKE_FIELDS) {
      if (field.group === "charging") continue;
      entry(expected, field.id, { status: "missing", ifUnknown: field.ifUnknown });
      expected.unresolved.push({ path: field.id, reason: "MISSING_ANSWER" });
    }
    chargingFailure(expected, "MISSING_ANSWER", PRICE_FIELDS);
    expectDraft(data, expected, authority(data));
  });

  it.each([42, "", "   ", { value: "object" }])("keeps malformed field values unresolved: %j", (value) => {
    const data = input();
    data.intake.answers["contract.inputs.files"] = answer("contract.inputs.files", value);
    const expected = body();
    unresolved(expected, "contract.inputs.files", "ANSWER_INVALID");
    expectDraft(data, expected, authority(data));
  });

  it.each([
    ["null", null],
    ["array", []],
    ["text", TERM],
    ["empty object", {}],
    ["missing provenance", { value: TERM }],
    ["unknown provenance", { value: TERM, provenance: "invented" }],
    ["extra member", { value: TERM, provenance: "human", unexpected: true }],
    ["invalid confirmation", { value: TERM, provenance: "human", confirmation: { eventId: 1 } }],
    ["invalid source", { value: TERM, provenance: "human", source: { doc: "" } }],
  ])("keeps a malformed %s answer envelope unresolved", (_label, envelope) => {
    const data = input();
    const auth = authority(data);
    data.intake.answers["contract.inputs.files"] = envelope as IntakeAnswer;
    const expected = body();
    unresolved(expected, "contract.inputs.files", "ANSWER_INVALID");
    expectDraft(data, expected, auth);
  });

  it("requires confirmation for class C terms", () => {
    const data = input();
    data.intake.answers["contract.acceptance.criteria"] = { value: TERM, provenance: "human" };
    const expected = body();
    unresolved(expected, "contract.acceptance.criteria", "NOT_CONFIRMED");
    expectDraft(data, expected, authority(data));
  });

  it("keeps researched input files unresolved until confirmed", () => {
    const data = input();
    data.intake.answers["contract.inputs.files"] = { value: TERM, provenance: "research", source: { doc: "machine-manual" } };
    const expected = body();
    unresolved(expected, "contract.inputs.files", "NOT_CONFIRMED");
    expectDraft(data, expected, authority(data));
  });

  for (const field of CONTRACT_INTAKE_FIELDS.filter((field) => field.group !== "charging")) {
    it.each(["research", "probe", "human"] as const)(`requires confirmation for ${field.class} field ${field.id} with %s provenance`, (provenance) => {
      const data = input();
      const auth = authority(data);
      data.intake.answers[field.id] = { value: TERM, provenance, ...(provenance === "research" ? { source: { doc: "machine-manual" } } : {}) };
      const expected = body();
      unresolved(expected, field.id, "NOT_CONFIRMED");
      expectDraft(data, expected, auth);
    });
  }

  it("omits an unconfirmed researched queue price and carries NOT_CONFIRMED into the closure gate", () => {
    const value = "Rush slot: USD 2k";
    const data = input();
    data.intake.answers[QUEUE_FIELD] = { value, provenance: "research", source: { doc: "machine-manual" } };
    const expected = body();
    unresolved(expected, QUEUE_FIELD, "NOT_CONFIRMED");
    const auth = authority(data);
    const draft = expectDraft(data, expected, auth);
    expect(draft.inputs.queue).toEqual({ status: "unresolved", reason: "NOT_CONFIRMED" });
    expect(draft.unresolved).toContainEqual({ path: QUEUE_FIELD, reason: "NOT_CONFIRMED" });
    expect(JSON.stringify(draft)).not.toContain(value);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: [
      { path: QUEUE_FIELD, reason: "NOT_CONFIRMED" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ] });
  });

  for (const field of ["pricing.unitPrice", "pricing.minimum"] as const) {
    it.each([
      ["12.5", "12500000"],
      ["12.50", "12500000"],
      ["9999999999999.99", "9999999999999990000"],
    ])(`previews registered-price shape ${field} %s as exact base units %s`, (price, amount) => {
      const data = input();
      data.intake.answers[field] = answer(field, price);
      if (field === "pricing.minimum") data.intake.answers["pricing.unitPrice"] = answer("pricing.unitPrice", price);
      const expected = body();
      expected.charging.gross = amount;
      if (field === "pricing.minimum") expected.charging.minimum = amount;
      const auth = authority(data);
      const draft = expectDraft(data, expected, auth);
      expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: expected.unresolved });
    });

    it.each([
      "12.500", "12.5000000", "00012.50", "00012.500000", "0.000005", "12.345", "0.000001", "0.000004",
      "340282366920938463463374607431768.211455", "00012345678901234", "12345678901234.000",
      "12.", ".5", "+12.50", "1e2", " 12.50", "12.50 ", "-12.50", "12.50\n",
    ])(`refuses malformed registered-price shape in ${field}: %j`, (price) => {
      const data = input();
      data.intake.answers[field] = answer(field, price);
      const expected = body();
      chargingFailure(expected, "PRICE_PRECISION", [field]);
      const auth = authority(data);
      const draft = expectDraft(data, expected, auth);
      const reasons = sorted([{ path: "charging", reason: "CHARGING_NOT_PREVIEWED" }, ...expected.unresolved]);
      expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons });
      const legacy = body();
      if (field === "pricing.minimum" && (price.startsWith("12") || price.startsWith("00012"))) {
        legacy.charging.minimum = "12500000";
      }
      expect(checkContractDraftClosed({ ...legacy, draftHash: hash(legacy) }, data, auth)).toEqual({
        ok: false, reasons: sorted([...reasons, { path: "draftHash", reason: "DRAFT_NOT_REBUILT" }]),
      });
    });

    it.each(["10000000000000", "12345678901234", "12345678901234.50"])(`refuses more than 13 whole digits in ${field}: %s`, (price) => {
      const data = input();
      data.intake.answers[field] = answer(field, price);
      const expected = body();
      chargingFailure(expected, field === "pricing.unitPrice" ? "GROSS_OUT_OF_RANGE" : "MINIMUM_NOT_SUPPORTED", [field]);
      const auth = authority(data);
      const draft = expectDraft(data, expected, auth);
      const reasons = sorted([{ path: "charging", reason: "CHARGING_NOT_PREVIEWED" }, ...expected.unresolved]);
      expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons });
      const legacy = body();
      expect(checkContractDraftClosed({ ...legacy, draftHash: hash(legacy) }, data, auth)).toEqual({
        ok: false, reasons: sorted([...reasons, { path: "draftHash", reason: "DRAFT_NOT_REBUILT" }]),
      });
    });
  }

  it("refuses a confirmed long price as PRICE_PRECISION within one second", () => {
    const data = input();
    const price = `1.${"0".repeat(200_000)}1`;
    data.intake.answers["pricing.unitPrice"] = answer("pricing.unitPrice", price);
    const expected = body();
    chargingFailure(expected, "PRICE_PRECISION", ["pricing.unitPrice"]);
    const auth = authority(data);
    const start = performance.now();
    const draft = expectDraft(data, expected, auth);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: sorted([
      { path: "charging", reason: "CHARGING_NOT_PREVIEWED" }, ...expected.unresolved,
    ]) });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(draft.charging).toEqual({ status: "unresolved", reason: "PRICE_PRECISION" });
  });

  it("never previews zero gross even with a zero minimum", () => {
    const data = input();
    data.intake.answers["pricing.unitPrice"] = answer("pricing.unitPrice", "0");
    data.intake.answers["pricing.minimum"] = answer("pricing.minimum", "0");
    const expected = body();
    chargingFailure(expected, "GROSS_OUT_OF_RANGE", ["pricing.unitPrice"]);
    const draft = expectDraft(data, expected, authority(data));
    expect(draft.charging.status).toBe("unresolved");
  });

  it("refuses a minimum higher than the price", () => {
    const data = input();
    data.intake.answers["pricing.minimum"] = answer("pricing.minimum", "12.51");
    const expected = body();
    chargingFailure(expected, "MINIMUM_NOT_SUPPORTED", ["pricing.minimum"]);
    expectDraft(data, expected, authority(data));
  });

  it("previews an equal minimum exactly", () => {
    const data = input();
    data.intake.answers["pricing.minimum"] = answer("pricing.minimum", "12.50");
    const expected = body();
    expected.charging.minimum = "12500000";
    expectDraft(data, expected, authority(data));
  });

  it.each([["TOKEN0", 0], ["TOKEN1", 1]] as const)("refuses settlement token %s with %i decimals as CURRENCY_NOT_SUPPORTED without throwing", (code, decimals) => {
    const data = input();
    data.intake.answers["pricing.currency"] = answer("pricing.currency", code);
    const expected = body();
    chargingFailure(expected, "CURRENCY_NOT_SUPPORTED", ["pricing.currency"]);
    const auth = authority(data);
    const draft = expectDraft(data, expected, auth);
    const reasons = sorted([{ path: "charging", reason: "CHARGING_NOT_PREVIEWED" }, ...expected.unresolved]);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons });
    // The closure gate never accepts a preview in a token with fewer than two decimals.
    const forged = body();
    forged.charging = { status: "previewed", method: "per-job", currency: { code, decimals }, gross: "1250", minimum: "0" };
    expect(checkContractDraftClosed({ ...forged, draftHash: hash(forged) }, data, auth)).toEqual({
      ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }],
    });
  });

  it("relies on amountCents anchoring the whole string: a final line break is not an amount", () => {
    expect(amountCents("12.50")).toBe(1250n);
    expect(amountCents("12.50\n")).toBeNull();
  });

  it.each(["EUR", "toString", "__proto__"])("refuses unsupported or inherited currency key %s", (currency) => {
    const data = input();
    data.intake.answers["pricing.currency"] = answer("pricing.currency", currency);
    const expected = body();
    chargingFailure(expected, "CURRENCY_NOT_SUPPORTED", ["pricing.currency"]);
    expectDraft(data, expected, authority(data));
  });

  for (const field of PRICE_FIELDS) {
    describe(`confirmation of ${field}`, () => {
      it.each(["research", "probe"] as const)("does not accept %s provenance even with a matching store event", (provenance) => {
        const data = input();
        data.intake.answers[field]!.provenance = provenance;
        if (provenance === "research") data.intake.answers[field]!.source = { doc: "price-research" };
        const expected = body();
        chargingFailure(expected, "NOT_CONFIRMED", [field]);
        expectDraft(data, expected, authority(data));
      });

      it.each([
        ["value hash", { valueHash: hash("another value") }],
        ["field", { fieldId: "a.different.field" }],
        ["subject", { subject: { deviceRef: "device:other", projectRef: SUBJECT.projectRef } }],
        ["operator", { confirmedBy: { principal: "operator:other", authMethod: "session" } }],
        ["project", { subject: { deviceRef: SUBJECT.deviceRef, projectRef: "project:other" } }],
        ["revoked", { revoked: true }],
        ["superseded", { supersededBy: "later-event" }],
      ] as const)("refuses an event with a wrong %s", (_label, patch) => {
        const data = input();
        const auth = authority(data, (events) => {
          const id = data.intake.answers[field]!.confirmation!.eventId;
          events.set(id, { ...events.get(id)!, ...patch } as IntakeConfirmationEvent);
        });
        const expected = body();
        chargingFailure(expected, "NOT_CONFIRMED", [field]);
        expectDraft(data, expected, auth);
      });
    });
  }

  it("never previews any human terms without an authority", () => {
    const data = input();
    const expected = body();
    for (const field of CONTRACT_INTAKE_FIELDS) {
      if (field.group !== "charging") unresolved(expected, field.id, "NOT_CONFIRMED");
    }
    chargingFailure(expected, "NOT_CONFIRMED", PRICE_FIELDS);
    expectDraft(data, expected);
  });

  for (const [field, reason] of [
    ["contract.charging.proofLevelTerms", "LEVEL_PRICES_NOT_STRUCTURED"],
    ["contract.charging.measurementAndCap", "MEASURE_AND_CAP_NOT_STRUCTURED"],
  ] as const) {
    it.each(["research", "confirmed"] as const)(`keeps present ${field} unresolved with %s provenance`, (provenance) => {
      const data = input();
      for (const id of PRICE_FIELDS) data.intake.answers[id]!.provenance = "confirmed";
      data.intake.answers["pricing.unitPrice"]!.value = "100";
      data.intake.answers["pricing.minimum"]!.value = "100";
      const value = "Level 3 proof adds 40 USDC";
      data.intake.answers[field] = {
        ...answer(field, value), provenance,
        ...(provenance === "research" ? { source: { doc: "machine-manual" } } : {}),
      };
      const expected = body();
      chargingFailure(expected, reason, [field]);
      const auth = authority(data);
      const draft = expectDraft(data, expected, auth);
      expect(draft.unresolved).toContainEqual({ path: field, reason });
      expect(JSON.stringify(draft)).not.toContain(value);
      expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: sorted([
        { path: "charging", reason: "CHARGING_NOT_PREVIEWED" }, ...expected.unresolved,
      ]) });
    });

    it.each([null, {}, { value: "", provenance: "probe" }])(`refuses ${field} whenever the field is present: %j`, (raw) => {
      const data = input();
      data.intake.answers[field] = raw as IntakeAnswer;
      const expected = body();
      chargingFailure(expected, reason, [field]);
      expectDraft(data, expected, authority(input()));
    });
  }

  it("reports both unstructured charging fields even when the selected model cannot be previewed", () => {
    const data = input();
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method: "per-hour-capped" });
    for (const field of ["contract.charging.measurementAndCap", "contract.charging.proofLevelTerms"]) {
      data.intake.answers[field] = { value: TERM, provenance: "probe" };
    }
    const expected = body();
    chargingFailure(expected, "MEASURE_AND_CAP_NOT_STRUCTURED", ["contract.charging.measurementAndCap"]);
    expected.unresolved = sorted([...expected.unresolved, {
      path: "contract.charging.proofLevelTerms", reason: "LEVEL_PRICES_NOT_STRUCTURED",
    }]);
    expectDraft(data, expected, authority(data));
  });

  it("refuses confirmed per-job notes without retaining or silently dropping their charging terms", () => {
    const data = input();
    const noNotes = expectDraft(data, body(), authority(data));
    const notes = "Rush jobs cost double";
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method: "per-job", notes });
    const expected = body();
    chargingFailure(expected, "CHARGING_NOTES_NOT_STRUCTURED", [MODEL_FIELD]);
    const auth = authority(data);
    const draft = expectDraft(data, expected, auth);
    expect(draft.charging).toEqual({ status: "unresolved", reason: "CHARGING_NOTES_NOT_STRUCTURED" });
    expect(draft.draftHash).not.toBe(noNotes.draftHash);
    expect(JSON.stringify(draft)).not.toContain(notes);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: [
      { path: "charging", reason: "CHARGING_NOT_PREVIEWED" },
      { path: MODEL_FIELD, reason: "CHARGING_NOTES_NOT_STRUCTURED" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ] });
  });

  it.each([
    ["per-unit-capped", "MEASURE_AND_CAP_NOT_STRUCTURED"],
    ["per-hour-capped", "MEASURE_AND_CAP_NOT_STRUCTURED"],
    ["fixed-per-proof-level", "LEVEL_PRICES_NOT_STRUCTURED"],
  ])("keeps %s unresolved without inferring prices or measures", (method, reason) => {
    const data = input();
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method });
    const expected = body();
    chargingFailure(expected, reason, [MODEL_FIELD]);
    expectDraft(data, expected, authority(data));
  });

  it.each([
    ["per-unit-capped", "MEASURE_AND_CAP_NOT_STRUCTURED"],
    ["per-hour-capped", "MEASURE_AND_CAP_NOT_STRUCTURED"],
    ["fixed-per-proof-level", "LEVEL_PRICES_NOT_STRUCTURED"],
  ])("keeps confirmed %s method-specific when every price field is absent", (method, reason) => {
    const data = input();
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method });
    for (const field of PRICE_FIELDS.slice(1)) delete data.intake.answers[field];
    const expected = body();
    chargingFailure(expected, reason, [MODEL_FIELD]);
    expectDraft(data, expected, authority(data));
  });

  it.each([
    ["A manually negotiated arrangement", "CHARGING_METHOD_UNSUPPORTED", true],
    [`private key: 0x${"a".repeat(64)}`, "SECRET_IN_TEXT", false],
  ] as const)("handles confirmed other description without any price fields: %s", (description, reason, keepDescription) => {
    const data = input();
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method: "other", description });
    for (const field of PRICE_FIELDS.slice(1)) delete data.intake.answers[field];
    const expected = body();
    chargingFailure(expected, reason, [MODEL_FIELD]);
    if (keepDescription) expected.charging.description = description;
    const draft = expectDraft(data, expected, authority(data));
    if (!keepDescription) expect(JSON.stringify(draft)).not.toContain(description);
  });

  it("keeps a throwing resolved confirmation event getter NOT_CONFIRMED without throwing", () => {
    const data = input();
    const auth = authority(data);
    const resolve = auth.resolveConfirmation;
    const touched = vi.fn(() => { throw new Error("confirmation event cannot be read"); });
    auth.resolveConfirmation = (id, subject) => {
      const resolved = resolve(id, subject);
      return id === data.intake.answers[QUEUE_FIELD]!.confirmation!.eventId
        ? Object.defineProperty(resolved!, "schema", { get: touched }) : resolved;
    };
    const expected = body();
    unresolved(expected, QUEUE_FIELD, "NOT_CONFIRMED");
    const draft = expectDraft(data, expected, auth);
    expect(touched).toHaveBeenCalled();
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: expected.unresolved });
  });

  it.each(["confirmation resolver", "subject getter", "resolved event getter"])("fails closed when the authority's %s throws", (failure) => {
    const data = input();
    const confirmedDraft = expectDraft(data, body(), authority(data));
    const auth = authority(data);
    const touched = vi.fn(() => { throw new Error("authority failed"); });
    if (failure === "confirmation resolver") auth.resolveConfirmation = touched;
    else if (failure === "subject getter") Object.defineProperty(auth, "subject", { get: touched });
    else auth.resolveConfirmation = () => Object.defineProperty({}, "schema", { get: touched }) as IntakeConfirmationEvent;
    const expected = body();
    for (const field of CONTRACT_INTAKE_FIELDS) {
      if (field.group !== "charging") unresolved(expected, field.id, "NOT_CONFIRMED");
    }
    chargingFailure(expected, "NOT_CONFIRMED", PRICE_FIELDS);
    const draft = expectDraft(data, expected, auth);
    expect(touched).toHaveBeenCalled();
    const reasons = sorted([{ path: "charging", reason: "CHARGING_NOT_PREVIEWED" }, ...expected.unresolved]);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons });
    expect(checkContractDraftClosed(confirmedDraft, data, auth)).toEqual({ ok: false, reasons: sorted([
      ...reasons, { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
    ]) });
  });

  it.each([
    [0, null], [-1, null], [1.5, null], [Number.MAX_SAFE_INTEGER + 1, null],
    [1, `sha256:${"a".repeat(64)}`], [2, null], [2, "sha256:abc"], [2, `sha256:${"A".repeat(64)}`], [2, ""],
  ])("refuses invalid version chains (%s, %s)", (version, supersedes) => {
    const data = { ...input(), version, supersedes };
    const result = draftContractTerms(data);
    expect(result).toEqual({ ok: false, refusals: [{ code: "VERSION_CHAIN_INVALID", path: "version" }] });
    if (!result.ok) expect(result.refusals[0]!.code).toBe("VERSION_CHAIN_INVALID");
  });

  it("accepts higher safe integer versions with lowercase digests and hashes both chain fields", () => {
    const data = input();
    const first = expectDraft(data, body(), authority(data));
    data.version = 2;
    data.supersedes = first.draftHash;
    const secondBody = { ...body(), version: 2, supersedes: first.draftHash };
    const second = expectDraft(data, secondBody, authority(data));
    data.version = 3;
    const third = expectDraft(data, { ...secondBody, version: 3 }, authority(data));
    data.supersedes = `sha256:${"f".repeat(64)}`;
    const otherParent = expectDraft(data, { ...secondBody, version: 3, supersedes: data.supersedes }, authority(data));
    expect(new Set([first.draftHash, second.draftHash, third.draftHash, otherParent.draftHash]).size).toBe(4);
  });

  it.each([
    [null, "$"],
    [[], "$"],
    [{ version: 1, supersedes: null, intake: { schema: "wrong", answers: {} } }, "intake.schema"],
    [{ version: 1, supersedes: null, intake: { schema: "pcc.device-intake.v1", answers: [] } }, "intake.answers"],
  ])("refuses malformed input at the precise path %s", (data, path) => {
    expect(draftContractTerms(data)).toEqual({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path }] });
  });

  it.each(["get", "ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor"] as const)("refuses a Proxy without running its %s trap", (trap) => {
    const touched = vi.fn(() => { throw new Error("Proxy trap ran"); });
    const hostile = new Proxy(input(), { [trap]: touched });
    expect(draftContractTerms(hostile)).toEqual({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path: "$" }] });
    expect(touched).not.toHaveBeenCalled();
  });

  it("refuses a nested Proxy without running a trap", () => {
    const data = input();
    const touched = vi.fn(() => { throw new Error("nested Proxy trap ran"); });
    data.intake.answers["contract.inputs.files"]!.value = new Proxy({}, { get: touched, ownKeys: touched });
    expect(draftContractTerms(data)).toEqual({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path: "$" }] });
    expect(touched).not.toHaveBeenCalled();
  });

  it.each(["top", "nested"])("refuses a %s getter without running it", (where) => {
    const data = input();
    const touched = vi.fn(() => { throw new Error("getter ran"); });
    const target = where === "top" ? data : data.intake.answers["contract.inputs.files"]!;
    Object.defineProperty(target, where === "top" ? "version" : "value", { enumerable: true, get: touched });
    expect(draftContractTerms(data)).toEqual({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path: "$" }] });
    expect(touched).not.toHaveBeenCalled();
  });
});


describe("a value counts only when confirmed", () => {
  it("covers the 15 contract text fields", () => {
    expect(TEXT_FIELDS).toHaveLength(15);
  });

  for (const field of [...TEXT_FIELDS, ...PRICE_FIELDS]) {
    describe(field, () => {
      it.each(OPEN_CASES)("stays open as NOT_CONFIRMED: %s", (kind) => {
        const { data, auth } = openCase(field, kind);
        const draft = expectDraft(data, openExpected(field), auth);
        if (TEXT_FIELDS.includes(field)) {
          const [section, name] = sectionPath(field);
          expect(draft[section][name]).toEqual({ status: "unresolved", reason: "NOT_CONFIRMED" });
        } else {
          expect(draft.charging).toEqual({ status: "unresolved", reason: "NOT_CONFIRMED" });
        }
        expect(draft.unresolved).toContainEqual({ path: field, reason: "NOT_CONFIRMED" });
      });

      if (TEXT_FIELDS.includes(field)) {
        it("is answered with exactly the confirmed text", () => {
          const value = `Confirmed terms for ${field}`;
          const draft = expectAnswered(field, value);
          const [section, name] = sectionPath(field);
          expect(draft[section][name]).toEqual({ status: "answered", value });
        });
      } else {
        it("gives charging previewed when confirmed", () => {
          const data = input();
          const draft = expectDraft(data, body(), authority(data));
          expect(draft.charging).toEqual({
            status: "previewed", method: "per-job", currency: { code: "USDC", decimals: 6 }, gross: "12500000", minimum: "0",
          });
        });
      }
    });
  }
});

describe("statements never set money", () => {
  function baseline() {
    const data = input();
    return expectDraft(data, body(), authority(data));
  }

  for (const field of TEXT_FIELDS) {
    describe(field, () => {
      it.each(STATEMENTS)("answers the confirmed statement %j and leaves every money member byte-equal", (value) => {
        const draft = expectAnswered(field, value);
        expect(moneyMembers(draft)).toBe(moneyMembers(baseline()));
      });

      it.each(STATEMENTS)("keeps the unconfirmed statement %j open as NOT_CONFIRMED", (value) => {
        const data = input();
        data.intake.answers[field] = { value, provenance: "human" };
        const expected = body();
        unresolved(expected, field, "NOT_CONFIRMED");
        const draft = expectDraft(data, expected, authority(data));
        expect(JSON.stringify(draft)).not.toContain(value);
      });
    });
  }

  it.each(STATEMENTS)("leaves money byte-equal with %j confirmed in all 15 text fields at once", (value) => {
    const data = input();
    const expected = body();
    for (const field of TEXT_FIELDS) {
      data.intake.answers[field] = answer(field, value);
      entry(expected, field, { status: "answered", value });
    }
    const auth = authority(data);
    const draft = expectDraft(data, expected, auth);
    expect(moneyMembers(draft)).toBe(moneyMembers(baseline()));
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: [{ path: "rights", reason: "RIGHTS_NOT_STATED" }] });
  });
});

describe("internal draft closure gate", () => {
  it("refuses a full confirmed draft because rights have not been stated", () => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    expect(checkContractDraftClosed(draft, data, authority(data))).toEqual({ ok: false, reasons: [{ path: "rights", reason: "RIGHTS_NOT_STATED" }] });
  });

  it("refuses a rehashed gross that was not rebuilt from the input", () => {
    const data = input();
    const auth = authority(data);
    const draft = expectDraft(data, body(), auth);
    draft.charging.gross = "12500001";
    const { draftHash: _old, ...edited } = draft;
    draft.draftHash = hash(edited);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: [
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ] });
  });

  it.each([null, { version: 0 }, { version: 2, supersedes: null }])("refuses a draft when its input cannot be rebuilt: %j", (invalid) => {
    const data = input();
    const auth = authority(data);
    const draft = expectDraft(data, body(), auth);
    const invalidInput = invalid === null ? null : { ...data, ...invalid };
    expect(checkContractDraftClosed(draft, invalidInput, auth)).toEqual({ ok: false, reasons: [
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ] });
  });

  it("rebuilds using the supplied authority", () => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    const fields = [...CONTRACT_INTAKE_FIELDS.filter((field) => field.group !== "charging").map((field) => field.id), ...PRICE_FIELDS];
    expect(checkContractDraftClosed(draft, data)).toEqual({ ok: false, reasons: sorted([
      { path: "charging", reason: "CHARGING_NOT_PREVIEWED" },
      ...fields.map((path) => ({ path, reason: "NOT_CONFIRMED" })),
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ]) });
  });

  it.each(["0", "1", "4", "340282366920938463463374607431768211456"])("rejects a previewed gross outside the range at closing: %s", (gross) => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    draft.charging.gross = gross;
    const { draftHash: _old, ...edited } = draft;
    draft.draftHash = hash(edited);
    expect(checkContractDraftClosed(draft, data, authority(data))).toEqual({ ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] });
  });

  it.each([false, true])("derives missing rights after unresolved is emptied (recomputed hash: %s)", (recompute) => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    draft.unresolved = [];
    if (recompute) {
      const { draftHash: _old, ...edited } = draft;
      draft.draftHash = hash(edited);
    }
    expect(checkContractDraftClosed(draft, data, authority(data))).toEqual({
      ok: false,
      reasons: sorted([
        { path: "draftHash", reason: recompute ? "DRAFT_NOT_REBUILT" : "DRAFT_HASH_MISMATCH" },
        { path: "rights", reason: "RIGHTS_NOT_STATED" },
      ]),
    });
  });

  it("refuses a changed draft hash", () => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    draft.draftHash = `sha256:${"0".repeat(64)}`;
    expect(checkContractDraftClosed(draft, data, authority(data))).toEqual({ ok: false, reasons: [
      { path: "draftHash", reason: "DRAFT_HASH_MISMATCH" },
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ] });
  });

  it("derives field and charging failures even when the unresolved list is empty", () => {
    const data = input();
    delete data.intake.answers["contract.inputs.files"];
    data.intake.answers["contract.acceptance.criteria"] = { value: TERM, provenance: "human" };
    data.intake.answers[MODEL_FIELD] = answer(MODEL_FIELD, { method: "per-hour-capped" });
    const expected = body();
    entry(expected, "contract.inputs.files", { status: "missing", ifUnknown: CONTRACT_INTAKE_FIELDS.find((f) => f.id === "contract.inputs.files")!.ifUnknown });
    expected.unresolved.push({ path: "contract.inputs.files", reason: "MISSING_ANSWER" });
    unresolved(expected, "contract.acceptance.criteria", "NOT_CONFIRMED");
    chargingFailure(expected, "MEASURE_AND_CAP_NOT_STRUCTURED", [MODEL_FIELD]);
    const draft = expectDraft(data, expected, authority(data));
    draft.unresolved = [];
    const { draftHash: _old, ...edited } = draft;
    draft.draftHash = hash(edited);
    expect(checkContractDraftClosed(draft, data, authority(data))).toEqual({ ok: false, reasons: [
      { path: "charging", reason: "CHARGING_NOT_PREVIEWED" },
      { path: "contract.acceptance.criteria", reason: "NOT_CONFIRMED" },
      { path: MODEL_FIELD, reason: "MEASURE_AND_CAP_NOT_STRUCTURED" },
      { path: "contract.inputs.files", reason: "MISSING_ANSWER" },
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ] });
  });

  it("strictly refuses a deleted section field even with no unresolved list and a recomputed hash", () => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    delete draft.inputs.files;
    draft.unresolved = [];
    const { draftHash: _old, ...edited } = draft;
    draft.draftHash = hash(edited);
    expect(checkContractDraftClosed(draft, data, authority(data))).toEqual({ ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] });
  });

  it.each(["permission", "signature", "approval"])("strictly refuses an added %s field", (key) => {
    const data = input();
    const draft = expectDraft(data, body(), authority(data));
    expect(checkContractDraftClosed({ ...draft, [key]: true }, data, authority(data))).toEqual({ ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] });
  });

  it.each(TEXT_FIELDS)("keeps %s NOT_CONFIRMED when its open entry is flipped to answered with the text", (field) => {
    const value = "Refund 10%";
    const data = input();
    data.intake.answers[field] = { value, provenance: "research", source: { doc: "machine-manual" } };
    const auth = authority(data);
    const expected = body();
    unresolved(expected, field, "NOT_CONFIRMED");
    const draft = expectDraft(data, expected, auth);
    const [section, name] = sectionPath(field);
    draft[section][name] = { status: "answered", value };
    draft.unresolved = [{ path: "rights", reason: "RIGHTS_NOT_STATED" }];
    rehash(draft);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: sorted([
      { path: field, reason: "NOT_CONFIRMED" },
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ]) });
  });

  it.each(PRICE_FIELDS)("refuses charging set to previewed while %s is unconfirmed", (field) => {
    const { data, auth } = openCase(field, "provenance research");
    const draft = expectDraft(data, openExpected(field), auth);
    draft.charging = { ...body().charging };
    draft.unresolved = [{ path: "rights", reason: "RIGHTS_NOT_STATED" }];
    rehash(draft);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: sorted([
      { path: "charging", reason: "CHARGING_NOT_PREVIEWED" },
      { path: field, reason: "NOT_CONFIRMED" },
      { path: "draftHash", reason: "DRAFT_NOT_REBUILT" },
      { path: "rights", reason: "RIGHTS_NOT_STATED" },
    ]) });
  });

  it.each([
    ["removed", undefined],
    ["empty", []],
    ["another section", ["inputs"]],
    ["a section added", ["charging", "inputs"]],
    ["a price field", ["pricing.unitPrice"]],
    ["a bare string", "charging"],
    ["null", null],
  ])("refuses moneyTermsFrom %s as DRAFT_INVALID with a recomputed hash", (_label, moneyTermsFrom) => {
    const data = input();
    const auth = authority(data);
    const draft: Record<string, unknown> & { draftHash: string } = { ...expectDraft(data, body(), auth) };
    if (moneyTermsFrom === undefined) delete draft.moneyTermsFrom;
    else draft.moneyTermsFrom = moneyTermsFrom;
    rehash(draft);
    expect(checkContractDraftClosed(draft, data, auth)).toEqual({ ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] });
  });
});
