import { describe, expect, it } from "vitest";

import { draftContractTerms } from "../onboarding/intake/contract-draft.js";
import { CONTRACT_INTAKE_FIELDS } from "../onboarding/intake/contract-fields.js";
import { intakeValueHash } from "../onboarding/intake/confirmation.js";

const groups = ["inputs", "acceptance", "failure", "handover"] as const;
type Group = (typeof groups)[number];
type Problem = { path: string[]; reason: string };
type Entry =
  | { fieldId: string; status: "answered"; text: string }
  | { fieldId: string; status: "missing"; ifUnknown: unknown }
  | { fieldId: string; status: "unresolved"; reason: string };
type Body = {
  schema: "pcc.contract-draft.v1";
  version: number;
  supersedes: string | null;
  unsigned: true;
  sections: Record<Group, Entry[]>;
  rights: { status: "missing"; reason: "RIGHTS_NOT_STATED" };
  charging: { status: "unresolved"; method: string | null; reasons: string[]; description?: string };
  serverBound: ["fee", "payout"];
  unresolved: Problem[];
};

const sectionText: Record<Group, [string, string][]> = {
  inputs: [
    ["contract.inputs.files", "Supply an STL file and the job manifest."],
    ["contract.inputs.preparation", "Repair the mesh before submitting it."],
    ["contract.inputs.execution", "Upload the package, start the job, then poll until complete."],
    ["contract.inputs.queue", "Run one job at a time in submission order."],
    ["contract.inputs.runtime", "The adapter reports an estimate with an uncertainty range."],
    ["contract.inputs.buyerResponsibilities", "The buyer supplies the model and confirms material choice."],
  ],
  acceptance: [
    ["contract.acceptance.criteria", "Deliver the requested part within the agreed dimensional tolerance."],
    ["contract.acceptance.reviewProcess", "The approver reviews ambiguous inspection results."],
  ],
  failure: [
    ["contract.failure.retry", "The operator approves one retry after an equipment fault."],
    ["contract.failure.refund", "The operator reviews a refund after an undelivered job."],
    ["contract.failure.partialPayment", "Both parties must approve any partial delivery and settlement."],
    ["contract.failure.spoiledMaterial", "The operator replaces material spoiled by equipment failure."],
  ],
  handover: [
    ["contract.handover.outputs", "The kernel retrieves the result package using the job identifier."],
    ["contract.handover.delivery", "The buyer collects the packaged part by appointment."],
    ["contract.handover.responsibility", "Responsibility transfers when the buyer acknowledges receipt."],
  ],
};

const human = (value: unknown) => ({ value, provenance: "human" as const });
const source = { doc: "operator-handbook", section: "proposed terms" };
const address = "0x" + "282Fa9C122b433864f8C8a8F2EfE411b52067539";

function fullAnswers(): Record<string, unknown> {
  return {
    ...Object.fromEntries(Object.values(sectionText).flat().map(([id, text]) => [id, human(text)])),
    "contract.charging.model": human({ method: "per-job", notes: "Private charging notes for later review." }),
    "contract.charging.measurementAndCap": human("The operator chooses the measured unit and maximum charge."),
    "contract.charging.proofLevelTerms": human("The operator chooses which proof level offers to discuss."),
    "pricing.unitPrice": human("12.5"),
    "pricing.minimum": human("5"),
    "pricing.currency": human("USDC"),
  };
}

function input(answers = fullAnswers(), version = 1, supersedes: string | null = null) {
  return { version, supersedes, answers };
}

function body(version = 1, supersedes: string | null = null): Body {
  return {
    schema: "pcc.contract-draft.v1",
    version,
    supersedes,
    unsigned: true,
    sections: Object.fromEntries(groups.map((group) => [
      group,
      sectionText[group].map(([fieldId, text]) => ({ fieldId, status: "answered", text })),
    ])) as Record<Group, Entry[]>,
    rights: { status: "missing", reason: "RIGHTS_NOT_STATED" },
    charging: { status: "unresolved", method: "per-job", reasons: ["PRICE_NOT_CHECKED"] },
    serverBound: ["fee", "payout"],
    unresolved: [
      { path: ["charging"], reason: "PRICE_NOT_CHECKED" },
      { path: ["rights"], reason: "RIGHTS_NOT_STATED" },
    ],
  };
}

function sorted(problems: Problem[]): Problem[] {
  const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  return problems.sort((left, right) => {
    for (let i = 0; i < Math.min(left.path.length, right.path.length); i++) {
      const difference = compare(left.path[i]!, right.path[i]!);
      if (difference !== 0) return difference;
    }
    return left.path.length - right.path.length || compare(left.reason, right.reason);
  });
}

function expected(draft: Body) {
  return { ok: true, draft: { ...draft, draftHash: intakeValueHash(draft) } };
}

function setCharging(draft: Body, method: string | null, reasons: string[], problems: Problem[] = []) {
  draft.charging = { status: "unresolved", method, reasons };
  draft.unresolved = sorted([
    { path: ["rights"], reason: "RIGHTS_NOT_STATED" },
    ...reasons.map((reason) => ({ path: ["charging"], reason })),
    ...problems,
  ]);
}

function setSectionProblem(draft: Body, fieldId: string, reason: string) {
  const group = fieldId.split(".")[1] as Group;
  draft.sections[group] = draft.sections[group].map((entry) => entry.fieldId === fieldId
    ? { fieldId, status: "unresolved", reason }
    : entry);
  draft.unresolved = sorted([...draft.unresolved, { path: ["sections", group, fieldId], reason }]);
}

describe("draftContractTerms", () => {
  it("creates the exact versioned unsigned draft while leaving all charging unresolved", () => {
    const result = draftContractTerms(input());
    expect(result).toEqual(expected(body()));
    const json = JSON.stringify(result);
    for (const omitted of ["12.5", "USDC", "0x", "payTo", "feeBps", "Private charging notes"]) {
      expect(json).not.toContain(omitted);
    }
    expect(json).not.toMatch(/"fee"\s*:/);
    for (const group of groups) {
      expect(result.ok && result.draft.sections[group].every((entry) => entry.status === "answered")).toBe(true);
    }
    const next = draftContractTerms(input(fullAnswers(), 2));
    expect(next).toEqual(expected(body(2)));
    expect(result.ok && next.ok && result.draft.draftHash !== next.draft.draftHash).toBe(true);
  });

  it("ignores valid source and confirmation metadata, provenance labels and answer insertion order", () => {
    const answers = Object.fromEntries(Object.entries(fullAnswers()).reverse().map(([id, answer]) => [id, {
      confirmation: { eventId: `confirmed-${id}` },
      source,
      provenance: "confirmed",
      value: (answer as { value: unknown }).value,
    }]));
    const result = draftContractTerms(input(answers));
    expect(result).toEqual(expected(body()));
    expect(result).toEqual(draftContractTerms(input()));
    const json = JSON.stringify(result);
    for (const key of ["provenance", "source", "confirmation", "operator-handbook", "confirmed-"]) {
      expect(json).not.toContain(key);
    }
  });

  it("accepts researched class A facts without altering the draft", () => {
    const answers = fullAnswers();
    answers["contract.inputs.files"] = { value: sectionText.inputs[0]![1], provenance: "research", source };
    expect(draftContractTerms(input(answers))).toEqual(expected(body()));
  });

  for (const provenance of ["research", "probe"] as const) {
    for (const id of ["contract.failure.refund", "contract.handover.delivery", "contract.charging.model", "pricing.unitPrice"]) {
      it(`leaves ${id} unresolved when its provenance is ${provenance}`, () => {
        const answers = fullAnswers();
        const value = (answers[id] as { value: unknown }).value;
        answers[id] = { value, provenance, source };
        const draft = body();
        if (id.startsWith("contract.failure.") || id.startsWith("contract.handover.")) {
          setSectionProblem(draft, id, "NOT_FROM_PERSON");
        } else {
          setCharging(draft, id === "contract.charging.model" ? null : "per-job", ["NOT_FROM_PERSON"], [
            { path: ["answers", id], reason: "NOT_FROM_PERSON" },
          ]);
        }
        expect(draftContractTerms(input(answers))).toEqual(expected(draft));
      });
    }
  }

  for (const [method, reasons] of [
    ["per-job", ["PRICE_NOT_CHECKED"]],
    ["per-unit-capped", ["MEASURE_AND_CAP_NOT_STRUCTURED"]],
    ["per-hour-capped", ["MEASURE_AND_CAP_NOT_STRUCTURED"]],
    ["fixed-per-proof-level", ["LEVEL_PRICES_NOT_STRUCTURED"]],
  ] as const) {
    it(`keeps ${method} charging unresolved with its exact reasons`, () => {
      const answers = fullAnswers();
      answers["contract.charging.model"] = human({ method });
      const draft = body();
      setCharging(draft, method, [...reasons]);
      expect(draftContractTerms(input(answers))).toEqual(expected(draft));
    });
  }

  it("retains a safe description of an unsupported charging method", () => {
    const description = "a share of the buyer's later revenue";
    const answers = fullAnswers();
    answers["contract.charging.model"] = human({ method: "other", description });
    const draft = body();
    setCharging(draft, "other", ["CHARGING_METHOD_UNSUPPORTED"]);
    draft.charging.description = description;
    expect(draftContractTerms(input(answers))).toEqual(expected(draft));
  });

  it("skips both optional charging questions for per-job, even if their answers are invalid", () => {
    const answers = fullAnswers();
    delete answers["contract.charging.measurementAndCap"];
    delete answers["contract.charging.proofLevelTerms"];
    expect(draftContractTerms(input(answers))).toEqual(expected(body()));
    answers["contract.charging.measurementAndCap"] = human(7);
    answers["contract.charging.proofLevelTerms"] = { provenance: "invented", value: false };
    expect(draftContractTerms(input(answers))).toEqual(expected(body()));
  });

  for (const method of ["per-unit-capped", "per-hour-capped", "fixed-per-proof-level"] as const) {
    it(`counts the required optional question for ${method}`, () => {
      const measured = method !== "fixed-per-proof-level";
      const id = measured ? "contract.charging.measurementAndCap" : "contract.charging.proofLevelTerms";
      const structuralReason = measured ? "MEASURE_AND_CAP_NOT_STRUCTURED" : "LEVEL_PRICES_NOT_STRUCTURED";
      const answers = fullAnswers();
      answers["contract.charging.model"] = human({ method });
      delete answers[id];
      const draft = body();
      setCharging(draft, method, ["ANSWER_MISSING", structuralReason], [
        { path: ["answers", id], reason: "ANSWER_MISSING" },
      ]);
      expect(draftContractTerms(input(answers))).toEqual(expected(draft));
    });
  }

  it("records the exact missing pricing.minimum problem and charging reason", () => {
    const answers = fullAnswers();
    delete answers["pricing.minimum"];
    const draft = body();
    setCharging(draft, "per-job", ["ANSWER_MISSING"], [
      { path: ["answers", "pricing.minimum"], reason: "ANSWER_MISSING" },
    ]);
    expect(draftContractTerms(input(answers))).toEqual(expected(draft));
  });

  it("parses every present answer before checking the field value schema", () => {
    const answers = fullAnswers();
    answers["contract.inputs.files"] = { value: sectionText.inputs[0]![1], provenance: "research" };
    answers["contract.failure.refund"] = human(false);
    answers["pricing.unitPrice"] = human("not a decimal");
    answers["pricing.minimum"] = { value: "5", provenance: "human", extra: "invalid answer property" };
    answers["pricing.currency"] = human(12);
    const draft = body();
    setCharging(draft, "per-job", ["ANSWER_INVALID"], [
      { path: ["answers", "pricing.unitPrice"], reason: "ANSWER_INVALID" },
      { path: ["answers", "pricing.minimum"], reason: "ANSWER_INVALID" },
      { path: ["answers", "pricing.currency"], reason: "ANSWER_INVALID" },
    ]);
    setSectionProblem(draft, "contract.inputs.files", "ANSWER_INVALID");
    setSectionProblem(draft, "contract.failure.refund", "ANSWER_INVALID");
    expect(draftContractTerms(input(answers))).toEqual(expected(draft));
  });

  const secrets = [
    ["street address", "Pickup at 12 Oak Street"],
    ["BIP39 test phrase", [...Array<string>(11).fill("abandon"), "about"].join(" ")],
    ["made-up API key", "sk-" + "test-" + "A".repeat(30)],
    ["example payout address", address],
  ] as const;

  for (const [label, text] of secrets) {
    it(`omits a ${label} from section text and its hashed draft`, () => {
      const answers = fullAnswers();
      answers["contract.handover.delivery"] = human(text);
      const draft = body();
      setSectionProblem(draft, "contract.handover.delivery", "SECRET_IN_TEXT");
      const result = draftContractTerms(input(answers));
      expect(result).toEqual(expected(draft));
      expect(JSON.stringify(result)).not.toContain(text);
    });

    it(`omits a ${label} from an other-method description and its hashed draft`, () => {
      const answers = fullAnswers();
      const description = `Proposed terms: ${text}`;
      answers["contract.charging.model"] = human({ method: "other", description });
      const draft = body();
      setCharging(draft, "other", ["CHARGING_METHOD_UNSUPPORTED", "SECRET_IN_TEXT"], [
        { path: ["answers", "contract.charging.model"], reason: "SECRET_IN_TEXT" },
      ]);
      const result = draftContractTerms(input(answers));
      expect(result).toEqual(expected(draft));
      expect(JSON.stringify(result)).not.toContain(text);
      expect(JSON.stringify(result)).not.toContain(description);
    });
  }

  it("ignores payout destinations and extra fee data without changing any draft value or hash", () => {
    for (const destination of [address, human(address)]) {
      const answers = { ...fullAnswers(), "payout.destination": destination, fee: { feeBps: 9 } };
      expect(draftContractTerms({ ...input(answers), fee: { feeBps: 9 }, payTo: address }))
        .toEqual(expected(body()));
    }
  });

  it("keeps every section missing with its registry instruction when answers are empty", () => {
    const draft = body();
    const sectionProblems: Problem[] = [];
    for (const group of groups) {
      draft.sections[group] = CONTRACT_INTAKE_FIELDS.filter((field) => field.group === group).map((field) => {
        sectionProblems.push({ path: ["sections", group, field.id], reason: "ANSWER_MISSING" });
        return { fieldId: field.id, status: "missing", ifUnknown: field.ifUnknown };
      });
    }
    setCharging(draft, null, ["ANSWER_MISSING"], [
      ...["contract.charging.model", "pricing.unitPrice", "pricing.minimum", "pricing.currency"]
        .map((id) => ({ path: ["answers", id], reason: "ANSWER_MISSING" })),
      ...sectionProblems,
    ]);
    expect(draftContractTerms(input({}))).toEqual(expected(draft));
  });

  it("includes a valid supersedes digest in the unsigned draft and its hash", () => {
    const supersedes = "sha256:" + "a1".repeat(32);
    const result = draftContractTerms(input(fullAnswers(), 2, supersedes));
    expect(result).toEqual(expected(body(2, supersedes)));
    expect(result).not.toEqual(draftContractTerms(input(fullAnswers(), 2)));
  });

  it("refuses hostile input without invoking accessors or proxy traps", () => {
    let accessorReads = 0;
    let proxyTraps = 0;
    const proxy = new Proxy(input(), {
      get() { proxyTraps++; throw new Error("must not read a Proxy"); },
      ownKeys() { proxyTraps++; throw new Error("must not enumerate a Proxy"); },
      getPrototypeOf() { proxyTraps++; throw new Error("must not inspect a Proxy"); },
    });
    const revoked = Proxy.revocable(input(), {});
    revoked.revoke();
    const getter = {
      supersedes: null,
      answers: fullAnswers(),
      get version() { accessorReads++; throw new Error("must not run"); },
    };
    const nestedGetter = input({
      "contract.inputs.files": {
        provenance: "human",
        get value() { accessorReads++; throw new Error("must not run"); },
      },
    });
    for (const value of [null, [], 3, proxy, revoked.proxy, getter, nestedGetter]) {
      expect(() => draftContractTerms(value)).not.toThrow();
      expect(draftContractTerms(value)).toEqual({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path: [] }] });
    }
    expect(accessorReads).toBe(0);
    expect(proxyTraps).toBe(0);
  });

  it("refuses malformed envelope fields with exact paths", () => {
    const invalid: [unknown, string[]][] = [
      ...[0, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((version): [unknown, string[]] => [
        { ...input(), version }, ["version"],
      ]),
      ...["sha256:bad", "sha256:" + "AB".repeat(32), "sha256:" + "a".repeat(63), false]
        .map((supersedes): [unknown, string[]] => [{ ...input(), supersedes }, ["supersedes"]]),
      [{ supersedes: null, answers: {} }, ["version"]],
      [{ version: 1, answers: {} }, ["supersedes"]],
      [{ version: 1, supersedes: null }, ["answers"]],
      [{ ...input(), answers: [] }, ["answers"]],
      [{ ...input(), answers: null }, ["answers"]],
    ];
    for (const [value, path] of invalid) {
      expect(() => draftContractTerms(value)).not.toThrow();
      expect(draftContractTerms(value)).toEqual({ ok: false, refusals: [{ code: "DRAFT_INPUT_INVALID", path }] });
    }
  });

  it("does not mutate valid or refused input data", () => {
    const freeze = (value: unknown): void => {
      if (value !== null && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
    };
    const value = input();
    const snapshot = JSON.stringify(value);
    freeze(value);
    expect(draftContractTerms(value)).toEqual(expected(body()));
    expect(JSON.stringify(value)).toBe(snapshot);
    const malformed = { ...input(), version: 0 };
    const malformedSnapshot = JSON.stringify(malformed);
    freeze(malformed);
    expect(draftContractTerms(malformed)).toEqual({
      ok: false,
      refusals: [{ code: "DRAFT_INPUT_INVALID", path: ["version"] }],
    });
    expect(JSON.stringify(malformed)).toBe(malformedSnapshot);
  });
});
