/** Unsigned design terms only. Payout and fee binding belong to the server. */
import { SETTLEMENT_TOKEN_DECIMALS } from "../../csd/accepted-plan-compiler.js";
import { compileEconomics } from "../../economics/compile.js";
import { comparePaths, type RefusalCode } from "../../economics/refusals.js";
import type { EconomicAgreement } from "../../economics/types.js";
import { CONTRACT_INTAKE_FIELDS, type ContractIntakeGroup } from "./contract-fields.js";
import { INTAKE_FIELDS, type IntakeFieldDef, type IntakeIfUnknown } from "./fields.js";
import { intakeValueHash } from "./confirmation.js";
import { IntakeAnswerSchema } from "./index.js";
import { plainIntakeCopy } from "./plain-input.js";

type SectionGroup = Exclude<ContractIntakeGroup, "charging">;
type AnswerReason = "ANSWER_INVALID" | "ANSWER_MISSING" | "ADDRESS_IN_TEXT";
export type ContractDraftReason = AnswerReason | "RIGHTS_NOT_STATED"
  | "CURRENCY_NOT_SUPPORTED" | "PRICE_PRECISION" | "MINIMUM_NOT_SUPPORTED"
  | "MEASURE_AND_CAP_NOT_STRUCTURED" | "LEVEL_PRICES_NOT_STRUCTURED"
  | "CHARGING_METHOD_UNSUPPORTED" | `COMPILER:${RefusalCode}`;
type ChargingMethod = "per-job" | "per-unit-capped" | "per-hour-capped" | "fixed-per-proof-level" | "other";

export type ContractDraftSectionEntry =
  | { fieldId: string; status: "answered"; text: string }
  | { fieldId: string; status: "missing"; ifUnknown: IntakeIfUnknown }
  | { fieldId: string; status: "unresolved"; reason: AnswerReason };

export type ContractDraftCharging =
  | { status: "unresolved"; method: ChargingMethod | null; reasons: ContractDraftReason[]; description?: string }
  | {
    status: "resolved";
    method: "per-job";
    currency: { code: string; decimals: number };
    unit: { unitRef: "job"; gross: string };
    rule: { kind: "residual" };
  };

export interface ContractDraft {
  schema: "pcc.contract-draft.v1";
  version: number;
  supersedes: string | null;
  unsigned: true;
  sections: Record<SectionGroup, ContractDraftSectionEntry[]>;
  rights: { status: "missing"; reason: "RIGHTS_NOT_STATED" };
  charging: ContractDraftCharging;
  serverBound: ["fee", "payout"];
  unresolved: Array<{ path: string[]; reason: ContractDraftReason }>;
  draftHash: string;
}

export type ContractDraftResult =
  | { ok: true; draft: ContractDraft }
  | { ok: false; refusals: Array<{ code: "DRAFT_INPUT_INVALID"; path: string[] }> };

type Field = Pick<IntakeFieldDef, "id" | "valueSchema">;
type Answer =
  | { status: "answered"; value: unknown }
  | { status: "missing"; reason: "ANSWER_MISSING" }
  | { status: "unresolved"; reason: "ANSWER_INVALID" };
const MODEL_ID = "contract.charging.model";
const PRICE_ID = "pricing.unitPrice";
const MINIMUM_ID = "pricing.minimum";
const CURRENCY_ID = "pricing.currency";
const PAYOUT_ID = "payout.destination";
const REFERENCED_FIELDS = INTAKE_FIELDS.filter((field) =>
  [PRICE_ID, MINIMUM_ID, CURRENCY_ID, PAYOUT_ID].includes(field.id));
const ADDRESS_IN_TEXT = /0x[0-9a-fA-F]{40}/;
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const invalidInput = (path: string[]): ContractDraftResult =>
  ({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path }] });

/** Validate only a registered answer in the owned copy; discard its metadata. */
function readAnswer(answers: Record<string, unknown>, field: Field): Answer {
  if (!hasOwn(answers, field.id)) return { status: "missing", reason: "ANSWER_MISSING" };
  const answer = IntakeAnswerSchema.safeParse(answers[field.id]);
  if (!answer.success) return { status: "unresolved", reason: "ANSWER_INVALID" };
  const value = field.valueSchema.safeParse(answer.data.value);
  return value.success
    ? { status: "answered", value: value.data }
    : { status: "unresolved", reason: "ANSWER_INVALID" };
}

/** Decimal strings are compared without floating point or a precision limit. */
function compareDecimals(a: string, b: string): number {
  const [wholeA, fractionA = ""] = a.split(".") as [string, string?];
  const [wholeB, fractionB = ""] = b.split(".") as [string, string?];
  const left = wholeA.replace(/^0+/, "") || "0";
  const right = wholeB.replace(/^0+/, "") || "0";
  if (left.length !== right.length) return left.length - right.length;
  if (left !== right) return left < right ? -1 : 1;
  const width = Math.max(fractionA.length, fractionB.length);
  const fa = fractionA.padEnd(width, "0");
  const fb = fractionB.padEnd(width, "0");
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}

/** This agreement is check-only; neither it nor the compiler output is published. */
function compilerReasons(currency: { code: string; decimals: number }, gross: string): ContractDraftReason[] {
  const agreement: EconomicAgreement = {
    schema: "pcc.economic-agreement.v1",
    agreementId: "contract-draft-check",
    version: 1,
    supersedes: null,
    asOf: 0,
    currency,
    payer: "buyer",
    parties: [
      { partyId: "buyer", label: "Buyer", kind: "person", payTo: null },
      { partyId: "operator", label: "Operator", kind: "person", payTo: null },
    ],
    units: [{ unitRef: "job", label: "Job", gross, components: [], measures: [] }],
    splits: [],
    clauses: [{
      clauseId: "operator-residual",
      label: "Operator residual",
      role: "operator",
      to: { party: "operator" },
      subject: null,
      appliesTo: { allUnits: true },
      underLicense: null,
      rule: { kind: "residual" },
    }],
    licenses: [],
    use: {
      commercial: true, composite: false, resell: false,
      fieldOfUse: "manufacturing", region: "*", modifies: [],
      outbound: { class: "proprietary", shareAlikeTag: null },
    },
    fee: { feeBps: 0, feeRecipient: null },
    terms: { acceptBy: null, changePolicy: "new-version-required" },
  };
  const compiled = compileEconomics(agreement);
  if (compiled.ok) return [];
  if (compiled.refusals.length === 1) {
    const only = compiled.refusals[0]!;
    if (only.code === "UNRESOLVED_PARTY"
      && comparePaths(only.path, ["unit", "job", "party", "operator"]) === 0) return [];
  }
  return compiled.refusals.map<ContractDraftReason>(({ code }) => `COMPILER:${code}`);
}

function chargingTerms(answers: Map<string, Answer>): ContractDraftCharging {
  const reasons = new Set<ContractDraftReason>();
  for (const id of [MODEL_ID, PRICE_ID, CURRENCY_ID]) {
    const answer = answers.get(id)!;
    if (answer.status !== "answered") reasons.add(answer.reason);
  }
  const minimum = answers.get(MINIMUM_ID)!;
  if (minimum.status === "unresolved") reasons.add(minimum.reason);

  const model = answers.get(MODEL_ID)!;
  const value = model.status === "answered"
    ? model.value as { method: ChargingMethod; description?: string } : null;
  const method = value?.method ?? null;
  let description: string | undefined;
  if (method === "per-unit-capped" || method === "per-hour-capped") reasons.add("MEASURE_AND_CAP_NOT_STRUCTURED");
  if (method === "fixed-per-proof-level") reasons.add("LEVEL_PRICES_NOT_STRUCTURED");
  if (method === "other") {
    reasons.add("CHARGING_METHOD_UNSUPPORTED");
    if (ADDRESS_IN_TEXT.test(value!.description!)) reasons.add("ADDRESS_IN_TEXT");
    else description = value!.description;
  }

  const price = answers.get(PRICE_ID)!;
  const currencyAnswer = answers.get(CURRENCY_ID)!;
  let currency: { code: string; decimals: number } | undefined;
  if (currencyAnswer.status === "answered") {
    const code = currencyAnswer.value as string;
    if (!hasOwn(SETTLEMENT_TOKEN_DECIMALS, code)) reasons.add("CURRENCY_NOT_SUPPORTED");
    else currency = { code, decimals: SETTLEMENT_TOKEN_DECIMALS[code]! };
  }

  let gross: string | undefined;
  if (method === "per-job" && price.status === "answered") {
    const decimal = price.value as string;
    if (minimum.status === "answered" && compareDecimals(minimum.value as string, decimal) > 0) {
      reasons.add("MINIMUM_NOT_SUPPORTED");
    }
    if (currency) {
      const [whole, fraction = ""] = decimal.split(".") as [string, string?];
      if (fraction.length > currency.decimals) reasons.add("PRICE_PRECISION");
      else gross = (whole + fraction.padEnd(currency.decimals, "0")).replace(/^0+/, "") || "0";
    }
  }
  if (method === "per-job" && reasons.size === 0 && currency && gross !== undefined) {
    for (const reason of compilerReasons(currency, gross)) reasons.add(reason);
    if (reasons.size === 0) {
      return { status: "resolved", method, currency, unit: { unitRef: "job", gross }, rule: { kind: "residual" } };
    }
  }
  return { status: "unresolved", method, reasons: [...reasons].sort(), ...(description === undefined ? {} : { description }) };
}

/** Pure, synchronous and total. Read the caller's input exactly once. */
export function draftContractTerms(input: unknown): ContractDraftResult {
  try {
    const plain = plainIntakeCopy(input);
    if (plain === null || !isRecord(plain.value)) return invalidInput([]);
    const data = plain.value;
    // The version must have an exact JSON representation for intakeValueHash.
    if (!Number.isSafeInteger(data.version) || (data.version as number) < 1) return invalidInput(["version"]);
    if (data.supersedes !== null && (typeof data.supersedes !== "string"
      || !/^sha256:[0-9a-f]{64}$/.test(data.supersedes))) return invalidInput(["supersedes"]);
    if (!isRecord(data.answers)) return invalidInput(["answers"]);

    const sections: ContractDraft["sections"] = { inputs: [], acceptance: [], failure: [], handover: [] };
    const unresolved: ContractDraft["unresolved"] = [];
    const answers = new Map<string, Answer>();
    for (const field of CONTRACT_INTAKE_FIELDS) {
      const answer = readAnswer(data.answers, field);
      answers.set(field.id, answer);
      const path = field.group === "charging" ? ["answers", field.id] : ["sections", field.group, field.id];
      if (field.group === "charging") {
        if (answer.status !== "answered") unresolved.push({ path, reason: answer.reason });
        continue;
      }
      let entry: ContractDraftSectionEntry;
      if (answer.status === "missing") {
        entry = { fieldId: field.id, status: "missing", ifUnknown: { ...field.ifUnknown } };
        unresolved.push({ path, reason: "ANSWER_MISSING" });
      } else if (answer.status === "unresolved") {
        entry = { fieldId: field.id, status: "unresolved", reason: answer.reason };
        unresolved.push({ path, reason: answer.reason });
      } else if (ADDRESS_IN_TEXT.test(answer.value as string)) {
        entry = { fieldId: field.id, status: "unresolved", reason: "ADDRESS_IN_TEXT" };
        unresolved.push({ path, reason: "ADDRESS_IN_TEXT" });
      } else entry = { fieldId: field.id, status: "answered", text: answer.value as string };
      sections[field.group].push(entry);
    }
    for (const field of REFERENCED_FIELDS) {
      const answer = readAnswer(data.answers, field);
      // The payout marker is schema-checked only: its value is never used.
      if (field.id !== PAYOUT_ID) answers.set(field.id, answer);
      if (answer.status === "unresolved") unresolved.push({ path: ["answers", field.id], reason: answer.reason });
    }
    const rights: ContractDraft["rights"] = { status: "missing", reason: "RIGHTS_NOT_STATED" };
    unresolved.push({ path: ["rights"], reason: rights.reason });
    const charging = chargingTerms(answers);
    if (charging.status === "unresolved") {
      for (const reason of charging.reasons) unresolved.push({ path: ["charging"], reason });
    }
    unresolved.sort((a, b) => comparePaths(a.path, b.path) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
    const draft: Omit<ContractDraft, "draftHash"> = {
      schema: "pcc.contract-draft.v1", version: data.version as number, supersedes: data.supersedes as string | null,
      unsigned: true, sections, rights, charging, serverBound: ["fee", "payout"], unresolved,
    };
    const draftHash = intakeValueHash(draft);
    if (draftHash === null) return invalidInput([]);
    return { ok: true, draft: { ...draft, draftHash } };
  } catch {
    return invalidInput([]);
  }
}
