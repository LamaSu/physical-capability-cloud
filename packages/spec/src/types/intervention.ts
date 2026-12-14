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
const NO_VALUE = Symbol("missing data value");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && actual.every((key) => typeof key === "string" && keys.includes(key));
}

function descriptorValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (descriptor === undefined) return NO_VALUE;
  const data = Reflect.getOwnPropertyDescriptor(descriptor, "value");
  return data === undefined ? NO_VALUE : data.value;
}

function ownDataValue(value: object, key: PropertyKey): unknown {
  return descriptorValue(Reflect.getOwnPropertyDescriptor(value, key));
}

function requiredDataValue<T extends object, K extends keyof T>(value: T, key: K): T[K] {
  const member = ownDataValue(value, key);
  if (member === NO_VALUE) throw new TypeError("Expected an own data property");
  return member as T[K];
}

/** Read own data properties into a private copy */
function readObject(value: unknown, dataOnly = false): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  if (dataOnly) {
    const prototype = Reflect.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
  }
  const keys = Reflect.ownKeys(value);
  const result: Record<string, unknown> = Object.create(null);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (typeof key !== "string") return undefined;
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    const member = descriptorValue(descriptor);
    if (member === NO_VALUE || (dataOnly && descriptor?.enumerable !== true)) return undefined;
    result[key] = member;
  }
  return result;
}

/** Read array bounds without invoking an iterator */
function readArray(value: unknown, dataOnly = false): { value: unknown[]; length: number } | undefined {
  if (!Array.isArray(value)) return undefined;
  if (dataOnly && Reflect.getPrototypeOf(value) !== Array.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  const length = ownDataValue(value, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return undefined;
  if (dataOnly) {
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key === "length") continue;
      if (typeof key !== "string") return undefined;
      const position = Number(key);
      if (!Number.isInteger(position) || position < 0 || position >= length || String(position) !== key) return undefined;
    }
  }
  return { value, length };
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

function readMessage(value: unknown): { messageId: string; signature: string } | undefined {
  const message = readObject(value);
  if (!message || !hasExactlyKeys(message, MESSAGE_KEYS)) return undefined;
  if (message.schema !== INTERVENTION_SCHEMA
    || !isUnicodeString(message.jobId) || [...message.jobId].length < 1 || [...message.jobId].length > 128
    || !matches(message.pointId, POINT_ID)
    || !matches(message.messageId, /^0x[0-9a-f]{64}$/)
    || !isIssuedAt(message.issuedAt)
    || !matches(message.signer, /^0x[0-9a-fA-F]{40}$/)
    || !matches(message.signature, /^0x[0-9a-fA-F]{130}$/)) {
    return undefined;
  }
  const choices = readArray(message.choices);
  if (!choices || choices.length < 1 || choices.length > 32) return undefined;
  let previous: string | undefined;
  for (let index = 0; index < choices.length; index++) {
    const choice = readObject(ownDataValue(choices.value, String(index)));
    if (!choice || !hasExactlyKeys(choice, ["key", "value"])
      || !isUnicodeString(choice.key) || choice.key.length === 0
      || !isUnicodeString(choice.value) || [...choice.value].length > 256
      || (previous !== undefined && compareCodeUnits(previous, choice.key) >= 0)) {
      return undefined;
    }
    previous = choice.key;
  }
  return { messageId: message.messageId, signature: message.signature };
}

/** Check the complete message envelope */
export function isInterventionMessage(value: unknown): value is InterventionMessage {
  try {
    return readMessage(value) !== undefined;
  } catch {
    return false;
  }
}

/** Copy only the signed fields into typed data */
export function interventionTypedData(message: InterventionMessage) {
  const source = requiredDataValue(message, "choices");
  if (!Array.isArray(source)) throw new TypeError("Expected choices to be an array");
  const length = requiredDataValue(source, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    throw new TypeError("Expected a safe choices length");
  }
  const choices: InterventionChoice[] = [];
  for (let index = 0; index < length; index++) {
    const choice = requiredDataValue(source, index);
    if (choice === null || typeof choice !== "object") throw new TypeError("Expected a choice object");
    choices.push({ key: requiredDataValue(choice, "key"), value: requiredDataValue(choice, "value") });
  }
  return {
    domain: INTERVENTION_EIP712_DOMAIN,
    types: INTERVENTION_EIP712_TYPES,
    primaryType: "Intervention" as const,
    message: {
      schema: requiredDataValue(message, "schema"),
      jobId: requiredDataValue(message, "jobId"),
      pointId: requiredDataValue(message, "pointId"),
      choices,
      messageId: requiredDataValue(message, "messageId"),
      issuedAt: requiredDataValue(message, "issuedAt"),
    },
  };
}

/** Check the record and each distinct message */
export function isInterventionRecord(value: unknown): value is InterventionRecord {
  try {
    const record = readObject(value);
    if (!record || !hasExactlyKeys(record, ["schema", "declarationHash", "lateRead", "entries"])
      || record.schema !== INTERVENTION_RECORD_SCHEMA
      || !matches(record.declarationHash, /^sha256:[0-9a-f]{64}$/)
      || (record.lateRead !== "ok" && record.lateRead !== "unavailable")) return false;
    const entries = readArray(record.entries);
    if (!entries) return false;

    const seen = new Map<string, Set<string>>();
    for (let index = 0; index < entries.length; index++) {
      const entry = readObject(ownDataValue(entries.value, String(index)));
      if (!entry || !hasExactlyKeys(entry, ["message", "readAt", "verdict"])
        || (entry.readAt !== "before_run" && entry.readAt !== "report")) return false;
      const verdict = entry.verdict;
      if (verdict !== "applied" && verdict !== "late"
        && !INTERVENTION_REFUSAL_CODES.some((code) => verdict === `refused:${code}`)) return false;
      if ((verdict === "applied" && entry.readAt !== "before_run")
        || (verdict === "late" && entry.readAt !== "report")) return false;

      const identity = verdict === "refused:bad_shape" ? readIdentity(entry.message) : readMessage(entry.message);
      if (verdict !== "refused:bad_shape" && !identity) return false;
      if (identity) {
        const id = identity.messageId.toLowerCase();
        const signature = identity.signature.toLowerCase();
        const signatures = seen.get(id) ?? new Set<string>();
        if (signatures.has(signature)) return false;
        signatures.add(signature);
        seen.set(id, signatures);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function readIdentity(value: unknown): { messageId: string; signature: string } | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  Reflect.ownKeys(value);
  const messageId = ownDataValue(value, "messageId");
  const signature = ownDataValue(value, "signature");
  return typeof messageId === "string" && typeof signature === "string" ? { messageId, signature } : undefined;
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
  try {
    const data = readObject(choice, true);
    if (!data) return false;
    if (data.form === "list") {
      const values = readArray(data.values, true);
      if (!values) return false;
      let allowed = false;
      for (let index = 0; index < values.length; index++) {
        const item = ownDataValue(values.value, String(index));
        if (item === NO_VALUE) return false;
        if (item === value) allowed = true;
      }
      return allowed;
    }
    if (data.form === "boolean") return value === "true" || value === "false";
    if (data.form !== "range" || !validRange(data) || !matches(value, DECIMAL)) return false;
    const min = millionths(String(data.min));
    const max = millionths(String(data.max));
    const step = millionths(String(data.step));
    const actual = millionths(value);
    return actual >= min && actual <= max && (actual - min) % step === 0n;
  } catch {
    return false;
  }
}

/** Check declared points against resolved parameter definitions */
export function checkInterventionDeclaration(points: readonly unknown[], params: readonly ResolvedParam[]): InterventionIssue[] {
  try {
    const list = readArray(points, true);
    if (!list) return [{ code: "bad_point", point: -1 }];
    const issues: InterventionIssue[] = [];
    const ids = new Set<string>();
    const defs = new Map(params.map(({ def }) => [def.key, def]));
    for (let index = 0; index < list.length; index++) {
      const add = (code: InterventionIssueCode, paramKey?: string) => {
        issues.push(paramKey === undefined ? { code, point: index } : { code, point: index, paramKey });
      };
      const point = readObject(ownDataValue(list.value, String(index)), true);
      if (!point) {
        add("bad_point");
        continue;
      }
      if (!hasExactlyKeys(point, ["id", "at", "label", "choices"])
        || point.at !== "before_run" || !isUnicodeString(point.label) || point.label.length === 0) add("bad_point");
      if (!matches(point.id, POINT_ID)) add("bad_point_id");
      if (typeof point.id === "string") {
        if (ids.has(point.id)) add("duplicate_point_id");
        ids.add(point.id);
      }
      const choices = readArray(point.choices, true);
      if (!choices) {
        add("bad_choices");
        continue;
      }
      if (choices.length < 1 || choices.length > 32) add("bad_choices");
      const keys = new Set<string>();
      for (let position = 0; position < choices.length; position++) {
        const choice = readObject(ownDataValue(choices.value, String(position)), true);
        if (!choice) {
          add("bad_choices");
          continue;
        }
        const key = typeof choice.paramKey === "string" ? choice.paramKey : undefined;
        const form = choice.form;
        const fields = form === "list" ? ["paramKey", "form", "values"]
          : form === "range" ? ["paramKey", "form", "min", "max", "step"]
            : form === "boolean" ? ["paramKey", "form"] : undefined;
        if (!isUnicodeString(choice.paramKey) || !fields || !hasExactlyKeys(choice, fields)) {
          add("bad_choices", key);
        }
        if (key !== undefined) {
          if (keys.has(key)) add("duplicate_param_key", key);
          keys.add(key);
        }
        if (form === "range" && !validRange(choice)) add("bad_range", key);
        let values: unknown[] | undefined;
        if (form === "list") {
          const options = readArray(choice.values, true);
          let bad = !options || options.length < 1 || options.length > 64;
          if (options) {
            values = [];
            const seen = new Set<unknown>();
            for (let option = 0; option < options.length; option++) {
              const item = ownDataValue(options.value, String(option));
              values.push(item);
              if (!isUnicodeString(item) || [...item].length > 256 || seen.has(item)) bad = true;
              seen.add(item);
            }
          }
          if (bad) add("bad_list", key);
        }

        const def = key === undefined ? undefined : defs.get(key);
        if (key !== undefined && !def) add("unknown_param", key);
        if (!def) continue;
        if (form === "list") {
          if ((def.type !== "enum" || def.multi === true) && def.type !== "string") add("form_mismatch", key);
          if (def.type === "enum" && values
            && values.some((item) => typeof item === "string" && !def.options.some((option) => option.value === item))) {
            add("value_not_an_option", key);
          }
        } else if (form === "range") {
          if (def.type !== "number") add("form_mismatch", key);
          else if ((typeof choice.min === "number" && choice.min < def.min)
            || (typeof choice.max === "number" && choice.max > def.max)) add("range_outside_bounds", key);
        } else if (form === "boolean" && def.type !== "boolean") add("form_mismatch", key);
      }
    }
    if (issues.length === 0) canonicalize(points);
    return issues;
  } catch {
    return [{ code: "bad_point", point: -1 }];
  }
}

/** Hash the points in declaration order */
export async function interventionDeclarationHash(points: readonly InterventionPoint[]): Promise<SHA256> {
  return sha256(canonicalize(points));
}
