/** Buyer interventions, declarations and evidence records */
import type { InterventionPoint, InterventionPointChoice, ResolvedParam } from "./contract-builder.js";
import type { Address, SHA256 } from "./common.js";
import { canonicalize, sha256 } from "../util/canonical.js";
import { compareCodeUnits } from "../util/code-unit-order.js";

export const INTERVENTION_SCHEMA = "pcc.intervention.v1" as const;
export const INTERVENTION_RECORD_SCHEMA = "pcc.intervention-record.v1" as const;
export const INTERVENTION_EIP712_DOMAIN = { name: "PCC Intervention", version: "1" } as const;
export const INTERVENTION_EIP712_TYPES = {
  Intervention: [
    { name: "schema", type: "string" },
    { name: "jobId", type: "string" },
    { name: "pointId", type: "string" },
    { name: "choices", type: "Choice[]" },
    { name: "messageId", type: "bytes32" },
    { name: "issuedAt", type: "string" },
  ],
  Choice: [
    { name: "key", type: "string" },
    { name: "value", type: "string" },
  ],
} as const;

export const INTERVENTION_ISSUE_CODES = [
  "bad_point",
  "bad_point_id",
  "duplicate_point_id",
  "bad_choices",
  "duplicate_param_key",
  "bad_range",
  "bad_list",
  "unknown_param",
  "form_mismatch",
  "range_outside_bounds",
  "value_not_an_option",
] as const;

export const INTERVENTION_REFUSAL_CODES = [
  "bad_shape", "wrong_job", "bad_signature", "not_buyer", "shared",
] as const;

export const INTERVENTION_FAILURE_CODES = [
  "undeclared_point", "undeclared_key", "value_not_allowed", "duplicate_point",
] as const;

export interface InterventionChoice {
  key: string;
  value: string;
}

export interface InterventionMessage {
  schema: typeof INTERVENTION_SCHEMA;
  jobId: string;
  pointId: string;
  choices: InterventionChoice[];
  messageId: `0x${string}`;
  issuedAt: string;
  signer: Address;
  signature: `0x${string}`;
}

export type InterventionRefusalCode = typeof INTERVENTION_REFUSAL_CODES[number];
export type InterventionVerdict = "applied" | "late" | `refused:${InterventionRefusalCode}`;

export type InterventionRecordEntry =
  | { message: unknown; readAt: "before_run" | "report"; verdict: "refused:bad_shape" }
  | { message: InterventionMessage; readAt: "before_run"; verdict: "applied" }
  | { message: InterventionMessage; readAt: "report"; verdict: "late" }
  | {
      message: InterventionMessage;
      readAt: "before_run" | "report";
      verdict: `refused:${Exclude<InterventionRefusalCode, "bad_shape">}`;
    };

export interface InterventionRecord {
  schema: typeof INTERVENTION_RECORD_SCHEMA;
  declarationHash: SHA256;
  lateRead: "ok" | "unavailable";
  entries: InterventionRecordEntry[];
}

export type InterventionIssueCode = typeof INTERVENTION_ISSUE_CODES[number];
export interface InterventionIssue {
  code: InterventionIssueCode;
  point: number;
  paramKey?: string;
}

export type InterventionFailureReason =
  | "intervention_unavailable"
  | `intervention_refused:${typeof INTERVENTION_FAILURE_CODES[number]}`;

const POINT_ID = /^[a-z][a-z0-9_]{0,63}$/;
const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/;
const MESSAGE_KEYS = ["schema", "jobId", "pointId", "choices", "messageId", "issuedAt", "signer", "signature"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function isUnicodeString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isIssuedAt(value: unknown): value is string {
  if (typeof value !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(value)) {
    return false;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

/** Check the complete message envelope */
export function isInterventionMessage(value: unknown): value is InterventionMessage {
  if (!isPlainObject(value) || !hasExactlyKeys(value, MESSAGE_KEYS)) return false;
  if (value.schema !== INTERVENTION_SCHEMA
    || !isUnicodeString(value.jobId) || [...value.jobId].length < 1 || [...value.jobId].length > 128
    || !matches(value.pointId, POINT_ID)
    || !Array.isArray(value.choices) || value.choices.length < 1 || value.choices.length > 32
    || !matches(value.messageId, /^0x[0-9a-f]{64}$/)
    || !isIssuedAt(value.issuedAt)
    || !matches(value.signer, /^0x[0-9a-fA-F]{40}$/)
    || !matches(value.signature, /^0x[0-9a-fA-F]{130}$/)) {
    return false;
  }
  let previous: string | undefined;
  for (const choice of value.choices) {
    if (!isPlainObject(choice) || !hasExactlyKeys(choice, ["key", "value"])
      || !isUnicodeString(choice.key) || choice.key.length === 0
      || !isUnicodeString(choice.value) || [...choice.value].length > 256
      || (previous !== undefined && compareCodeUnits(previous, choice.key) >= 0)) {
      return false;
    }
    previous = choice.key;
  }
  return true;
}

/** Copy only the signed fields into typed data */
export function interventionTypedData(message: InterventionMessage) {
  return {
    domain: INTERVENTION_EIP712_DOMAIN,
    types: INTERVENTION_EIP712_TYPES,
    primaryType: "Intervention" as const,
    message: {
      schema: message.schema,
      jobId: message.jobId,
      pointId: message.pointId,
      choices: message.choices.map(({ key, value }) => ({ key, value })),
      messageId: message.messageId,
      issuedAt: message.issuedAt,
    },
  };
}

/** Check the record and each distinct message */
export function isInterventionRecord(value: unknown): value is InterventionRecord {
  if (!isPlainObject(value) || !hasExactlyKeys(value, ["schema", "declarationHash", "lateRead", "entries"])
    || value.schema !== INTERVENTION_RECORD_SCHEMA
    || !matches(value.declarationHash, /^sha256:[0-9a-f]{64}$/)
    || (value.lateRead !== "ok" && value.lateRead !== "unavailable")
    || !Array.isArray(value.entries)) return false;

  const seen = new Map<string, Set<string>>();
  for (const entry of value.entries) {
    if (!isPlainObject(entry) || !hasExactlyKeys(entry, ["message", "readAt", "verdict"])
      || (entry.readAt !== "before_run" && entry.readAt !== "report")) return false;
    const verdict = entry.verdict;
    if (verdict !== "applied" && verdict !== "late"
      && !INTERVENTION_REFUSAL_CODES.some((code) => verdict === `refused:${code}`)) return false;
    if ((verdict === "applied" && entry.readAt !== "before_run")
      || (verdict === "late" && entry.readAt !== "report")
      || (verdict !== "refused:bad_shape" && !isInterventionMessage(entry.message))) return false;

    const message = entry.message;
    if (message !== null && (typeof message === "object" || typeof message === "function")) {
      const identity = message as { messageId?: unknown; signature?: unknown };
      if (typeof identity.messageId === "string" && typeof identity.signature === "string") {
        const id = identity.messageId.toLowerCase();
        const signature = identity.signature.toLowerCase();
        const signatures = seen.get(id) ?? new Set<string>();
        if (signatures.has(signature)) return false;
        signatures.add(signature);
        seen.set(id, signatures);
      }
    }
  }
  return true;
}

/** Check the closed set of job failure reasons */
export function isInterventionFailureReason(value: unknown): value is InterventionFailureReason {
  return value === "intervention_unavailable"
    || INTERVENTION_FAILURE_CODES.some((code) => value === `intervention_refused:${code}`);
}

function rangeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && matches(String(value), DECIMAL)
    && (value === 0 || (Math.abs(value) >= 0.0001 && Math.abs(value) <= Number.MAX_SAFE_INTEGER));
}

function millionths(value: string): bigint {
  const negative = value.startsWith("-");
  const [integer, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const result = BigInt(integer!) * 1000000n + BigInt(fraction.padEnd(6, "0"));
  return negative ? -result : result;
}

function validRange(choice: Record<string, unknown>): boolean {
  return rangeNumber(choice.min) && rangeNumber(choice.max) && rangeNumber(choice.step)
    && choice.step > 0 && choice.min <= choice.max;
}

/** Check a value against its declared choices */
export function interventionValueAllowed(choice: InterventionPointChoice, value: string): boolean {
  if (choice.form === "list") return choice.values.includes(value);
  if (choice.form === "boolean") return value === "true" || value === "false";
  if (choice.form !== "range" || !validRange(choice) || !matches(value, DECIMAL)) return false;
  const min = millionths(String(choice.min));
  const max = millionths(String(choice.max));
  const step = millionths(String(choice.step));
  const actual = millionths(value);
  return actual >= min && actual <= max && (actual - min) % step === 0n;
}

/** Find all declaration issues against resolved parameter definitions */
export function checkInterventionDeclaration(points: readonly unknown[], params: readonly ResolvedParam[]): InterventionIssue[] {
  const issues: InterventionIssue[] = [];
  const ids = new Set<string>();
  const defs = new Map(params.map(({ def }) => [def.key, def]));
  for (const [index, point] of points.entries()) {
    const add = (code: InterventionIssueCode, paramKey?: string) => {
      issues.push(paramKey === undefined ? { code, point: index } : { code, point: index, paramKey });
    };
    if (!isPlainObject(point)) {
      add("bad_point");
      continue;
    }
    if (point.at !== "before_run" || !isUnicodeString(point.label) || point.label.length === 0) add("bad_point");
    if (!matches(point.id, POINT_ID)) add("bad_point_id");
    if (typeof point.id === "string") {
      if (ids.has(point.id)) add("duplicate_point_id");
      ids.add(point.id);
    }
    if (!Array.isArray(point.choices)) {
      add("bad_choices");
      continue;
    }
    if (point.choices.length < 1 || point.choices.length > 32) add("bad_choices");
    const keys = new Set<string>();
    for (const choice of point.choices) {
      if (!isPlainObject(choice)) {
        add("bad_choices");
        continue;
      }
      const key = typeof choice.paramKey === "string" ? choice.paramKey : undefined;
      const form = choice.form;
      if (!isUnicodeString(choice.paramKey) || (form !== "list" && form !== "range" && form !== "boolean")) {
        add("bad_choices", key);
      }
      if (key !== undefined) {
        if (keys.has(key)) add("duplicate_param_key", key);
        keys.add(key);
      }
      if (form === "range" && !validRange(choice)) add("bad_range", key);
      if (form === "list" && (!Array.isArray(choice.values) || choice.values.length < 1 || choice.values.length > 64
        || [...choice.values].some((item) => !isUnicodeString(item) || [...item].length > 256)
        || new Set(choice.values).size !== choice.values.length)) add("bad_list", key);

      const def = key === undefined ? undefined : defs.get(key);
      if (key !== undefined && !def) add("unknown_param", key);
      if (!def) continue;
      if (form === "list") {
        if ((def.type !== "enum" || def.multi === true) && def.type !== "string") add("form_mismatch", key);
        if (def.type === "enum" && Array.isArray(choice.values)
          && choice.values.some((item) => typeof item === "string" && !def.options.some((option) => option.value === item))) {
          add("value_not_an_option", key);
        }
      } else if (form === "range") {
        if (def.type !== "number") add("form_mismatch", key);
        else if ((typeof choice.min === "number" && choice.min < def.min)
          || (typeof choice.max === "number" && choice.max > def.max)) add("range_outside_bounds", key);
      } else if (form === "boolean" && def.type !== "boolean") add("form_mismatch", key);
    }
  }
  return issues;
}

/** Hash the points in declaration order */
export function interventionDeclarationHash(points: readonly InterventionPoint[]): Promise<SHA256> {
  return sha256(canonicalize(points));
}
