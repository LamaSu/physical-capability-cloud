import { describe, expect, it } from "vitest";
import { hashTypedData, recoverTypedDataAddress } from "viem";
import type { InterventionPoint, InterventionPointChoice, ParamDef, ResolvedParam } from "./contract-builder.js";
import {
  INTERVENTION_EIP712_DOMAIN,
  INTERVENTION_EIP712_TYPES,
  INTERVENTION_FAILURE_CODES,
  INTERVENTION_ISSUE_CODES,
  INTERVENTION_RECORD_SCHEMA,
  INTERVENTION_REFUSAL_CODES,
  INTERVENTION_SCHEMA,
  checkInterventionDeclaration,
  interventionDeclarationHash,
  interventionTypedData,
  interventionValueAllowed,
  isInterventionFailureReason,
  isInterventionMessage,
  isInterventionRecord,
} from "./intervention.js";
import type {
  InterventionIssueCode,
  InterventionMessage,
  InterventionRecord,
  InterventionVerdict,
} from "./intervention.js";

const GOLDEN_DIGEST = "0x94c1917b297cc38c48f6880e9e96bae177a7902e8919cd8953cce1d4c084092c";
const GOLDEN_SIGNATURE = "0x5d7c5993ba7f2905d6ddf17c4fb6e815bdce19b8ca78812fb294c9ac70c07a105b16a420cf202ab679e24a5578a2715b0bec47676fc6b40e4e4f60c2bf8930e61c";
const GOLDEN_ADDRESS = "0xc98809e93f76C56D4b5a1ad32e3859ba6b4a6B30";
const GOLDEN_DECLARATION_HASH = "sha256:88a724ceb6907af0f593abd947c5933c343b8984e9f6f3416ed1d4271801929f";

function message(overrides: Partial<InterventionMessage> = {}): InterventionMessage {
  return {
    schema: INTERVENTION_SCHEMA,
    jobId: "job-print-vector",
    pointId: "before_print",
    choices: [{ key: "infill", value: "25.5" }, { key: "material", value: "PLA" }],
    messageId: `0x${"31".repeat(32)}`,
    issuedAt: "2026-01-02T03:04:05.006Z",
    signer: GOLDEN_ADDRESS,
    signature: GOLDEN_SIGNATURE,
    ...overrides,
  };
}

const declaration: InterventionPoint[] = [
  {
    id: "prepare",
    at: "before_run",
    label: "Print settings",
    choices: [
      { paramKey: "material", form: "list", values: ["PLA", "PETG"] },
      { paramKey: "infill", form: "range", min: 10, max: 50, step: 0.25 },
      { paramKey: "supports", form: "boolean" },
    ],
  },
  {
    id: "finish",
    at: "before_run",
    label: "Finish choice",
    choices: [{ paramKey: "finish", form: "list", values: ["matte", "gloss"] }],
  },
];

const paramBase = { label: "Setting", required: true, order: 0, group: "Print" };
const definitions: ParamDef[] = [
  { ...paramBase, key: "material", type: "enum", options: [{ value: "PLA", label: "PLA" }, { value: "PETG", label: "PETG" }] },
  { ...paramBase, key: "infill", type: "number", min: 0, max: 100, step: 0.1 },
  { ...paramBase, key: "supports", type: "boolean" },
  { ...paramBase, key: "finish", type: "string" },
  { ...paramBase, key: "extras", type: "enum", multi: true, options: [{ value: "polish", label: "Polish" }] },
];
const params: ResolvedParam[] = definitions.map((def) => ({ def, visible: true, restricted: false }));

function point(overrides: Partial<InterventionPoint> = {}): InterventionPoint {
  return {
    id: "prepare",
    at: "before_run",
    label: "Print settings",
    choices: [{ paramKey: "supports", form: "boolean" }],
    ...overrides,
  };
}

function withChoice(choice: unknown): unknown[] {
  return [{ ...point(), choices: [choice] }];
}

function expectIssue(points: readonly unknown[], code: InterventionIssueCode, paramKey?: string): void {
  const issue = paramKey === undefined ? { code, point: 0 } : { code, point: 0, paramKey };
  expect(checkInterventionDeclaration(points, params)).toContainEqual(issue);
}

function record(overrides: Partial<InterventionRecord> = {}): InterventionRecord {
  return {
    schema: INTERVENTION_RECORD_SCHEMA,
    declarationHash: GOLDEN_DECLARATION_HASH,
    lateRead: "ok",
    entries: [{ message: message(), readAt: "before_run", verdict: "applied" }],
    ...overrides,
  };
}

describe("IA1 message shape", () => {
  it("accepts a valid message", () => {
    expect(isInterventionMessage(message())).toBe(true);
  });

  const fields: (keyof InterventionMessage)[] = ["schema", "jobId", "pointId", "choices", "messageId", "issuedAt", "signer", "signature"];
  it.each(fields)("rejects missing %s", (field) => {
    const input: Partial<InterventionMessage> = message();
    delete input[field];
    expect(isInterventionMessage(input)).toBe(false);
  });

  it("rejects an extra field", () => {
    expect(isInterventionMessage({ ...message(), extra: true })).toBe(false);
  });

  const malformed: [keyof InterventionMessage, unknown][] = [
    ["schema", "pcc.intervention.v2"],
    ["jobId", ""],
    ["pointId", "Before_print"],
    ["choices", []],
    ["messageId", `0x${"AB".repeat(32)}`],
    ["issuedAt", "2026-01-02T03:04:05Z"],
    ["signer", "0x1234"],
    ["signature", "0x1234"],
  ];
  it.each(malformed)("rejects malformed %s", (field, value) => {
    expect(isInterventionMessage({ ...message(), [field]: value })).toBe(false);
  });

  it("rejects unsorted choice keys", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "z", value: "1" }, { key: "a", value: "2" }] }))).toBe(false);
  });

  it("rejects repeated choice keys", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "a", value: "1" }, { key: "a", value: "2" }] }))).toBe(false);
  });

  it("rejects a lone surrogate in a choice value", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "a", value: "\ud800" }] }))).toBe(false);
  });

  it.each([null, [], "message", 5])("rejects a non-object envelope %j", (input) => {
    expect(isInterventionMessage(input)).toBe(false);
  });

  it("counts job and value lengths in code points", () => {
    expect(isInterventionMessage(message({ jobId: "\ud83d\ude80".repeat(128), choices: [{ key: "a", value: "\ud83d\ude80".repeat(256) }] }))).toBe(true);
  });

  it("rejects a job longer than the limit", () => {
    expect(isInterventionMessage(message({ jobId: "\ud83d\ude80".repeat(129) }))).toBe(false);
  });

  it("rejects a value longer than the limit", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "a", value: "\ud83d\ude80".repeat(257) }] }))).toBe(false);
  });

  it("accepts an empty choice value", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "a", value: "" }] }))).toBe(true);
  });

  it("orders keys by code units", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "Z", value: "1" }, { key: "_", value: "2" }, { key: "a", value: "3" }] }))).toBe(true);
  });

  it("uses code units for supplementary keys", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "\ud800\udc00", value: "1" }, { key: "\ue000", value: "2" }] }))).toBe(true);
  });

  it.each([
    ["empty key", [{ key: "", value: "1" }]],
    ["extra choice key", [{ key: "a", value: "1", extra: true }]],
    ["missing choice value", [{ key: "a" }]],
    ["non-string choice value", [{ key: "a", value: 1 }]],
    ["array choice", [["a", "1"]]],
    ["null choice", [null]],
  ])("rejects %s", (_name, choices) => {
    expect(isInterventionMessage({ ...message(), choices })).toBe(false);
  });

  it("accepts exactly thirty-two choices", () => {
    const choices = Array.from({ length: 32 }, (_, index) => ({ key: `key_${String(index).padStart(2, "0")}`, value: "1" }));
    expect(isInterventionMessage(message({ choices }))).toBe(true);
  });

  it("rejects thirty-three choices", () => {
    const choices = Array.from({ length: 33 }, (_, index) => ({ key: `key_${String(index).padStart(2, "0")}`, value: "1" }));
    expect(isInterventionMessage(message({ choices }))).toBe(false);
  });

  it.each(["2026-02-30T03:04:05.006Z", "2026-01-02T03:04:05.006+00:00", "2026-01-02T03:04:60.006Z", "2026-13-02T03:04:05.006Z"])("rejects invalid timestamp %s", (issuedAt) => {
    expect(isInterventionMessage(message({ issuedAt }))).toBe(false);
  });

  it.each(["jobId", "pointId", "signer", "signature", "messageId", "issuedAt", "schema"] as const)("rejects a lone surrogate in %s", (field) => {
    expect(isInterventionMessage({ ...message(), [field]: "\udfff" })).toBe(false);
  });

  it.each(["pointId", "messageId", "signer", "signature"] as const)("rejects a final newline in %s", (field) => {
    const input = message();
    expect(isInterventionMessage({ ...input, [field]: `${input[field]}\n` })).toBe(false);
  });

  it("rejects a lone surrogate in a choice key", () => {
    expect(isInterventionMessage(message({ choices: [{ key: "a\ud800", value: "1" }] }))).toBe(false);
  });

  it("accepts null-prototype envelopes", () => {
    expect(isInterventionMessage(Object.assign(Object.create(null), message()))).toBe(true);
  });

  it("rejects an extended-year timestamp", () => {
    expect(isInterventionMessage(message({ issuedAt: "+010000-01-01T00:00:00.000Z" }))).toBe(false);
  });

  it("rejects choices behind a changing getter", () => {
    let reads = 0;
    const input = message();
    const many = Array.from({ length: 40 }, (_, index) => ({ key: `key_${String(index).padStart(2, "0")}`, value: "1" }));
    Object.defineProperty(input, "choices", {
      enumerable: true,
      get: () => ++reads <= 3 ? [{ key: "a", value: "1" }] : many,
    });
    expect(isInterventionMessage(input)).toBe(false);
  });

  it("rejects a message getter that throws", () => {
    const input = message();
    Object.defineProperty(input, "jobId", { enumerable: true, get: () => { throw new Error("unreadable"); } });
    expect(isInterventionMessage(input)).toBe(false);
  });

  it("rejects a revoked message proxy", () => {
    const input = Proxy.revocable(message(), {});
    input.revoke();
    expect(isInterventionMessage(input.proxy)).toBe(false);
  });

  it("rejects a valid job identifier behind a getter", () => {
    const input = message();
    Object.defineProperty(input, "jobId", { enumerable: true, get: () => "job-print-vector" });
    expect(isInterventionMessage(input)).toBe(false);
  });

  it("rejects a choice value behind a getter", () => {
    const choice = { key: "a", value: "1" };
    Object.defineProperty(choice, "value", { enumerable: true, get: () => "1" });
    expect(isInterventionMessage(message({ choices: [choice] }))).toBe(false);
  });

  it("reads choice indexes instead of their iterator", () => {
    const choices = [{ key: "a", value: 1 }];
    Object.defineProperty(choices, Symbol.iterator, {
      value: function* () { yield { key: "a", value: "1" }; },
    });
    expect(isInterventionMessage({ ...message(), choices })).toBe(false);
  });

  it("rejects an oversized choice list on its first descriptor read", () => {
    let reads = 0;
    const input = message();
    const many = Array.from({ length: 40 }, (_, index) => ({ key: `key_${String(index).padStart(2, "0")}`, value: "1" }));
    const choices = () => ++reads === 1 ? many : input.choices;
    const proxy = new Proxy(input, {
      get: (target, key, receiver) => key === "choices" ? choices() : Reflect.get(target, key, receiver),
      getOwnPropertyDescriptor: (target, key) => key === "choices"
        ? { ...Reflect.getOwnPropertyDescriptor(target, key), value: choices() }
        : Reflect.getOwnPropertyDescriptor(target, key),
    });
    expect(isInterventionMessage(proxy)).toBe(false);
  });

  it("uses the first choice length through every index", () => {
    let reads = 0;
    const choices = new Proxy([{ key: "a", value: "1" }, { key: "b", value: 1 }], {
      get: (target, key, receiver) => key === "length" ? (++reads === 1 ? 2 : 1) : Reflect.get(target, key, receiver),
      getOwnPropertyDescriptor: (target, key) => key === "length"
        ? { ...Reflect.getOwnPropertyDescriptor(target, key), value: ++reads === 1 ? 2 : 1 }
        : Reflect.getOwnPropertyDescriptor(target, key),
    });
    expect(isInterventionMessage({ ...message(), choices })).toBe(false);
  });

  it("rejects a choice index behind a getter", () => {
    const choices = [{ key: "a", value: "1" }];
    Object.defineProperty(choices, "0", { enumerable: true, get: () => ({ key: "a", value: "1" }) });
    expect(isInterventionMessage(message({ choices }))).toBe(false);
  });

  it("uses the descriptor length behind a steady choice proxy", () => {
    const choices = new Proxy([{ key: "a", value: "1" }, { key: "b", value: 5 }], {
      get: (target, key, receiver) => key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    expect(isInterventionMessage({ ...message(), choices })).toBe(false);
  });
});

describe("IA2 signed data", () => {
  function signedFields(input: InterventionMessage) {
    return {
      schema: input.schema,
      jobId: input.jobId,
      pointId: input.pointId,
      choices: input.choices,
      messageId: input.messageId,
      issuedAt: input.issuedAt,
    };
  }

  function expectTypedCopy(input: InterventionMessage, choices: InterventionMessage["choices"], expected = message()): void {
    expect(isInterventionMessage(input)).toBe(true);
    const typed = interventionTypedData(input).message;
    expect(typed).toEqual(signedFields(expected));
    expect(typed).not.toBe(input);
    expect(typed.choices).not.toBe(choices);
    for (let index = 0; index < expected.choices.length; index += 1) {
      expect(typed.choices[index]).not.toBe(Reflect.getOwnPropertyDescriptor(choices, String(index))?.value);
    }
  }

  it("matches the fixed digest and recovers the public address", async () => {
    const data = interventionTypedData(message());
    expect(hashTypedData(data)).toBe(GOLDEN_DIGEST);
    const address = await recoverTypedDataAddress({ ...data, signature: GOLDEN_SIGNATURE });
    expect(address.toLowerCase()).toBe(GOLDEN_ADDRESS.toLowerCase());
  });

  const changes: [string, Partial<InterventionMessage>][] = [
    ["schema", { schema: "pcc.intervention.v2" as typeof INTERVENTION_SCHEMA }],
    ["jobId", { jobId: "job-print-other" }],
    ["pointId", { pointId: "other_point" }],
    ["choices", { choices: [{ key: "infill", value: "26" }, { key: "material", value: "PLA" }] }],
    ["messageId", { messageId: `0x${"32".repeat(32)}` }],
    ["issuedAt", { issuedAt: "2026-01-02T03:04:05.007Z" }],
  ];
  it.each(changes)("binds the signed field %s", (_field, change) => {
    expect(hashTypedData(interventionTypedData(message(change)))).not.toBe(GOLDEN_DIGEST);
  });

  it("pins the domain and ordered type fields", () => {
    expect(INTERVENTION_EIP712_DOMAIN).toEqual({ name: "PCC Intervention", version: "1" });
    expect(INTERVENTION_EIP712_TYPES).toEqual({
      Intervention: [
        { name: "schema", type: "string" },
        { name: "jobId", type: "string" },
        { name: "pointId", type: "string" },
        { name: "choices", type: "Choice[]" },
        { name: "messageId", type: "bytes32" },
        { name: "issuedAt", type: "string" },
      ],
      Choice: [{ name: "key", type: "string" }, { name: "value", type: "string" }],
    });
  });

  it("copies all signed objects and leaves out the envelope fields", () => {
    const input = message();
    const data = interventionTypedData(input);
    expect(Object.keys(data).sort()).toEqual(["domain", "message", "primaryType", "types"]);
    expect(data.primaryType).toBe("Intervention");
    expect(Object.keys(data.message).sort()).toEqual(["choices", "issuedAt", "jobId", "messageId", "pointId", "schema"]);
    expect(data.message).not.toBe(input);
    expect(data.message.choices).not.toBe(input.choices);
    expect(data.message.choices[0]).not.toBe(input.choices[0]);
    expect(data.message.choices[1]).not.toBe(input.choices[1]);
    input.choices[0].value = "99";
    expect(hashTypedData(data)).toBe(GOLDEN_DIGEST);
  });

  it("keeps signer and signature outside the digest", () => {
    const input = message({ signer: `0x${"11".repeat(20)}`, signature: `0x${"22".repeat(65)}` });
    expect(hashTypedData(interventionTypedData(input))).toBe(GOLDEN_DIGEST);
  });

  it("ignores an own map and iterator while copying choices", () => {
    const input = message();
    const choices = input.choices;
    Object.defineProperty(choices, "map", { value: () => [{ key: "other", value: "other" }] });
    Object.defineProperty(choices, Symbol.iterator, {
      value: function* () { yield { key: "other", value: "other" }; },
    });
    expectTypedCopy(input, choices);
  });

  it("ignores an own map returning its choices", () => {
    const input = message();
    const choices = input.choices;
    Object.defineProperty(choices, "map", { value: () => choices });
    expectTypedCopy(input, choices);
  });

  it("ignores an own species constructor while copying choices", () => {
    const input = message();
    const choices = input.choices;
    class ReplacedChoices extends Array<InterventionMessage["choices"][number]> {
      constructor() {
        super();
        this.push({ key: "other", value: "other" });
        Object.freeze(this);
      }
    }
    Object.defineProperty(choices, "constructor", { value: { [Symbol.species]: ReplacedChoices } });
    expectTypedCopy(input, choices);
  });

  it("copies choice indexes and length from descriptors behind a steady proxy", () => {
    const choices = new Proxy(message().choices, {
      get: (target, key, receiver) => key === "0" ? { key: "other", value: "other" }
        : key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    expectTypedCopy(message({ choices }), choices);
  });

  it("copies choice fields from descriptors despite a different key and surrogate", () => {
    const source = message();
    const first = new Proxy(source.choices[0], {
      get: (target, key, receiver) => key === "key" ? "other"
        : key === "value" ? "\ud800" : Reflect.get(target, key, receiver),
    });
    const choices = [first, source.choices[1]];
    expectTypedCopy(message({ choices }), choices);
  });

  it("copies the descriptor value despite a longer value from a steady proxy", () => {
    const source = message();
    const first = new Proxy(source.choices[0], {
      get: (target, key, receiver) => key === "value" ? "x".repeat(300) : Reflect.get(target, key, receiver),
    });
    const choices = [first, source.choices[1]];
    expectTypedCopy(message({ choices }), choices);
  });

  it("copies signed fields from descriptors behind a steady message proxy", () => {
    const source = message();
    const other = new Map<PropertyKey, unknown>([
      ["schema", "pcc.intervention.v2"],
      ["jobId", "x".repeat(200)],
      ["pointId", "other_point"],
      ["choices", [{ key: "other", value: "other" }]],
      ["messageId", `0x${"32".repeat(32)}`],
      ["issuedAt", "2026-01-02T03:04:05.007Z"],
    ]);
    const input = new Proxy(source, {
      get: (target, key, receiver) => other.has(key) ? other.get(key) : Reflect.get(target, key, receiver),
    });
    expectTypedCopy(input, source.choices);
  });

  it("throws for every signed field without an own data value", () => {
    const fields = ["schema", "jobId", "pointId", "choices", "messageId", "issuedAt"] as const;
    for (const field of fields) {
      const accessor = message();
      const value = accessor[field];
      Object.defineProperty(accessor, field, { enumerable: true, get: () => value });
      expect(isInterventionMessage(accessor)).toBe(false);
      expect(() => interventionTypedData(accessor)).toThrow(TypeError);
      const missing: Partial<InterventionMessage> = message();
      delete missing[field];
      expect(isInterventionMessage(missing)).toBe(false);
      expect(() => interventionTypedData(missing as InterventionMessage)).toThrow(TypeError);
    }
    for (const field of ["key", "value"] as const) {
      const accessor = message();
      const value = accessor.choices[0][field];
      Object.defineProperty(accessor.choices[0], field, { enumerable: true, get: () => value });
      expect(isInterventionMessage(accessor)).toBe(false);
      expect(() => interventionTypedData(accessor)).toThrow(TypeError);
      const choice: Partial<InterventionMessage["choices"][number]> = { key: "a", value: "1" };
      delete choice[field];
      const missing = { ...message(), choices: [choice] } as InterventionMessage;
      expect(isInterventionMessage(missing)).toBe(false);
      expect(() => interventionTypedData(missing)).toThrow(TypeError);
    }
    for (const choices of [{ 0: { key: "a", value: "1" }, length: 1 }, [undefined], new Array(1)]) {
      const input = { ...message(), choices } as InterventionMessage;
      expect(isInterventionMessage(input)).toBe(false);
      expect(() => interventionTypedData(input)).toThrow(TypeError);
    }
  });

  it("reads each signed descriptor once without a get call", () => {
    const gets: string[] = [];
    const descriptors: string[] = [];
    function counted<T extends object>(target: T, name: string): T {
      return new Proxy(target, {
        get: (value, key, receiver) => {
          gets.push(`${name}:${String(key)}`);
          return Reflect.get(value, key, receiver);
        },
        getOwnPropertyDescriptor: (value, key) => {
          descriptors.push(`${name}:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(value, key);
        },
      });
    }
    const source = message();
    const choices = counted([
      counted(source.choices[0], "first"),
      counted(source.choices[1], "second"),
    ], "choices");
    const input = counted(message({ choices }), "message");
    expect(interventionTypedData(input).message).toEqual(signedFields(source));
    expect(gets).toEqual([]);
    expect(descriptors.sort()).toEqual([
      "message:schema", "message:jobId", "message:pointId", "message:choices", "message:messageId", "message:issuedAt",
      "choices:length", "choices:0", "choices:1", "first:key", "first:value", "second:key", "second:value",
    ].sort());
  });

  it("copies signed values without judging them or requiring envelope fields", () => {
    const changed = message({ schema: "pcc.intervention.v2" as typeof INTERVENTION_SCHEMA });
    expect(interventionTypedData(changed).message).toEqual(signedFields(changed));
    const partial: Partial<InterventionMessage> = message();
    delete partial.signer;
    delete partial.signature;
    expect(interventionTypedData(partial as InterventionMessage).message).toEqual(signedFields(message()));
    for (const value of ["x".repeat(300), "\ud800"]) {
      const input = message({ choices: [{ key: "a", value }] });
      expect(interventionTypedData(input).message).toEqual(signedFields(input));
    }
  });

  it("rejects an object choice length without calling valueOf", () => {
    let calls = 0;
    const length = { valueOf: () => { calls += 1; return 2; } };
    const choices = new Proxy(message().choices, {
      getOwnPropertyDescriptor: (target, key) => key === "length"
        ? { value: length, writable: true, enumerable: false, configurable: false }
        : Reflect.getOwnPropertyDescriptor(target, key),
    });
    const input = message({ choices });
    expect(isInterventionMessage(input)).toBe(false);
    expect(() => interventionTypedData(input)).toThrow(TypeError);
    expect(calls).toBe(0);
  });

  it("rejects invalid choice lengths before reading any index", () => {
    for (const length of ["2", 1.5, -1, 2 ** 53]) {
      const descriptors: PropertyKey[] = [];
      const choices = new Proxy(message().choices, {
        getOwnPropertyDescriptor: (target, key) => {
          descriptors.push(key);
          return key === "length"
            ? { value: length, writable: true, enumerable: false, configurable: false }
            : Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      const input = message({ choices });
      expect(isInterventionMessage(input)).toBe(false);
      descriptors.length = 0;
      expect(() => interventionTypedData(input)).toThrow(TypeError);
      expect(descriptors).toEqual(["length"]);
    }
  });

  it("rejects a function choice with own key and value properties", () => {
    const input = message();
    input.choices[0] = Object.assign(function choice() {}, input.choices[0]);
    expect(isInterventionMessage(input)).toBe(false);
    expect(() => interventionTypedData(input)).toThrow(TypeError);
  });

  it("copies an empty choice array without judging its length as a message", () => {
    const input = message({ choices: [] });
    expect(isInterventionMessage(input)).toBe(false);
    const typed = interventionTypedData(input).message;
    expect(typed).toEqual(signedFields(input));
    expect(typed.choices).not.toBe(input.choices);
  });
});

describe("IA3 records and reasons", () => {
  it("accepts a valid record", () => {
    expect(isInterventionRecord(record())).toBe(true);
  });

  const verdicts: [InterventionVerdict, "before_run" | "report"][] = [
    ["applied", "before_run"],
    ["late", "report"],
    ["refused:bad_shape", "before_run"],
    ["refused:wrong_job", "before_run"],
    ["refused:bad_signature", "report"],
    ["refused:not_buyer", "report"],
    ["refused:shared", "before_run"],
  ];
  it.each(verdicts)("accepts verdict %s", (verdict, readAt) => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: message(), verdict, readAt }] })).toBe(true);
  });

  it.each([
    "intervention_unavailable",
    "intervention_refused:undeclared_point",
    "intervention_refused:undeclared_key",
    "intervention_refused:value_not_allowed",
    "intervention_refused:duplicate_point",
  ])("accepts failure reason %s", (reason) => {
    expect(isInterventionFailureReason(reason)).toBe(true);
  });

  it("rejects an unknown verdict", () => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: message(), readAt: "before_run", verdict: "refused:unknown" }] })).toBe(false);
  });

  it("rejects an unknown failure reason", () => {
    expect(isInterventionFailureReason("intervention_refused:unknown")).toBe(false);
  });

  it("pins the closed code lists", () => {
    expect(INTERVENTION_REFUSAL_CODES).toEqual(["bad_shape", "wrong_job", "bad_signature", "not_buyer", "shared"]);
    expect(INTERVENTION_FAILURE_CODES).toEqual(["undeclared_point", "undeclared_key", "value_not_allowed", "duplicate_point"]);
  });

  it.each(["schema", "declarationHash", "lateRead", "entries"] as const)("rejects a record missing %s", (field) => {
    const input: Partial<InterventionRecord> = record();
    delete input[field];
    expect(isInterventionRecord(input)).toBe(false);
  });

  it.each([
    ["schema", "pcc.intervention-record.v2"],
    ["declarationHash", `sha256:${"AB".repeat(32)}`],
    ["lateRead", "failed"],
    ["entries", {}],
  ])("rejects malformed record %s", (field, value) => {
    expect(isInterventionRecord({ ...record(), [String(field)]: value })).toBe(false);
  });

  it("rejects an extra record field", () => {
    expect(isInterventionRecord({ ...record(), extra: true })).toBe(false);
  });

  it.each([null, [], "record"])("rejects a non-object record %j", (value) => {
    expect(isInterventionRecord(value)).toBe(false);
  });

  it("accepts no entries and an unavailable late read", () => {
    expect(isInterventionRecord(record({ entries: [], lateRead: "unavailable" }))).toBe(true);
  });

  it.each(["message", "readAt", "verdict"] as const)("rejects an entry missing %s", (field) => {
    const entry: Partial<InterventionRecord["entries"][number]> = { message: message(), readAt: "before_run", verdict: "applied" };
    delete entry[field];
    expect(isInterventionRecord({ ...record(), entries: [entry] })).toBe(false);
  });

  it("rejects an extra entry field", () => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: message(), readAt: "before_run", verdict: "applied", extra: true }] })).toBe(false);
  });

  it("rejects an unknown read boundary", () => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: message(), readAt: "during_run", verdict: "applied" }] })).toBe(false);
  });

  it.each([["applied", "report"], ["late", "before_run"]])("rejects %s at %s", (verdict, readAt) => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: message(), readAt, verdict }] })).toBe(false);
  });

  it.each([null, 1, "invalid", [], { malformed: true }])("accepts any bad-shape message %j", (input) => {
    expect(isInterventionRecord(record({ entries: [{ message: input, readAt: "report", verdict: "refused:bad_shape" }] }))).toBe(true);
  });

  it.each(["applied", "late", "refused:wrong_job", "refused:bad_signature", "refused:not_buyer", "refused:shared"])("requires a shaped message for %s", (verdict) => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: null, readAt: verdict === "late" ? "report" : "before_run", verdict }] })).toBe(false);
  });

  it("rejects repeated message identity regardless of signature case", () => {
    const first = message();
    const second = message({ signature: `0x${first.signature.slice(2).toUpperCase()}` });
    expect(isInterventionRecord(record({ entries: [
      { message: first, readAt: "before_run", verdict: "applied" },
      { message: second, readAt: "report", verdict: "late" },
    ] }))).toBe(false);
  });

  it("allows one identifier with distinct signatures", () => {
    expect(isInterventionRecord(record({ entries: [
      { message: message(), readAt: "before_run", verdict: "applied" },
      { message: message({ signature: `0x${"11".repeat(65)}` }), readAt: "report", verdict: "late" },
    ] }))).toBe(true);
  });

  it("allows one signature with distinct identifiers", () => {
    expect(isInterventionRecord(record({ entries: [
      { message: message(), readAt: "before_run", verdict: "applied" },
      { message: message({ messageId: `0x${"32".repeat(32)}` }), readAt: "report", verdict: "late" },
    ] }))).toBe(true);
  });

  it.each([null, undefined, 1, {}, "", "unavailable", "refused:shared"])("rejects another failure shape %j", (reason) => {
    expect(isInterventionFailureReason(reason)).toBe(false);
  });

  it("rejects an unknown read boundary on a refused entry", () => {
    expect(isInterventionRecord({ ...record(), entries: [{ message: message(), readAt: "during_run", verdict: "refused:wrong_job" }] })).toBe(false);
  });

  it("rejects repeated bad-shape identity regardless of identifier case", () => {
    expect(isInterventionRecord(record({ entries: [
      { message: { messageId: `0x${"ab".repeat(32)}`, signature: GOLDEN_SIGNATURE }, readAt: "before_run", verdict: "refused:bad_shape" },
      { message: { messageId: `0x${"AB".repeat(32)}`, signature: GOLDEN_SIGNATURE }, readAt: "report", verdict: "refused:bad_shape" },
    ] }))).toBe(false);
  });

  it("rejects an entry message behind a changing getter", () => {
    let reads = 0;
    const first = message();
    const second = message({ messageId: `0x${"32".repeat(32)}` });
    const entry = { message: second, readAt: "report", verdict: "late" };
    Object.defineProperty(entry, "message", { enumerable: true, get: () => ++reads === 1 ? first : second });
    expect(isInterventionRecord({ ...record(), entries: [record().entries[0], entry] })).toBe(false);
  });

  it("rejects a record getter that throws", () => {
    const input = record();
    Object.defineProperty(input, "lateRead", { enumerable: true, get: () => { throw new Error("unreadable"); } });
    expect(isInterventionRecord(input)).toBe(false);
  });

  it("rejects a revoked record proxy", () => {
    const input = Proxy.revocable(record(), {});
    input.revoke();
    expect(isInterventionRecord(input.proxy)).toBe(false);
  });

  it("rejects a revoked entry proxy", () => {
    const input = Proxy.revocable(record().entries[0], {});
    input.revoke();
    expect(isInterventionRecord(record({ entries: [input.proxy] }))).toBe(false);
  });

  it("rejects a revoked bad-shape message proxy", () => {
    const input = Proxy.revocable({}, {});
    input.revoke();
    expect(isInterventionRecord(record({ entries: [{ message: input.proxy, readAt: "report", verdict: "refused:bad_shape" }] }))).toBe(false);
  });

  it("rejects a valid late read behind a getter", () => {
    const input = record();
    Object.defineProperty(input, "lateRead", { enumerable: true, get: () => "ok" });
    expect(isInterventionRecord(input)).toBe(false);
  });

  it("reads entry indexes instead of their iterator", () => {
    const entries = [null];
    Object.defineProperty(entries, Symbol.iterator, {
      value: function* () { yield record().entries[0]; },
    });
    expect(isInterventionRecord({ ...record(), entries })).toBe(false);
  });

  it("deduplicates the identifier from its first descriptor read", () => {
    let reads = 0;
    const first = message();
    const second = message({ messageId: `0x${"32".repeat(32)}` });
    const identifier = () => ++reads === 1 ? first.messageId : second.messageId;
    const proxy = new Proxy(second, {
      get: (target, key, receiver) => key === "messageId" ? identifier() : Reflect.get(target, key, receiver),
      getOwnPropertyDescriptor: (target, key) => key === "messageId"
        ? { ...Reflect.getOwnPropertyDescriptor(target, key), value: identifier() }
        : Reflect.getOwnPropertyDescriptor(target, key),
    });
    expect(isInterventionRecord(record({ entries: [
      { message: first, readAt: "before_run", verdict: "applied" },
      { message: proxy, readAt: "report", verdict: "late" },
    ] }))).toBe(false);
  });

  it("uses the first entry length through every index", () => {
    let reads = 0;
    const entries = new Proxy([record().entries[0], null], {
      get: (target, key, receiver) => key === "length" ? (++reads === 1 ? 2 : 1) : Reflect.get(target, key, receiver),
      getOwnPropertyDescriptor: (target, key) => key === "length"
        ? { ...Reflect.getOwnPropertyDescriptor(target, key), value: ++reads === 1 ? 2 : 1 }
        : Reflect.getOwnPropertyDescriptor(target, key),
    });
    expect(isInterventionRecord({ ...record(), entries })).toBe(false);
  });

  it("rejects an entry read boundary behind a getter", () => {
    const entry = record().entries[0];
    Object.defineProperty(entry, "readAt", { enumerable: true, get: () => "before_run" });
    expect(isInterventionRecord(record({ entries: [entry] }))).toBe(false);
  });

  it("rejects an entry index behind a getter", () => {
    const entries = record().entries;
    Object.defineProperty(entries, "0", { enumerable: true, get: () => record().entries[0] });
    expect(isInterventionRecord(record({ entries }))).toBe(false);
  });

  it("uses the descriptor length behind a steady entry proxy", () => {
    const entries = new Proxy([record().entries[0], null], {
      get: (target, key, receiver) => key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    expect(isInterventionRecord({ ...record(), entries })).toBe(false);
  });

  it("allows repeated bad-shape identifiers behind getters", () => {
    const entries = Array.from({ length: 2 }, () => {
      const input = { messageId: message().messageId, signature: GOLDEN_SIGNATURE };
      Object.defineProperty(input, "messageId", { enumerable: true, get: () => message().messageId });
      return { message: input, readAt: "report", verdict: "refused:bad_shape" };
    });
    expect(isInterventionRecord({ ...record(), entries })).toBe(true);
  });

  it("allows repeated bad-shape signatures behind getters", () => {
    const entries = Array.from({ length: 2 }, () => {
      const input = { messageId: message().messageId, signature: GOLDEN_SIGNATURE };
      Object.defineProperty(input, "signature", { enumerable: true, get: () => GOLDEN_SIGNATURE });
      return { message: input, readAt: "report", verdict: "refused:bad_shape" };
    });
    expect(isInterventionRecord({ ...record(), entries })).toBe(true);
  });
});

describe("IA4 declaration validation", () => {
  it("accepts a complete declaration", () => {
    expect(checkInterventionDeclaration(declaration, params)).toEqual([]);
  });

  it("accepts an empty declaration", () => {
    expect(checkInterventionDeclaration([], params)).toEqual([]);
  });

  it("pins the ordered issue codes", () => {
    expect(INTERVENTION_ISSUE_CODES).toEqual([
      "bad_point", "bad_point_id", "duplicate_point_id", "bad_choices", "duplicate_param_key", "bad_range", "bad_list", "unknown_param", "form_mismatch", "range_outside_bounds", "value_not_an_option",
    ]);
  });

  it.each([null, [], "point", 3])("rejects a non-object point %j", (input) => {
    expectIssue([input], "bad_point");
  });

  it("rejects another read boundary", () => {
    expectIssue([{ ...point(), at: "report" }], "bad_point");
  });

  it.each(["", 4, null, "bad\ud800"])("rejects invalid label %j", (label) => {
    expectIssue([{ ...point(), label }], "bad_point");
  });

  it.each(["", "Prepare", "1prepare", "a-b", "a".repeat(65), "a\udfff", null])("rejects point id %j", (id) => {
    expectIssue([{ ...point(), id }], "bad_point_id");
  });

  it("rejects a point id with a final newline", () => {
    expectIssue([point({ id: "prepare\n" })], "bad_point_id");
  });

  it("reports a hole in the points array", () => {
    expectIssue(new Array(1), "bad_point");
  });

  it("accepts a point id at its maximum length", () => {
    expect(checkInterventionDeclaration([point({ id: `a${"0_".repeat(31)}z` })], params)).toEqual([]);
  });

  it("reports a repeated point id at the later index", () => {
    expect(checkInterventionDeclaration([point(), point()], params)).toContainEqual({ code: "duplicate_point_id", point: 1 });
  });

  it.each([null, {}, [], Array.from({ length: 33 }, () => ({ paramKey: "supports", form: "boolean" }))])("rejects invalid choices %j", (choices) => {
    expectIssue([{ ...point(), choices }], "bad_choices");
  });

  it.each([null, [], "choice", { paramKey: 5, form: "boolean" }, { paramKey: "bad\ud800", form: "boolean" }, { paramKey: "supports", form: "text" }])("rejects malformed choice %j", (choice) => {
    const key = choice !== null && typeof choice === "object" && "paramKey" in choice && typeof choice.paramKey === "string" ? choice.paramKey : undefined;
    expectIssue(withChoice(choice), "bad_choices", key);
  });

  it("reports the key of a malformed choice when available", () => {
    expectIssue(withChoice({ paramKey: "supports", form: "text" }), "bad_choices", "supports");
  });

  it("reports a repeated parameter key", () => {
    expectIssue([point({ choices: [{ paramKey: "supports", form: "boolean" }, { paramKey: "supports", form: "boolean" }] })], "duplicate_param_key", "supports");
  });

  const badRanges: [string, unknown, unknown, unknown][] = [
    ["reversed bounds", 20, 10, 1],
    ["zero step", 10, 20, 0],
    ["negative step", 10, 20, -1],
    ["excess precision", 0, 20, 0.1234567],
    ["small magnitude", 0.00001, 20, 1],
    ["small negative magnitude", -0.00001, 20, 1],
    ["unsafe integer", 0, Number.MAX_SAFE_INTEGER + 1, 1],
    ["infinite bound", 0, Infinity, 1],
    ["not a number", NaN, 20, 1],
    ["string number", "0", 20, 1],
  ];
  it.each(badRanges)("rejects range %s", (_name, min, max, step) => {
    expectIssue(withChoice({ paramKey: "infill", form: "range", min, max, step }), "bad_range", "infill");
  });

  it("accepts the smallest allowed magnitude", () => {
    expect(checkInterventionDeclaration(withChoice({ paramKey: "infill", form: "range", min: 0, max: 0.001, step: 0.0001 }), params)).toEqual([]);
  });

  it.each([
    ["missing values", undefined],
    ["empty values", []],
    ["too many values", Array.from({ length: 65 }, (_, index) => `value_${index}`)],
    ["duplicate values", ["PLA", "PLA"]],
    ["non-string value", [5]],
    ["too long value", ["x".repeat(257)]],
    ["lone surrogate", ["bad\udfff"]],
  ])("rejects list %s", (_name, values) => {
    expectIssue(withChoice({ paramKey: "finish", form: "list", values }), "bad_list", "finish");
  });

  it("accepts sixty-four distinct list options", () => {
    const values = Array.from({ length: 64 }, (_, index) => `value_${index}`);
    expect(checkInterventionDeclaration(withChoice({ paramKey: "finish", form: "list", values }), params)).toEqual([]);
  });

  it("rejects a hole in list values", () => {
    expectIssue(withChoice({ paramKey: "finish", form: "list", values: new Array(1) }), "bad_list", "finish");
  });

  it("counts list option length in code points", () => {
    expect(checkInterventionDeclaration(withChoice({ paramKey: "finish", form: "list", values: ["\ud83d\ude80".repeat(256), ""] }), params)).toEqual([]);
  });

  it("reports an unknown parameter", () => {
    expectIssue(withChoice({ paramKey: "missing", form: "boolean" }), "unknown_param", "missing");
  });

  it.each([
    { paramKey: "infill", form: "boolean" },
    { paramKey: "supports", form: "range", min: 0, max: 1, step: 1 },
    { paramKey: "supports", form: "list", values: ["true"] },
    { paramKey: "extras", form: "list", values: ["polish"] },
  ])("rejects form mismatch for $paramKey", (choice) => {
    expectIssue(withChoice(choice), "form_mismatch", choice.paramKey);
  });

  it.each([[-1, 50], [10, 101]])("rejects a range outside bounds %s to %s", (min, max) => {
    expectIssue(withChoice({ paramKey: "infill", form: "range", min, max, step: 1 }), "range_outside_bounds", "infill");
  });

  it("rejects a value outside an enum's options", () => {
    expectIssue(withChoice({ paramKey: "material", form: "list", values: ["ABS"] }), "value_not_an_option", "material");
  });

  it("uses only resolved definitions", () => {
    const resolved = params.map(({ def }) => ({ def })) as ResolvedParam[];
    expect(checkInterventionDeclaration(declaration, resolved)).toEqual([]);
  });

  it("reports independent issues across points and choices", () => {
    const issues = checkInterventionDeclaration([
      { ...point(), at: "report", id: "Bad", choices: [{ paramKey: "missing", form: "boolean" }] },
      point({ id: "second", choices: [{ paramKey: "infill", form: "range", min: -1, max: 101, step: 0 }] }),
    ], params);
    expect(issues).toEqual(expect.arrayContaining([
      { code: "bad_point", point: 0 },
      { code: "bad_point_id", point: 0 },
      { code: "unknown_param", point: 0, paramKey: "missing" },
      { code: "bad_range", point: 1, paramKey: "infill" },
      { code: "range_outside_bounds", point: 1, paramKey: "infill" },
    ]));
  });

  const decimalRange: InterventionPointChoice = { paramKey: "infill", form: "range", min: 0.1, max: 0.3, step: 0.1 };
  it.each(["0.1", "0.2", "0.3", "0.300000"])("accepts in-step value %s", (value) => {
    expect(interventionValueAllowed(decimalRange, value)).toBe(true);
  });

  it.each(["0.15", "0.25", "0", "0.4"])("rejects off-step or out-of-range value %s", (value) => {
    expect(interventionValueAllowed(decimalRange, value)).toBe(false);
  });

  it.each(["01", "+1", "1.", ".2", "2e-1", " 0.2", "0.2 ", "0.2\n", "0.2000000", "NaN", "Infinity", ""])("rejects non-decimal value %j", (value) => {
    expect(interventionValueAllowed(decimalRange, value)).toBe(false);
  });

  it("calculates negative ranges in exact millionths", () => {
    const choice: InterventionPointChoice = { paramKey: "infill", form: "range", min: -0.3, max: 0.3, step: 0.2 };
    expect(interventionValueAllowed(choice, "-0.1")).toBe(true);
    expect(interventionValueAllowed(choice, "0.1")).toBe(true);
    expect(interventionValueAllowed(choice, "0.3")).toBe(true);
    expect(interventionValueAllowed(choice, "0")).toBe(false);
  });

  it("calculates safely at the maximum integer bound", () => {
    const choice: InterventionPointChoice = { paramKey: "infill", form: "range", min: Number.MAX_SAFE_INTEGER - 1, max: Number.MAX_SAFE_INTEGER, step: 0.5 };
    expect(interventionValueAllowed(choice, "9007199254740990.5")).toBe(true);
    expect(interventionValueAllowed(choice, "9007199254740991.000000")).toBe(true);
    expect(interventionValueAllowed(choice, "9007199254740990.25")).toBe(false);
    expect(interventionValueAllowed(choice, "9007199254740991.000001")).toBe(false);
  });

  it.each(badRanges)("refuses values against invalid range %s", (_name, min, max, step) => {
    const choice = { paramKey: "infill", form: "range", min, max, step } as InterventionPointChoice;
    expect(interventionValueAllowed(choice, "10")).toBe(false);
  });

  it.each([["PLA", true], ["PETG", true], ["pla", false], ["ABS", false]] as const)("checks list value %s", (value, allowed) => {
    expect(interventionValueAllowed({ paramKey: "material", form: "list", values: ["PLA", "PETG"] }, value)).toBe(allowed);
  });

  it.each([["true", true], ["false", true], ["True", false], ["0", false], ["1", false], ["", false]] as const)("checks boolean value %j", (value, allowed) => {
    expect(interventionValueAllowed({ paramKey: "supports", form: "boolean" }, value)).toBe(allowed);
  });

  it("checks all descriptor list values behind a steady proxy", () => {
    const values = new Proxy(["PLA", "PETG"], {
      get: (target, key, receiver) => key === "0" ? "ABS"
        : key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    const choice: InterventionPointChoice = { paramKey: "material", form: "list", values };
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([]);
    expect(interventionValueAllowed(choice, "ABS")).toBe(false);
    expect(interventionValueAllowed(choice, "PLA")).toBe(true);
    expect(interventionValueAllowed(choice, "PETG")).toBe(true);
  });

  it("checks descriptor range numbers and form behind a steady proxy", () => {
    const source: InterventionPointChoice = { paramKey: "infill", form: "range", min: 10, max: 50, step: 0.25 };
    const other = new Map<PropertyKey, unknown>([["form", "boolean"], ["min", -10], ["max", 1000], ["step", 0.05]]);
    const choice = new Proxy(source, {
      get: (target, key, receiver) => other.has(key) ? other.get(key) : Reflect.get(target, key, receiver),
    });
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([]);
    for (const value of ["500", "5", "10.1", "true"]) {
      expect(interventionValueAllowed(choice, value)).toBe(false);
    }
    expect(interventionValueAllowed(choice, "10.25")).toBe(true);
    const negativeStep = new Proxy({ paramKey: "infill", form: "range", min: 0, max: 50, step: -5 } as InterventionPointChoice, {
      get: (target, key, receiver) => key === "step" ? 5 : Reflect.get(target, key, receiver),
    });
    expect(interventionValueAllowed(negativeStep, "10")).toBe(false);
  });

  it("checks descriptor list values even when the declaration refuses an option", () => {
    const values = new Proxy(["ABS"], {
      get: (target, key, receiver) => key === "0" ? "PLA" : Reflect.get(target, key, receiver),
    });
    const choice: InterventionPointChoice = { paramKey: "material", form: "list", values };
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([{ code: "value_not_an_option", point: 0, paramKey: "material" }]);
    expect(interventionValueAllowed(choice, "PLA")).toBe(false);
    expect(interventionValueAllowed(choice, "ABS")).toBe(true);
  });

  it("refuses every value when list values are a string", () => {
    const choice = { paramKey: "material", form: "list", values: "pla,petg" } as unknown as InterventionPointChoice;
    for (const value of ["pla", "petg", "pla,petg", "a,p"]) {
      expect(interventionValueAllowed(choice, value)).toBe(false);
    }
  });

  it("checks descriptor list form and values behind a steady choice proxy", () => {
    const choice = new Proxy({ paramKey: "material", form: "list", values: ["PLA"] } as InterventionPointChoice, {
      get: (target, key, receiver) => key === "form" ? "boolean"
        : key === "values" ? ["ABS"] : Reflect.get(target, key, receiver),
    });
    expect(interventionValueAllowed(choice, "true")).toBe(false);
    expect(interventionValueAllowed(choice, "ABS")).toBe(false);
    expect(interventionValueAllowed(choice, "PLA")).toBe(true);
  });

  const unreadableChoices: [string, () => InterventionPointChoice, string][] = [
    ["another prototype", () => Object.assign(Object.create({ inherited: true }), { paramKey: "material", form: "list", values: ["PLA"] }), "PLA"],
    ["non-enumerable values", () => {
      const choice: InterventionPointChoice = { paramKey: "material", form: "list", values: ["PLA"] };
      Object.defineProperty(choice, "values", { enumerable: false });
      return choice;
    }, "PLA"],
    ["accessor values", () => {
      const choice: InterventionPointChoice = { paramKey: "material", form: "list", values: ["PLA"] };
      Object.defineProperty(choice, "values", { enumerable: true, get: () => ["PLA"] });
      return choice;
    }, "PLA"],
    ["named list property", () => ({ paramKey: "material", form: "list", values: Object.assign(["PLA"], { extra: true }) }), "PLA"],
    ["symbol list property", () => ({ paramKey: "material", form: "list", values: Object.assign(["PLA"], { [Symbol("extra")]: true }) }), "PLA"],
    ["list array subclass", () => {
      class Values extends Array<string> {}
      const values = new Values();
      values.push("PLA");
      return { paramKey: "material", form: "list", values };
    }, "PLA"],
    ["accessor list element", () => {
      const values = ["PLA"];
      Object.defineProperty(values, "0", { enumerable: true, get: () => "PLA" });
      return { paramKey: "material", form: "list", values };
    }, "PLA"],
    ["accessor after a matching list element", () => {
      const values = ["PLA", "PETG"];
      Object.defineProperty(values, "1", { enumerable: true, get: () => "PETG" });
      return { paramKey: "material", form: "list", values };
    }, "PLA"],
    ["accessor range maximum", () => {
      const choice: InterventionPointChoice = { paramKey: "infill", form: "range", min: 10, max: 50, step: 0.25 };
      Object.defineProperty(choice, "max", { enumerable: true, get: () => 50 });
      return choice;
    }, "10.25"],
    ["revoked choice proxy", () => {
      const choice = Proxy.revocable({ paramKey: "supports", form: "boolean" } as InterventionPointChoice, {});
      choice.revoke();
      return choice.proxy;
    }, "true"],
  ];
  it.each(unreadableChoices)("refuses a value without throwing for %s", (_name, build, value) => {
    expect(interventionValueAllowed(build(), value)).toBe(false);
  });

  it.each([
    ["small extra number", 0.00005],
    ["large extra number", 1e16],
    ["extra lone surrogate", "\ud800"],
    ["plain extra property", true],
  ])("rejects a point with %s", (_name, extra) => {
    expect(checkInterventionDeclaration([{ ...point(), extra }], params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it.each([
    ["boolean values", { paramKey: "supports", form: "boolean", values: ["\ud800"] }],
    ["range small extra number", { paramKey: "infill", form: "range", min: 10, max: 20, step: 1, extra: 0.00005 }],
    ["list extra property", { paramKey: "finish", form: "list", values: ["matte"], extra: true }],
    ["range extra property", { paramKey: "infill", form: "range", min: 10, max: 20, step: 1, extra: true }],
    ["boolean extra property", { paramKey: "supports", form: "boolean", extra: true }],
    ["list range property", { paramKey: "finish", form: "list", values: ["matte"], min: 0 }],
    ["range list property", { paramKey: "infill", form: "range", min: 10, max: 20, step: 1, values: ["10"] }],
  ])("rejects a choice with %s", (_name, choice) => {
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([{ code: "bad_choices", point: 0, paramKey: choice.paramKey }]);
  });

  it("reports an extra property on the second point", () => {
    expect(checkInterventionDeclaration([point(), { ...point({ id: "second" }), extra: true }], params)).toEqual([{ code: "bad_point", point: 1 }]);
  });

  const invalidContainers: [string, () => unknown][] = [
    ["plain object", () => ({ first: point() })],
    ["valid point map", () => new Map([["prepare", point()]])],
    ["invalid point map", () => new Map([["k0", { invalid: true }]])],
    ["invalid point set", () => new Set([{ invalid: true }])],
    ["entries method", () => ({ entries: () => [["prepare", point()]] })],
    ["string", () => "points"],
    ["null", () => null],
    ["undefined", () => undefined],
    ["number", () => 1],
    ["valid point set", () => new Set([point()])],
    ["named array property", () => Object.assign([point()], { extra: true })],
    ["symbol array property", () => Object.assign([point()], { [Symbol("extra")]: true })],
    ["array subclass", () => { class Points extends Array<InterventionPoint> {} const input = new Points(); input.push(point()); return input; }],
    ["array without a prototype", () => Object.setPrototypeOf([point()], null)],
    ["revoked proxy", () => { const input = Proxy.revocable([point()], {}); input.revoke(); return input.proxy; }],
    ["revoked point proxy", () => { const input = Proxy.revocable(point(), {}); input.revoke(); return [input.proxy]; }],
    ["array keys trap", () => new Proxy([point()], { ownKeys: () => { throw new Error("unreadable"); } })],
  ];
  it.each(invalidContainers)("rejects the top-level %s", (_name, build) => {
    expect(checkInterventionDeclaration(build() as readonly unknown[], params)).toEqual([{ code: "bad_point", point: -1 }]);
  });

  it("rejects a class-instance point", () => {
    class DeclaredPoint {}
    expect(checkInterventionDeclaration([Object.assign(new DeclaredPoint(), point())], params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it("rejects a point with a custom prototype", () => {
    const input = Object.assign(Object.create({ inherited: true }), point());
    expect(checkInterventionDeclaration([input], params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it("rejects an accessor label", () => {
    const input = point();
    Object.defineProperty(input, "label", { enumerable: true, get: () => "Print settings" });
    expect(checkInterventionDeclaration([input], params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it("rejects a non-enumerable label", () => {
    const input = point();
    Object.defineProperty(input, "label", { enumerable: false });
    expect(checkInterventionDeclaration([input], params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it("rejects an accessor parameter key", () => {
    const choice = { paramKey: "supports", form: "boolean" };
    Object.defineProperty(choice, "paramKey", { enumerable: true, get: () => "supports" });
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects a named property on list values", () => {
    const values = Object.assign(["matte"], { extra: true });
    expect(checkInterventionDeclaration(withChoice({ paramKey: "finish", form: "list", values }), params)).toEqual([{ code: "bad_list", point: 0, paramKey: "finish" }]);
  });

  it("rejects a named property on choices", () => {
    const choices = Object.assign([{ paramKey: "supports", form: "boolean" }], { extra: true });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects an accessor list element", () => {
    const values = ["matte"];
    Object.defineProperty(values, "0", { enumerable: true, get: () => "matte" });
    expect(checkInterventionDeclaration(withChoice({ paramKey: "finish", form: "list", values }), params)).toEqual([{ code: "bad_list", point: 0, paramKey: "finish" }]);
  });

  it("rejects a symbol property on a point", () => {
    expect(checkInterventionDeclaration([{ ...point(), [Symbol("extra")]: true }], params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it("rejects a hole in choices without a parameter key", () => {
    expect(checkInterventionDeclaration([{ ...point(), choices: new Array(1) }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects choices from an array subclass", () => {
    class Choices extends Array<InterventionPointChoice> {}
    const choices = new Choices();
    choices.push({ paramKey: "supports", form: "boolean" });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects list values without a prototype", () => {
    const values = Object.setPrototypeOf(["matte"], null);
    expect(checkInterventionDeclaration(withChoice({ paramKey: "finish", form: "list", values }), params)).toEqual([{ code: "bad_list", point: 0, paramKey: "finish" }]);
  });

  it("accepts a null-prototype point", () => {
    expect(checkInterventionDeclaration([Object.assign(Object.create(null), point())], params)).toEqual([]);
  });

  it("rejects a declaration while an inherited serializer is present", () => {
    let answer: ReturnType<typeof checkInterventionDeclaration> = [];
    try {
      Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value: () => ({}) });
      answer = checkInterventionDeclaration(declaration, params);
    } finally {
      Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    expect(answer).toEqual([{ code: "bad_point", point: -1 }]);
  });

  it("accepts the declaration after the inherited serializer is removed", () => {
    expect(checkInterventionDeclaration(declaration, params)).toEqual([]);
  });

  it("rejects a choice with another prototype", () => {
    const choice = Object.assign(Object.create({ inherited: true }), { paramKey: "supports", form: "boolean" });
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects a non-enumerable parameter key", () => {
    const choice = { paramKey: "supports", form: "boolean" };
    Object.defineProperty(choice, "paramKey", { enumerable: false });
    expect(checkInterventionDeclaration(withChoice(choice), params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects a point index behind a getter", () => {
    const points = [point()];
    Object.defineProperty(points, "0", { enumerable: true, get: () => point() });
    expect(checkInterventionDeclaration(points, params)).toEqual([{ code: "bad_point", point: 0 }]);
  });

  it("rejects a choice index behind a getter", () => {
    const choices = [{ paramKey: "supports", form: "boolean" }];
    Object.defineProperty(choices, "0", { enumerable: true, get: () => ({ paramKey: "supports", form: "boolean" }) });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  const invalidPointsWithBadLabels: [string, () => unknown[]][] = [
    ["array subclass", () => {
      class Points extends Array<InterventionPoint> {}
      const points = new Points();
      points.push(point({ label: "" }));
      return points;
    }],
    ["named property", () => Object.assign([point({ label: "" })], { extra: true })],
    ["symbol key", () => Object.assign([point({ label: "" })], { [Symbol("extra")]: true })],
  ];
  it.each(invalidPointsWithBadLabels)("rejects top-level %s before an invalid point", (_name, build) => {
    expect(checkInterventionDeclaration(build(), params)).toEqual([{ code: "bad_point", point: -1 }]);
  });

  it("rejects a symbol key on choices", () => {
    const choices = Object.assign([{ paramKey: "supports", form: "boolean" }], { [Symbol("extra")]: true });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects a negative index key on choices", () => {
    const choices = Object.assign([{ paramKey: "supports", form: "boolean" }], { "-1": true });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it.each(["01", "1.5"])("rejects a non-index choice key %s below the length", (key) => {
    const choices = Object.assign([
      { paramKey: "material", form: "list", values: ["PLA"] },
      { paramKey: "supports", form: "boolean" },
    ], { [key]: true });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0 }]);
  });

  it("rejects a symbol key on list values", () => {
    const values = Object.assign(["PLA"], { [Symbol("extra")]: true });
    expect(checkInterventionDeclaration(withChoice({ paramKey: "material", form: "list", values }), params)).toEqual([{ code: "bad_list", point: 0, paramKey: "material" }]);
  });

  it("rejects the largest unsigned index key on list values", () => {
    const values = Object.assign(["PLA"], { "4294967295": true });
    expect(checkInterventionDeclaration(withChoice({ paramKey: "material", form: "list", values }), params)).toEqual([{ code: "bad_list", point: 0, paramKey: "material" }]);
  });

  it("checks the second point despite a shorter length from a steady proxy", () => {
    const points = new Proxy([point(), point({ id: "second", label: "" })], {
      get: (target, key, receiver) => key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    expect(checkInterventionDeclaration(points, params)).toEqual([{ code: "bad_point", point: 1 }]);
  });

  it("checks all list values despite a shorter length from a steady proxy", () => {
    const values = new Proxy(["PLA", "PETG"], {
      get: (target, key, receiver) => key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    expect(checkInterventionDeclaration(withChoice({ paramKey: "material", form: "list", values }), params)).toEqual([]);
  });

  it("checks the second choice despite a shorter length from a steady proxy", () => {
    const choices = new Proxy([
      { paramKey: "material", form: "list", values: ["PLA"] },
      { paramKey: "supports", form: "boolean", extra: true },
    ], {
      get: (target, key, receiver) => key === "length" ? 1 : Reflect.get(target, key, receiver),
    });
    expect(checkInterventionDeclaration([{ ...point(), choices }], params)).toEqual([{ code: "bad_choices", point: 0, paramKey: "supports" }]);
  });
});

describe("IA5 declaration hash", () => {
  it("matches the fixed declaration golden", async () => {
    expect(await interventionDeclarationHash(declaration)).toBe(GOLDEN_DECLARATION_HASH);
  });

  it("preserves declaration order", async () => {
    expect(await interventionDeclarationHash([...declaration].reverse())).not.toBe(GOLDEN_DECLARATION_HASH);
  });

  it("uses canonical object key order", async () => {
    const points = declaration.map((entry) => ({ choices: entry.choices, label: entry.label, at: entry.at, id: entry.id }));
    expect(await interventionDeclarationHash(points)).toBe(GOLDEN_DECLARATION_HASH);
  });

  it("returns a rejecting promise when canonicalization refuses the declaration", async () => {
    let result: Promise<unknown> | undefined;
    const points = [{ ...point(), extra: 1e16 }];
    expect(() => { result = interventionDeclarationHash(points); }).not.toThrow();
    expect(result).toBeInstanceOf(Promise);
    await expect(result).rejects.toThrow();
  });
});
