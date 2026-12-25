/** Unsigned design context only: charging and rights always remain unresolved. */
import { IntakeAnswerSchema } from "./index.js";
import {
  CONTRACT_INTAKE_FIELDS,
  type ContractIntakeFieldDef,
} from "./contract-fields.js";
import { INTAKE_FIELDS, type IntakeFieldDef, type IntakeIfUnknown } from "./fields.js";
import { intakeValueHash, isConfirmationRequired } from "./confirmation.js";
import { plainIntakeCopy } from "./plain-input.js";
import { secretKindsOf } from "./secret-scan.js";

export type ContractDraftSection = "inputs" | "acceptance" | "failure" | "handover";
export type ContractDraftAnswerProblem = "ANSWER_MISSING" | "ANSWER_INVALID" | "NOT_FROM_PERSON" | "SECRET_IN_TEXT";
export type ContractDraftChargingReason = ContractDraftAnswerProblem
  | "MEASURE_AND_CAP_NOT_STRUCTURED"
  | "LEVEL_PRICES_NOT_STRUCTURED"
  | "CHARGING_METHOD_UNSUPPORTED"
  | "PRICE_NOT_CHECKED";

export type ContractDraftSectionEntry =
  | { fieldId: string; status: "answered"; text: string }
  | { fieldId: string; status: "missing"; ifUnknown: IntakeIfUnknown }
  | { fieldId: string; status: "unresolved"; reason: Exclude<ContractDraftAnswerProblem, "ANSWER_MISSING"> };

export interface ContractDraftUnresolved {
  path: string[];
  reason: ContractDraftChargingReason | "RIGHTS_NOT_STATED";
}

type ChargingSelection = { method: "per-job" | "per-unit-capped" | "per-hour-capped" | "fixed-per-proof-level" }
  | { method: "other"; description: string };

export interface ContractDraft {
  schema: "pcc.contract-draft.v1";
  version: number;
  supersedes: string | null;
  unsigned: true;
  sections: Record<ContractDraftSection, ContractDraftSectionEntry[]>;
  rights: { status: "missing"; reason: "RIGHTS_NOT_STATED" };
  charging: {
    status: "unresolved";
    method: ChargingSelection["method"] | null;
    reasons: ContractDraftChargingReason[];
    description?: string;
  };
  serverBound: ["fee", "payout"];
  unresolved: ContractDraftUnresolved[];
  draftHash: string;
}

export type DraftContractTermsResult =
  | { ok: true; draft: ContractDraft }
  | { ok: false; refusals: [{ code: "DRAFT_INPUT_INVALID"; path: string[] }] };

type AnswerRead = { ok: true; value: unknown }
  | { ok: false; reason: Exclude<ContractDraftAnswerProblem, "SECRET_IN_TEXT"> };

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function invalidInput(path: string[] = []): DraftContractTermsResult {
  return { ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path }] };
}

/** Code-unit order, independent of the host locale. Prefix paths sort first. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareUnresolved(left: ContractDraftUnresolved, right: ContractDraftUnresolved): number {
  for (let i = 0; i < Math.min(left.path.length, right.path.length); i++) {
    const order = compareText(left.path[i], right.path[i]);
    if (order !== 0) return order;
  }
  return left.path.length - right.path.length || compareText(left.reason, right.reason);
}

/** Read only registered, own answers; metadata never becomes draft content. */
function readAnswer(
  answers: Record<string, unknown>,
  field: IntakeFieldDef | ContractIntakeFieldDef,
): AnswerRead {
  if (!hasOwn(answers, field.id)) return { ok: false, reason: "ANSWER_MISSING" };
  const answer = IntakeAnswerSchema.safeParse(answers[field.id]);
  if (!answer.success) return { ok: false, reason: "ANSWER_INVALID" };
  const value = field.valueSchema.safeParse(answer.data.value);
  if (!value.success) return { ok: false, reason: "ANSWER_INVALID" };
  const personOnly = field.id.startsWith("pricing.")
    ? isConfirmationRequired(field.id)
    : field.class === "C" || field.neverDefault === true;
  if (personOnly && (answer.data.provenance === "research" || answer.data.provenance === "probe")) {
    return { ok: false, reason: "NOT_FROM_PERSON" };
  }
  return { ok: true, value: value.data };
}

/**
 * Build a versioned, unsigned draft from one exact plain-data input copy.
 * This records terms without checking a price, binding a payout or authorizing work.
 */
export function draftContractTerms(input: unknown): DraftContractTermsResult {
  try {
    const plain = plainIntakeCopy(input);
    if (plain === null || !isRecord(plain.value)) return invalidInput();
    const copied = plain.value;
    if (!hasOwn(copied, "version") || !Number.isSafeInteger(copied.version) || (copied.version as number) < 1) {
      return invalidInput(["version"]);
    }
    if (!hasOwn(copied, "supersedes") || (copied.supersedes !== null
      && (typeof copied.supersedes !== "string" || !/^sha256:[0-9a-f]{64}$/.test(copied.supersedes)))) {
      return invalidInput(["supersedes"]);
    }
    if (!hasOwn(copied, "answers") || !isRecord(copied.answers)) return invalidInput(["answers"]);

    const answers = copied.answers;
    const sections: ContractDraft["sections"] = { inputs: [], acceptance: [], failure: [], handover: [] };
    const unresolved: ContractDraftUnresolved[] = [];
    for (const field of CONTRACT_INTAKE_FIELDS) {
      if (field.group === "charging") continue;
      const answer = readAnswer(answers, field);
      const path = ["sections", field.group, field.id];
      if (!answer.ok) {
        sections[field.group].push(answer.reason === "ANSWER_MISSING"
          ? { fieldId: field.id, status: "missing", ifUnknown: { ...field.ifUnknown } }
          : { fieldId: field.id, status: "unresolved", reason: answer.reason });
        unresolved.push({ path, reason: answer.reason });
      } else {
        // Every non-charging registry value is text; scan before it enters the draft/hash.
        const text = answer.value as string;
        if (secretKindsOf(text).length > 0) {
          sections[field.group].push({ fieldId: field.id, status: "unresolved", reason: "SECRET_IN_TEXT" });
          unresolved.push({ path, reason: "SECRET_IN_TEXT" });
        } else {
          sections[field.group].push({ fieldId: field.id, status: "answered", text });
        }
      }
    }

    const reasons = new Set<ContractDraftChargingReason>();
    function countedAnswer(field: IntakeFieldDef | ContractIntakeFieldDef): AnswerRead {
      const answer = readAnswer(answers, field);
      if (!answer.ok) {
        reasons.add(answer.reason);
        unresolved.push({ path: ["answers", field.id], reason: answer.reason });
      }
      return answer;
    }

    const modelField = CONTRACT_INTAKE_FIELDS.find((field) => field.id === "contract.charging.model")!;
    const model = countedAnswer(modelField);
    const selection = model.ok ? model.value as ChargingSelection : null;
    for (const field of INTAKE_FIELDS) {
      if (field.id === "pricing.unitPrice" || field.id === "pricing.minimum" || field.id === "pricing.currency") {
        countedAnswer(field);
      }
    }

    const charging: ContractDraft["charging"] = {
      status: "unresolved", method: selection?.method ?? null, reasons: [],
    };
    if (selection?.method === "per-unit-capped" || selection?.method === "per-hour-capped") {
      countedAnswer(CONTRACT_INTAKE_FIELDS.find((field) => field.id === "contract.charging.measurementAndCap")!);
      reasons.add("MEASURE_AND_CAP_NOT_STRUCTURED");
    } else if (selection?.method === "fixed-per-proof-level") {
      countedAnswer(CONTRACT_INTAKE_FIELDS.find((field) => field.id === "contract.charging.proofLevelTerms")!);
      reasons.add("LEVEL_PRICES_NOT_STRUCTURED");
    } else if (selection?.method === "other") {
      reasons.add("CHARGING_METHOD_UNSUPPORTED");
      if (secretKindsOf(selection.description).length > 0) {
        reasons.add("SECRET_IN_TEXT");
        unresolved.push({ path: ["answers", modelField.id], reason: "SECRET_IN_TEXT" });
      } else {
        charging.description = selection.description;
      }
    } else if (selection?.method === "per-job" && reasons.size === 0) {
      reasons.add("PRICE_NOT_CHECKED");
    }
    charging.reasons = [...reasons].sort(compareText);
    for (const reason of charging.reasons) unresolved.push({ path: ["charging"], reason });
    unresolved.push({ path: ["rights"], reason: "RIGHTS_NOT_STATED" });
    unresolved.sort(compareUnresolved);

    const draft: Omit<ContractDraft, "draftHash"> = {
      schema: "pcc.contract-draft.v1",
      version: copied.version as number,
      supersedes: copied.supersedes as string | null,
      unsigned: true,
      sections,
      rights: { status: "missing", reason: "RIGHTS_NOT_STATED" },
      charging,
      serverBound: ["fee", "payout"],
      unresolved,
    };
    const draftHash = intakeValueHash(draft);
    if (draftHash === null) return invalidInput();
    return { ok: true, draft: { ...draft, draftHash } };
  } catch {
    return invalidInput();
  }
}
