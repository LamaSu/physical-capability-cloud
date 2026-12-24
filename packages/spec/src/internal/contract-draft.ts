/**
 * Private, unsigned design preview. No compatibility promise; excluded from
 * the published package. Input has exactly { version, supersedes, intake }.
 * Only the selected intake values enter the draft, never answer metadata.
 *
 * A value counts only when it is confirmed (confirmationHolds, in readAnswer);
 * every other value stays open. Statements never set money: amounts come only
 * from the price fields (pricing.unitPrice, pricing.minimum, pricing.currency),
 * and the hashed member moneyTermsFrom: ["charging"] records that. This module
 * does not look for amounts inside statements; a confirmed statement is copied
 * as written, after the text checks in unsafeText.
 */
import { z } from "zod";
import { MIN_GROSS_BASE_UNITS, MAX_GROSS_BASE_UNITS, SETTLEMENT_TOKEN_DECIMALS } from "../csd/accepted-plan-compiler.js";
import { IntakeAnswerSchema, type IntakeAuthority } from "../onboarding/intake/index.js";
import { confirmationHolds } from "../onboarding/intake/confirmation-check.js";
import { intakeValueHash } from "../onboarding/intake/confirmation.js";
import { CONTRACT_INTAKE_FIELDS, type ContractIntakeFieldDef } from "../onboarding/intake/contract-fields.js";
import { INTAKE_FIELDS, type IntakeIfUnknown } from "../onboarding/intake/fields.js";
import { plainIntakeCopy } from "../onboarding/intake/plain-input.js";
import { secretKindsOf } from "../onboarding/intake/secret-scan.js";
import { amountCents } from "../pricing/registered-price.js";

const SCHEMA = "pcc.internal.contract-draft.v1";
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SECTION_NAMES = ["inputs", "acceptance", "failure", "handover"] as const;
const SECTION_FIELDS = CONTRACT_INTAKE_FIELDS.filter((field) => field.group !== "charging");
const MODEL = CONTRACT_INTAKE_FIELDS.find((field) => field.id === "contract.charging.model")!;
const PRICE_FIELDS = ["pricing.unitPrice", "pricing.minimum", "pricing.currency"]
  .map((id) => INTAKE_FIELDS.find((field) => field.id === id)!);
const UNSTRUCTURED_CHARGE_FIELDS = [
  ["contract.charging.measurementAndCap", "MEASURE_AND_CAP_NOT_STRUCTURED"],
  ["contract.charging.proofLevelTerms", "LEVEL_PRICES_NOT_STRUCTURED"],
] as const;
const CHARGE_FIELDS = [MODEL, ...PRICE_FIELDS, ...UNSTRUCTURED_CHARGE_FIELDS
  .map(([id]) => CONTRACT_INTAKE_FIELDS.find((field) => field.id === id)!)];
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

const ENTRY_REASONS = ["ANSWER_INVALID", "NOT_CONFIRMED", "SECRET_IN_TEXT"] as const;
const CHARGE_REASONS = [
  ...ENTRY_REASONS, "MISSING_ANSWER", "PRICE_PRECISION", "GROSS_OUT_OF_RANGE", "MINIMUM_NOT_SUPPORTED",
  "CURRENCY_NOT_SUPPORTED", "MEASURE_AND_CAP_NOT_STRUCTURED", "LEVEL_PRICES_NOT_STRUCTURED",
  "CHARGING_NOTES_NOT_STRUCTURED",
] as const;
const REASONS = [...CHARGE_REASONS, "CHARGING_METHOD_UNSUPPORTED", "RIGHTS_NOT_STATED"] as const;
type Reason = (typeof REASONS)[number];
type Issue = { path: string; reason: string };
type Entry =
  | { status: "answered"; value: string }
  | { status: "missing"; ifUnknown: IntakeIfUnknown }
  | { status: "unresolved"; reason: (typeof ENTRY_REASONS)[number] };
type Charging =
  | { status: "previewed"; method: "per-job"; currency: { code: string; decimals: number }; gross: string; minimum: string }
  | { status: "unresolved"; reason: Exclude<Reason, "RIGHTS_NOT_STATED">; description?: string };

/** Compare strings by ECMAScript code units, independent of locale. */
function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
function sorted(issues: Issue[]): Issue[] {
  return issues.sort((a, b) => compare(a.path, b.path) || compare(a.reason, b.reason));
}

const MAX_TEXT_LENGTH = 2000;
// A lone surrogate: with the u flag a well-formed pair is one code point outside this range.
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
// Control and format characters other than tab, LF and CR.
const FORBIDDEN_CHARACTER = /(?![\t\n\r])[\p{Cf}\p{Cc}]/u;

/** The three text checks; nothing here looks for amounts. */
function unsafeText(text: string): (typeof ENTRY_REASONS)[number] | undefined {
  // Bound work before normalization or the secret scan, including at the closure gate.
  if (text.length > MAX_TEXT_LENGTH || LONE_SURROGATE.test(text)) return "ANSWER_INVALID";
  const normalized = text.normalize("NFKC");
  if (FORBIDDEN_CHARACTER.test(text) || FORBIDDEN_CHARACTER.test(normalized)) return "ANSWER_INVALID";
  return secretKindsOf(normalized).length > 0 ? "SECRET_IN_TEXT" : undefined;
}
const safeText = () => z.string().min(1).max(MAX_TEXT_LENGTH)
  .refine((value) => value.trim().length > 0 && unsafeText(value) === undefined);

// The envelope is strict; individual answer/value errors belong to their field.
// Unrelated setup answers are copied at the boundary but never interpreted.
const InputSchema = z.object({
  version: z.unknown(),
  supersedes: z.unknown(),
  intake: z.object({ schema: z.literal("pcc.device-intake.v1"), answers: z.record(z.unknown()) }).strict(),
}).strict();
function versionChainHolds(version: unknown, supersedes: unknown): boolean {
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 1
    && (version === 1 ? supersedes === null : typeof supersedes === "string" && DIGEST.test(supersedes));
}

/** Validate the registered shape before conversion, preserving field-specific range reasons. */
function priceAmount(amount: string, oversized: "GROSS_OUT_OF_RANGE" | "MINIMUM_NOT_SUPPORTED") {
  // Require the entire string with no surrounding whitespace; amountCents
  // anchors with ^ and $ (no m flag), so it already rejects a final line break.
  const entire = amount.trim() === amount;
  const cents = entire ? amountCents(amount) : null;
  if (cents !== null) return { ok: true as const, cents };
  const reason: "GROSS_OUT_OF_RANGE" | "MINIMUM_NOT_SUPPORTED" | "PRICE_PRECISION" =
    entire && /^[1-9][0-9]{13,}(?:\.[0-9]{1,2})?$/.test(amount) ? oversized : "PRICE_PRECISION";
  return { ok: false as const, reason };
}
function baseUnits(cents: bigint, decimals: number): string {
  return (cents * 10n ** BigInt(decimals - 2)).toString();
}
function grossInRange(amount: string): boolean {
  const gross = BigInt(amount);
  return gross >= MIN_GROSS_BASE_UNITS && gross <= MAX_GROSS_BASE_UNITS;
}
function amountGreater(left: string, right: string): boolean {
  return left.length > right.length || (left.length === right.length && left > right);
}

function readAnswer(
  field: Pick<ContractIntakeFieldDef, "id" | "valueSchema" | "class" | "neverDefault">,
  answers: Record<string, unknown>, authority: IntakeAuthority | undefined,
): { ok: true; value: unknown } | { ok: false; reason: (typeof ENTRY_REASONS)[number] | "MISSING_ANSWER" } {
  if (!hasOwn(answers, field.id)) return { ok: false, reason: "MISSING_ANSWER" };
  const parsed = IntakeAnswerSchema.safeParse(answers[field.id]);
  if (!parsed.success || !hasOwn(parsed.data, "value")) return { ok: false, reason: "ANSWER_INVALID" };
  if (typeof parsed.data.value === "string" && field.id.startsWith("contract.")
      && parsed.data.value.length > MAX_TEXT_LENGTH) return { ok: false, reason: "ANSWER_INVALID" };
  const value = field.valueSchema.safeParse(parsed.data.value);
  if (!value.success) return { ok: false, reason: "ANSWER_INVALID" };
  try {
    if (!confirmationHolds(field.id, parsed.data, authority)) return { ok: false, reason: "NOT_CONFIRMED" };
  } catch {
    return { ok: false, reason: "NOT_CONFIRMED" };
  }
  return { ok: true, value: value.data };
}

function chargingPreview(answers: Record<string, unknown>, authority: IntakeAuthority | undefined, issues: Issue[]): Charging {
  const refuse = (path: string, reason: Exclude<Reason, "RIGHTS_NOT_STATED">, description?: string): Charging => {
    issues.push({ path, reason });
    return description === undefined ? { status: "unresolved", reason } : { status: "unresolved", reason, description };
  };
  const unstructured = UNSTRUCTURED_CHARGE_FIELDS.filter(([id]) => hasOwn(answers, id));
  if (unstructured.length > 0) {
    for (const [path, reason] of unstructured) issues.push({ path, reason });
    return { status: "unresolved", reason: unstructured[0]![1] };
  }
  const selected = readAnswer(MODEL, answers, authority);
  if (selected.ok) {
    const model = selected.value as { method: string; description?: string; notes?: string };
    if (model.method === "other") {
      // Recorded for later design only; it never sets money.
      const reason = unsafeText(model.description!);
      return reason ? refuse(MODEL.id, reason) : refuse(MODEL.id, "CHARGING_METHOD_UNSUPPORTED", model.description);
    }
    if (model.method === "fixed-per-proof-level") return refuse(MODEL.id, "LEVEL_PRICES_NOT_STRUCTURED");
    if (model.method !== "per-job") return refuse(MODEL.id, "MEASURE_AND_CAP_NOT_STRUCTURED");
    if (hasOwn(model, "notes")) return refuse(MODEL.id, "CHARGING_NOTES_NOT_STRUCTURED");
  }
  const values = new Map<string, unknown>();
  const failures: Exclude<Reason, "RIGHTS_NOT_STATED">[] = [];
  if (!selected.ok) {
    issues.push({ path: MODEL.id, reason: selected.reason });
    failures.push(selected.reason);
  }
  for (const field of PRICE_FIELDS) {
    // Amount syntax is checked after confirmation by the registered-price rule.
    const answer = readAnswer(field.id === "pricing.currency" ? field : { ...field, valueSchema: z.string() }, answers, authority);
    if (!answer.ok) {
      issues.push({ path: field.id, reason: answer.reason });
      failures.push(answer.reason);
    } else values.set(field.id, answer.value);
  }
  if (failures.length > 0) return { status: "unresolved", reason: failures[0]! };
  const code = values.get("pricing.currency") as string;
  if (!hasOwn(SETTLEMENT_TOKEN_DECIMALS, code)) return refuse("pricing.currency", "CURRENCY_NOT_SUPPORTED");
  const decimals = SETTLEMENT_TOKEN_DECIMALS[code]!;
  // Cents need at least two token decimals; refuse before any BigInt power.
  if (!Number.isSafeInteger(decimals) || decimals < 2) return refuse("pricing.currency", "CURRENCY_NOT_SUPPORTED");
  const price = priceAmount(values.get("pricing.unitPrice") as string, "GROSS_OUT_OF_RANGE");
  const floor = priceAmount(values.get("pricing.minimum") as string, "MINIMUM_NOT_SUPPORTED");
  if (!price.ok) issues.push({ path: "pricing.unitPrice", reason: price.reason });
  if (!floor.ok) issues.push({ path: "pricing.minimum", reason: floor.reason });
  if (!price.ok) return { status: "unresolved", reason: price.reason };
  if (!floor.ok) return { status: "unresolved", reason: floor.reason };
  const gross = baseUnits(price.cents, decimals);
  const minimum = baseUnits(floor.cents, decimals);
  if (!grossInRange(gross)) return refuse("pricing.unitPrice", "GROSS_OUT_OF_RANGE");
  if (amountGreater(minimum, gross)) return refuse("pricing.minimum", "MINIMUM_NOT_SUPPORTED");
  return { status: "previewed", method: "per-job", currency: { code, decimals }, gross, minimum };
}

function invalidInput(path = "$"): { ok: false; refusals: { code: "DRAFT_INPUT_INVALID"; path: string }[] } {
  return { ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path }] };
}

export function draftContractTerms(input: unknown, authority?: IntakeAuthority) {
  const plain = plainIntakeCopy(input);
  if (plain === null) return invalidInput();
  const parsed = InputSchema.safeParse(plain.value);
  if (!parsed.success) {
    // Registry-shaped paths only: untrusted keys and values never enter errors.
    const issue = parsed.error.issues[0]!;
    const path = issue.path.every((part) => ["intake", "schema", "answers", "version", "supersedes"].includes(String(part)))
      ? issue.path.join(".") || "$" : "$";
    return invalidInput(path);
  }
  const { version, supersedes, intake } = parsed.data;
  if (!versionChainHolds(version, supersedes)) return { ok: false as const, refusals: [{ code: "VERSION_CHAIN_INVALID" as const, path: "version" }] };
  const issues: Issue[] = [];
  const sections: Record<(typeof SECTION_NAMES)[number], Record<string, Entry>> = { inputs: {}, acceptance: {}, failure: {}, handover: {} };
  for (const field of SECTION_FIELDS) {
    const answer = readAnswer(field, intake.answers, authority);
    let entry: Entry;
    if (!answer.ok) {
      entry = answer.reason === "MISSING_ANSWER"
        ? { status: "missing", ifUnknown: { ...field.ifUnknown } }
        : { status: "unresolved", reason: answer.reason };
      issues.push({ path: field.id, reason: answer.reason });
    } else {
      const reason = unsafeText(answer.value as string);
      entry = reason ? { status: "unresolved", reason } : { status: "answered", value: answer.value as string };
      if (reason) issues.push({ path: field.id, reason });
    }
    sections[field.group as (typeof SECTION_NAMES)[number]][field.id.split(".")[2]!] = entry;
  }
  const charging = chargingPreview(intake.answers, authority, issues);
  issues.push({ path: "rights", reason: "RIGHTS_NOT_STATED" });
  const body = {
    schema: SCHEMA, version: version as number, supersedes: supersedes as string | null,
    ...sections, charging, moneyTermsFrom: ["charging"] as ["charging"],
    rights: { status: "missing" as const, reason: "RIGHTS_NOT_STATED" as const },
    serverBound: ["fee", "payout"] as ["fee", "payout"], unresolved: sorted(issues),
  };
  const draftHash = intakeValueHash(body);
  if (draftHash === null) return invalidInput();
  return { ok: true as const, draft: { ...body, draftHash } };
}

// Strictly parse every fixed section/member again at the gate. In particular,
// deleting an entry or editing its status cannot evade closure by clearing the
// diagnostic unresolved list. The missing-only rights shape is deliberate:
// this version has no input or mechanism for stating rights.
function entrySchema(field: ContractIntakeFieldDef) {
  const next = field.ifUnknown;
  const ifUnknown = "check" in next ? z.object({ check: z.literal(next.check) }).strict()
    : z.object({ research: z.literal(next.research) }).strict();
  return z.union([
    z.object({ status: z.literal("answered"), value: safeText() }).strict(),
    z.object({ status: z.literal("missing"), ifUnknown }).strict(),
    z.object({ status: z.literal("unresolved"), reason: z.enum(ENTRY_REASONS) }).strict(),
  ]);
}
function sectionSchema(group: (typeof SECTION_NAMES)[number]) {
  return z.object(Object.fromEntries(SECTION_FIELDS.filter((field) => field.group === group)
    .map((field) => [field.id.split(".")[2]!, entrySchema(field)]))).strict();
}
const baseUnitSchema = z.string().regex(/^(?:0|[1-9]\d*)$/);
const previewSchema = z.object({
  status: z.literal("previewed"), method: z.literal("per-job"),
  currency: z.object({ code: z.string(), decimals: z.number().int().min(2) }).strict(),
  gross: baseUnitSchema.pipe(z.string().refine(grossInRange)), minimum: baseUnitSchema,
}).strict().refine((value) => hasOwn(SETTLEMENT_TOKEN_DECIMALS, value.currency.code)
  && SETTLEMENT_TOKEN_DECIMALS[value.currency.code] === value.currency.decimals
  && !amountGreater(value.minimum, value.gross));
const DraftSchema = z.object({
  schema: z.literal(SCHEMA), version: z.number().int().safe().positive(), supersedes: z.string().regex(DIGEST).nullable(),
  inputs: sectionSchema("inputs"), acceptance: sectionSchema("acceptance"),
  failure: sectionSchema("failure"), handover: sectionSchema("handover"),
  charging: z.union([
    previewSchema,
    z.object({ status: z.literal("unresolved"), reason: z.enum(CHARGE_REASONS) }).strict(),
    z.object({ status: z.literal("unresolved"), reason: z.literal("CHARGING_METHOD_UNSUPPORTED"), description: safeText().optional() }).strict(),
  ]),
  moneyTermsFrom: z.tuple([z.literal("charging")]),
  rights: z.object({ status: z.literal("missing"), reason: z.literal("RIGHTS_NOT_STATED") }).strict(),
  serverBound: z.tuple([z.literal("fee"), z.literal("payout")]),
  unresolved: z.array(z.object({
    path: z.enum(["rights", ...SECTION_FIELDS.map((field) => field.id), ...CHARGE_FIELDS.map((field) => field.id)]),
    reason: z.enum(REASONS),
  }).strict()),
  draftHash: z.string().regex(DIGEST),
}).strict().refine((value) => versionChainHolds(value.version, value.supersedes));

export function checkContractDraftClosed(draft: unknown, input: unknown, authority?: IntakeAuthority): { ok: true; draftHash: string } | { ok: false; reasons: Issue[] } {
  const plain = plainIntakeCopy(draft);
  if (plain === null) return { ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] };
  const parsed = DraftSchema.safeParse(plain.value);
  if (!parsed.success) return { ok: false, reasons: [{ path: "$", reason: "DRAFT_INVALID" }] };
  const { draftHash, ...body } = parsed.data;
  const reasons: Issue[] = [];
  const addReason = (issue: Issue): void => {
    if (!reasons.some((existing) => existing.path === issue.path && existing.reason === issue.reason)) reasons.push(issue);
  };
  if (intakeValueHash(body) !== draftHash) reasons.push({ path: "draftHash", reason: "DRAFT_HASH_MISMATCH" });
  const rebuilt = draftContractTerms(input, authority);
  if (!rebuilt.ok || rebuilt.draft.draftHash !== draftHash) reasons.push({ path: "draftHash", reason: "DRAFT_NOT_REBUILT" });
  if (rebuilt.ok) {
    for (const issue of rebuilt.draft.unresolved) addReason(issue);
    if (rebuilt.draft.charging.status !== "previewed") addReason({ path: "charging", reason: "CHARGING_NOT_PREVIEWED" });
  }
  for (const field of SECTION_FIELDS) {
    const group = field.group as (typeof SECTION_NAMES)[number];
    const entry = body[group][field.id.split(".")[2]!]!;
    if (entry.status !== "answered") addReason({ path: field.id, reason: entry.status === "missing" ? "MISSING_ANSWER" : entry.reason });
  }
  if (body.charging.status !== "previewed") addReason({ path: "charging", reason: "CHARGING_NOT_PREVIEWED" });
  addReason({ path: "rights", reason: "RIGHTS_NOT_STATED" });
  return reasons.length > 0 ? { ok: false, reasons: sorted(reasons) } : { ok: true, draftHash };
}
