import { describe, expect, it } from "vitest";
import {
  compileEconomics,
  type CompileOptions,
  type EconomicAgreement,
  type License,
  type PaymentRequirement,
} from "../economics/index.js";
import { compileContributionPayees } from "./contribution-payees.js";
import { resolveContributionRights, type ContributionRightsInput } from "./contribution-rights.js";

type Input = {
  base: EconomicAgreement;
  units: Array<{ unitRef: string; operator: string; quote: string; rights: ContributionRightsInput }>;
  revoked: Array<{ licenseId: string; version: number }>;
};

const address = (number: number): string => `0x${number.toString(16).padStart(40, "0")}`;
const pin = (ref: string, version = 1) => ({ licenseId: `license-${ref}`, version });
const clauseId = (ref: string, requirement: string): string => `license-${ref}@1/${requirement}`;

function license(ref: string): License {
  return {
    ...pin(ref),
    label: `License for ${ref}`,
    licensor: `author-${ref}`,
    subject: ref,
    class: "open",
    shareAlikeTag: null,
    grants: { commercialUse: true, compose: true, resell: true, modify: true, fieldsOfUse: ["*"], regions: ["*"] },
    requires: { attribution: false, payments: [] },
    validFrom: null,
    validUntil: null,
    authority: "counterparty-accepted",
  };
}

function graph(refs = ["R"]): ContributionRightsInput {
  return {
    root: refs[0]!,
    contributions: refs.map((ref) => ({ ref, license: pin(ref), dependsOn: [] })),
    licenses: refs.map(license),
  };
}

function edge(input: ContributionRightsInput, from: string, ref: string, invocations = [`ev-${from}-${ref}`], derivative: "compose" | "modify" = "compose"): void {
  input.contributions.find((contribution) => contribution.ref === from)!.dependsOn.push({ ref, license: pin(ref), derivative, invocations });
}

function fixed(requirementId: string, amount: string, per: PaymentRequirement["per"] = "using-unit"): PaymentRequirement {
  return { requirementId, role: "protocol-author", per, payee: { licensor: true }, rule: { kind: "fixed", amount } };
}

function diamond(sharedInvocation = false): ContributionRightsInput {
  const input = graph(["R", "W1", "W2", "D"]);
  edge(input, "R", "W1");
  edge(input, "R", "W2");
  edge(input, "W1", "D", ["ev-1"]);
  edge(input, "W2", "D", [sharedInvocation ? "ev-1" : "ev-2"]);
  input.licenses.find(({ subject }) => subject === "D")!.requires.payments = [
    fixed("setup", "700", "agreement"),
    fixed("unit-fee", "50"),
    { requirementId: "run", role: "protocol-author", per: "using-unit", payee: { licensor: true }, rule: { kind: "per_use", rate: "100", per: { component: "D" }, cap: null } },
  ];
  return input;
}

function input(rights = diamond(), gross = "10000"): Input {
  const parties: EconomicAgreement["parties"] = [
    { partyId: "buyer", label: "Buyer", kind: "person", payTo: address(1) },
    { partyId: "operator", label: "Operator", kind: "organization", payTo: address(2) },
    ...rights.licenses.map((entry, index) => ({ partyId: entry.licensor, label: `Author ${index}`, kind: "person" as const, payTo: address(index + 100) })),
  ];
  return {
    base: {
      schema: "pcc.economic-agreement.v1",
      agreementId: "contribution-payee-test",
      version: 1,
      supersedes: null,
      asOf: 1790000000,
      currency: { code: "USDC", decimals: 6 },
      payer: "buyer",
      parties,
      units: [{ unitRef: "u1", label: "Unit one", gross, components: [], measures: [] }],
      splits: [],
      clauses: [{ clauseId: "base", label: "Base amount", role: "integrator", to: { party: "operator" }, subject: null, appliesTo: { allUnits: true }, underLicense: null, rule: { kind: "fixed", amount: "0" } }],
      licenses: [],
      use: { commercial: true, composite: false, resell: false, fieldOfUse: "testing", region: "US", modifies: [], outbound: { class: "proprietary", shareAlikeTag: null } },
      fee: { feeBps: 0, feeRecipient: null },
      terms: { acceptBy: null, changePolicy: "new-version-required" },
    },
    units: [{ unitRef: "u1", operator: "operator", quote: "1", rights }],
    revoked: [],
  };
}

function addUnit(value: Input, rights: ContributionRightsInput, unitRef = "u2", gross = "10000"): void {
  const operator = `operator-${unitRef}`;
  value.base.units.push({ unitRef, label: `Unit ${unitRef}`, gross, components: [], measures: [] });
  value.units.push({ unitRef, operator, quote: "1", rights });
  for (const partyId of [operator, ...rights.licenses.map(({ licensor }) => licensor)]) {
    if (!value.base.parties.some((party) => party.partyId === partyId)) {
      value.base.parties.push({ partyId, label: partyId, kind: "person", payTo: address(1000 + value.base.parties.length) });
    }
  }
}

function sharedDependencyInput(secondInvocations = ["ev-1", "ev-3"]): Input {
  const first = graph(["R", "D"]);
  edge(first, "R", "D", ["ev-1"]);
  first.licenses[1]!.requires.payments = [
    { requirementId: "run", role: "protocol-author", per: "using-unit", payee: { licensor: true }, rule: { kind: "per_use", rate: "100", per: { component: "D" }, cap: null } },
  ];
  const second = graph(["R2", "D"]);
  edge(second, "R2", "D", secondInvocations);
  second.licenses[1] = structuredClone(first.licenses[1]!);
  const value = input(first);
  addUnit(value, second);
  return value;
}

function compiled(value: unknown, options: CompileOptions = {}) {
  const result = compileContributionPayees(value, options);
  if (!result.ok) throw new Error(`Expected compiled payees: ${JSON.stringify(result.refusals)}`);
  return result;
}

function refused(value: unknown, code: string, ref?: string, options: CompileOptions = {}) {
  let result: ReturnType<typeof compileContributionPayees> | undefined;
  expect(() => { result = compileContributionPayees(value, options); }).not.toThrow();
  if (result === undefined || result.ok) throw new Error("Expected a refusal");
  const matches = result.refusals.filter((refusal) => refusal.code === code);
  expect(matches.length).toBeGreaterThan(0);
  if (ref !== undefined) {
    for (const refusal of matches) expect(`${refusal.message} ${refusal.path.join("/")}`).toContain(ref);
  }
  for (const refusal of result.refusals) {
    expect(refusal.message.length).toBeGreaterThan(0);
    expect(refusal.path.every((part) => typeof part === "string")).toBe(true);
  }
  return result;
}

function amount(result: ReturnType<typeof compiled>, id: string, unitRef = "u1"): string {
  const unit = result.compiled.units.find((entry) => entry.unitRef === unitRef)!;
  return unit.clauses.find((entry) => entry.clauseId === id)!.amount;
}

describe("compileContributionPayees", () => {
  it("pays one setup, one using-unit fee and two distinct runs through a diamond", () => {
    const value = input();
    const before = structuredClone(value);
    const result = compiled(value);
    expect(result.agreement.units[0]!.components).toEqual([
      { ref: "D", uses: "2" }, { ref: "R", uses: "1" }, { ref: "W1", uses: "1" }, { ref: "W2", uses: "1" },
    ]);
    expect(result.agreement.clauses.filter((entry) => entry.underLicense !== null)).toHaveLength(3);
    expect(amount(result, clauseId("D", "setup"))).toBe("700");
    expect(amount(result, clauseId("D", "unit-fee"))).toBe("50");
    expect(amount(result, clauseId("D", "run"))).toBe("200");
    expect(amount(result, "operator/u1")).toBe((10000n - 950n).toString());
    expect(result.agreement.clauses.find((entry) => entry.clauseId === clauseId("D", "setup"))!.appliesTo).toEqual({ oncePerAgreementUsing: "D" });
    expect(result.agreement.clauses.find((entry) => entry.clauseId === clauseId("D", "run"))).toMatchObject({ subject: "D", role: "protocol-author", to: { party: "author-D" }, underLicense: pin("D"), appliesTo: { usingComponent: "D" } });
    expect(result.agreement.clauses.find((entry) => entry.clauseId === "operator/u1")).toMatchObject({ role: "operator", to: { party: "operator" }, appliesTo: { units: ["u1"] }, rule: { kind: "residual" } });
    expect(result.trail).toEqual(["run", "setup", "unit-fee"].map((requirement) => ({ clauseId: clauseId("D", requirement), ref: "D", via: ["W1", "W2"], invocations: ["ev-1", "ev-2"] })));
    expect(result.agreement.use.composite).toBe(true);
    expect(result.compiled).toEqual(compileEconomics(result.agreement, {}));
    expect(value).toEqual(before);
  });

  it("counts evidence shared by two parents once and repeats byte-for-byte on the same input", () => {
    const value = input(diamond(true));
    const result = compiled(value);
    expect(amount(result, clauseId("D", "run"))).toBe("100");
    expect(amount(result, "operator/u1")).toBe("9150");
    expect(result.agreement.units[0]!.components.find(({ ref }) => ref === "D")!.uses).toBe("1");
    expect(result.trail.find(({ clauseId: id }) => id === clauseId("D", "run"))!.invocations).toEqual(["ev-1"]);
    expect(compiled(value)).toEqual(result);
  });

  it("refuses an invocation replayed for the same contribution across units without throwing", () => {
    const result = refused(sharedDependencyInput(), "CONTRIBUTION_INVOCATION_REPLAYED", "D");
    expect(result.refusals).toHaveLength(1);
    const refusal = result.refusals[0]!;
    for (const name of ["D", "ev-1", "u1", "u2"]) expect(refusal.message).toContain(name);
    expect(refusal.path).toEqual(["contribution", "D", "invocation", "ev-1"]);
  });

  it("returns identical invocation replay refusals when units are reversed", () => {
    const value = sharedDependencyInput();
    const reversed = structuredClone(value);
    reversed.units.reverse();
    expect(refused(reversed, "CONTRIBUTION_INVOCATION_REPLAYED").refusals)
      .toEqual(refused(value, "CONTRIBUTION_INVOCATION_REPLAYED").refusals);
  });

  it("pays each unit for its distinct invocation of a shared contribution", () => {
    const result = compiled(sharedDependencyInput(["ev-3"]));
    expect(amount(result, clauseId("D", "run"), "u1")).toBe("100");
    expect(amount(result, clauseId("D", "run"), "u2")).toBe("100");
  });

  it("allows the same invocation id for different contributions within one unit", () => {
    const rights = graph(["R", "W1", "D"]);
    edge(rights, "R", "W1", ["ev-1"]);
    edge(rights, "W1", "D", ["ev-1"]);
    const result = compiled(input(rights));
    for (const ref of ["D", "W1"]) {
      expect(result.agreement.units[0]!.components.find((component) => component.ref === ref)!.uses).toBe("1");
    }
  });

  it("allows the same invocation id for different contributions across units", () => {
    const first = graph(["R", "D"]);
    edge(first, "R", "D", ["ev-1"]);
    const second = graph(["R2", "E"]);
    edge(second, "R2", "E", ["ev-1"]);
    const value = input(first);
    addUnit(value, second);
    const result = compiled(value);
    expect(result.agreement.units.find(({ unitRef }) => unitRef === "u1")!.components)
      .toContainEqual({ ref: "D", uses: "1" });
    expect(result.agreement.units.find(({ unitRef }) => unitRef === "u2")!.components)
      .toContainEqual({ ref: "E", uses: "1" });
  });

  it("resolves every unit's rights before checking invocation replay", () => {
    const value = sharedDependencyInput();
    const third = graph(["R3"]);
    edge(third, "R3", "unlisted");
    addUnit(value, third, "u3");
    const rights = resolveContributionRights(third);
    if (rights.ok) throw new Error("Expected unresolved rights");
    expect(refused(value, "CONTRIBUTION_RIGHTS_UNKNOWN", "unlisted").refusals).toEqual(rights.refusals);
  });

  it("returns identical results with contributions, edges, licenses and payments reversed", () => {
    const value = input();
    const reversed = structuredClone(value);
    const rights = reversed.units[0]!.rights;
    rights.contributions.reverse();
    for (const contribution of rights.contributions) contribution.dependsOn.reverse();
    rights.licenses.reverse();
    for (const entry of rights.licenses) entry.requires.payments.reverse();
    expect(compiled(reversed)).toEqual(compiled(value));
  });

  it("pays a shared dependency only once per requirement through a depth-five chain and a second path", () => {
    const rights = graph(["R", "A", "B", "C", "D", "W"]);
    for (const [from, to] of [["R", "A"], ["A", "B"], ["B", "C"], ["C", "D"], ["R", "W"], ["W", "D"]]) edge(rights, from!, to!);
    rights.licenses.find(({ subject }) => subject === "D")!.requires.payments = [fixed("setup", "700", "agreement"), fixed("unit-fee", "50")];
    const result = compiled(input(rights));
    expect(result.agreement.clauses.filter((entry) => entry.underLicense !== null)).toHaveLength(2);
    expect(amount(result, clauseId("D", "setup"))).toBe("700");
    expect(amount(result, clauseId("D", "unit-fee"))).toBe("50");
    expect(result.trail[0]!.via).toEqual(["C", "W"]);
  });

  it("pays the using-unit fixed charge of a fourth-generation contributor", () => {
    const rights = graph(["R", "A", "B", "C", "D"]);
    for (const [from, to] of [["R", "A"], ["A", "B"], ["B", "C"], ["C", "D"]]) edge(rights, from!, to!);
    rights.licenses.find(({ subject }) => subject === "D")!.requires.payments = [fixed("deep", "73")];
    const result = compiled(input(rights));
    expect(amount(result, clauseId("D", "deep"))).toBe("73");
    expect(result.compiled.units[0]!.legs.find((leg) => leg.partyIds.includes("author-D"))!.amount).toBe("73");
  });

  it("preserves a four-party distribution and apportions every integer by largest remainder", () => {
    const rights = graph();
    const distribution = [
      { party: "p1", weight: 1, role: "model-author" as const, subject: "model" },
      { party: "p2", weight: 2, role: "dataset-contributor" as const, subject: "dataset" },
      { party: "p3", weight: 3, role: "curator" as const, subject: null },
      { party: "p4", weight: 4, role: null, subject: null },
    ];
    rights.licenses[0]!.requires.payments = [{ ...fixed("distribution", "101"), payee: { distribution } }];
    const value = input(rights);
    for (const [index, member] of distribution.entries()) value.base.parties.push({ partyId: member.party, label: member.party, kind: "person", payTo: address(index + 500) });
    const result = compiled(value);
    const id = clauseId("R", "distribution");
    expect(result.agreement.clauses.find((entry) => entry.clauseId === id)!.to).toEqual({ split: `${id}/split` });
    expect(result.agreement.splits.find((entry) => entry.splitId === `${id}/split`)!.members).toEqual(distribution.map(({ party, ...member }) => ({ to: { party }, ...member })));
    const shares = distribution.map(({ party }) => BigInt(result.compiled.units[0]!.legs.find((leg) => leg.partyIds.includes(party))!.amount));
    expect(shares).toEqual([10n, 20n, 30n, 41n]);
    expect(shares.reduce((total, share) => total + share, 0n)).toBe(BigInt(amount(result, id)));
    expect(compiled({ ...value, units: [{ ...value.units[0]!, rights: { ...rights, licenses: [{ ...rights.licenses[0]!, requires: { attribution: false, payments: [{ ...rights.licenses[0]!.requires.payments[0]!, payee: { distribution: [...distribution].reverse() } }] } }] } }] })).toEqual(result);
  });

  it("records a no-payment license as a grant, including a reached root", () => {
    const result = compiled(input(graph()));
    expect(result.grants).toEqual([{ ref: "R", ...pin("R") }]);
    expect(result.agreement.licenses).toHaveLength(1);
    expect(result.agreement.clauses.filter((entry) => entry.underLicense !== null)).toEqual([]);
    expect(result.trail).toEqual([]);
    expect(amount(result, "operator/u1")).toBe("10000");
  });

  it.each([
    ["unlisted dependency", "CONTRIBUTION_RIGHTS_UNKNOWN", (value: Input) => { edge(value.units[0]!.rights, "R", "unlisted"); }, "unlisted"],
    ["revoked pin", "CONTRIBUTION_LICENSE_REVOKED", (value: Input) => { value.revoked.push(pin("D")); }, "D"],
    ["noncommercial license", "CONTRIBUTION_LICENSE_INCOMPATIBLE", (value: Input) => { value.units[0]!.rights.licenses.find(({ subject }) => subject === "D")!.class = "noncommercial"; }, "D"],
    ["repeated registry pin", "CONTRIBUTION_INPUT_INVALID", (value: Input) => { value.units[0]!.rights.licenses.push(structuredClone(value.units[0]!.rights.licenses.find(({ subject }) => subject === "D")!)); }, "D"],
    ["two pins for one subject", "CONTRIBUTION_LICENSE_DUPLICATE", (value: Input) => {
      const other = graph(["D"]);
      other.licenses[0]!.version = 2;
      other.contributions[0]!.license.version = 2;
      addUnit(value, other);
    }, "D"],
  ] as const)("refuses %s and identifies its contribution", (_name, code, mutate, ref) => {
    const value = input();
    mutate(value);
    refused(value, code, ref);
  });

  it("passes resolver refusals through without changing their paths, messages or codes", () => {
    const value = input();
    edge(value.units[0]!.rights, "R", "unlisted");
    const rights = resolveContributionRights(value.units[0]!.rights);
    if (rights.ok) throw new Error("Expected unresolved rights");
    expect(refused(value, "CONTRIBUTION_RIGHTS_UNKNOWN", "unlisted").refusals).toEqual(rights.refusals);
  });

  it("refuses two bodies for one reached pin, including an authority-only difference", () => {
    const value = input(graph());
    const other = graph();
    other.licenses[0]!.authority = "registry-anchored";
    addUnit(value, other);
    refused(value, "CONTRIBUTION_LICENSE_CONFLICT", "R");
  });

  it("unions shared licenses across units and pays the setup once while conserving every gross", () => {
    const value = input();
    const other = graph(["R2", "D"]);
    edge(other, "R2", "D", ["ev-3", "ev-4", "ev-5"]);
    other.licenses[1] = structuredClone(value.units[0]!.rights.licenses.find(({ subject }) => subject === "D")!);
    addUnit(value, other);
    const result = compiled(value);
    expect(result.agreement.licenses.filter(({ subject }) => subject === "D")).toHaveLength(1);
    expect(result.agreement.clauses.filter((entry) => entry.underLicense !== null)).toHaveLength(3);
    expect(result.compiled.units.reduce((total, unit) => total + BigInt(unit.clauses.find((entry) => entry.clauseId === clauseId("D", "setup"))!.amount), 0n)).toBe(700n);
    expect(amount(result, clauseId("D", "unit-fee"), "u1")).toBe("50");
    expect(amount(result, clauseId("D", "unit-fee"), "u2")).toBe("50");
    expect(amount(result, clauseId("D", "run"), "u2")).toBe("300");
    for (const unit of result.compiled.units) {
      expect(BigInt(unit.fee) + unit.legs.reduce((total, leg) => total + BigInt(leg.amount), 0n)).toBe(BigInt(unit.gross));
    }
    expect(result.trail.find(({ clauseId: id }) => id === clauseId("D", "run"))).toEqual({ clauseId: clauseId("D", "run"), ref: "D", via: ["R2", "W1", "W2"], invocations: ["ev-1", "ev-2", "ev-3", "ev-4", "ev-5"] });
    const reversed = structuredClone(value);
    reversed.units.reverse();
    reversed.base.units.reverse();
    expect(compiled(reversed)).toEqual(result);
  });

  it("accepts exactly the operator residual floor and refuses one unit above it", () => {
    const value = input();
    value.units[0]!.quote = "9050";
    expect(amount(compiled(value), "operator/u1")).toBe("9050");
    value.units[0]!.quote = "9051";
    refused(value, "OPERATOR_BELOW_QUOTE", "u1");
  });

  it("uses the exact floor of the quote fee in a nonzero test-fee case", () => {
    const rights = graph();
    rights.licenses[0]!.requires.payments = [fixed("royalty", "700")];
    const value = input(rights);
    const testFeeBps = 317;
    const testFeeAddress = address(7000);
    value.base.fee = { feeBps: testFeeBps, feeRecipient: testFeeAddress };
    value.units[0]!.quote = "9277";
    const result = compiled(value, { fee: value.base.fee });
    const unit = result.compiled.units[0]!;
    expect(unit.fee).toBe("317");
    expect(amount(result, "operator/u1")).toBe("8983");
    expect(9277n - (9277n * BigInt(testFeeBps)) / 10000n).toBe(8983n);
    expect(BigInt(unit.fee) + unit.legs.reduce((total, leg) => total + BigInt(leg.amount), 0n)).toBe(BigInt(unit.gross));
    value.units[0]!.quote = "9278";
    refused(value, "OPERATOR_BELOW_QUOTE", "u1", { fee: value.base.fee });
  });

  it("checks only the operator residual against the quote even when the operator gets another payment", () => {
    const value = input();
    value.base.clauses[0]!.rule = { kind: "fixed", amount: "500" };
    value.units[0]!.quote = "9000";
    refused(value, "OPERATOR_BELOW_QUOTE", "u1");
  });

  it("refuses schedule-priced requirements without approximating their rate", () => {
    const rights = graph();
    rights.licenses[0]!.requires.payments = [{ ...fixed("scheduled", "1"), rule: { kind: "percent_by_schedule", scheduleHash: `0x${"a".repeat(64)}`, of: "gross", min: null, max: null } }];
    refused(input(rights), "CONTRIBUTION_TERMS_UNSUPPORTED", "R");
  });

  it("refuses a per-use rule priced on the root", () => {
    const rights = graph();
    rights.licenses[0]!.requires.payments = [{ ...fixed("run", "1"), rule: { kind: "per_use", rate: "100", per: { component: "R" }, cap: null } }];
    refused(input(rights), "CONTRIBUTION_TERMS_UNSUPPORTED", "R");
  });

  it("also refuses a dependency license whose per-use rule is priced on the root", () => {
    const value = input();
    value.units[0]!.rights.licenses.find(({ subject }) => subject === "D")!.requires.payments[2]!.rule = { kind: "per_use", rate: "100", per: { component: "R" }, cap: null };
    refused(value, "CONTRIBUTION_TERMS_UNSUPPORTED", "D");
  });

  it.each([
    ["components", (value: Input) => { value.base.units[0]!.components = [{ ref: "D", uses: "1" }]; }],
    ["licenses", (value: Input) => { value.base.licenses = [license("D")]; }],
    ["license clause", (value: Input) => { value.base.clauses[0]!.underLicense = pin("D"); }],
    ["residual", (value: Input) => { value.base.clauses[0]!.rule = { kind: "residual" }; }],
    ["modifies", (value: Input) => { value.base.use.modifies = ["D"]; }],
  ] as const)("refuses a base that already carries %s", (_name, mutate) => {
    const value = input();
    mutate(value);
    refused(value, "CONTRIBUTION_INPUT_INVALID");
  });

  it.each([
    ["missing", (value: Input) => { value.units = []; }],
    ["duplicate", (value: Input) => { value.units.push(structuredClone(value.units[0]!)); }],
    ["extra", (value: Input) => { value.units[0]!.unitRef = "extra-unit"; }],
  ] as const)("refuses %s unit declarations", (_name, mutate) => {
    const value = input();
    mutate(value);
    refused(value, "CONTRIBUTION_INPUT_INVALID");
  });

  it("combines resolver modifies and preserves an already-composite base use", () => {
    const first = graph(["R", "D"]);
    edge(first, "R", "D", ["ev-d"], "modify");
    const second = graph(["R2", "E"]);
    edge(second, "R2", "E", ["ev-e"], "modify");
    const value = input(first);
    value.base.use.composite = true;
    addUnit(value, second);
    expect(compiled(value).agreement.use).toMatchObject({ composite: true, modifies: ["D", "E"] });
    value.base.use.composite = false;
    expect(compiled(value).agreement.use).toMatchObject({ composite: false, modifies: ["D", "E"] });
  });

  it("preserves existing base clauses and lets the economics compiler reject a forbidden payee unchanged", () => {
    const value = input();
    value.base.clauses[0]!.rule = { kind: "fixed", amount: "15" };
    const result = compiled(value);
    expect(amount(result, "base")).toBe("15");
    const options = { forbiddenRecipients: [value.base.parties.find(({ partyId }) => partyId === "author-D")!.payTo!] };
    const expected = compileEconomics(result.agreement, options);
    if (expected.ok) throw new Error("Expected a forbidden recipient");
    const actual = compileContributionPayees(value, options);
    if (actual.ok) throw new Error("Expected a forbidden recipient");
    expect(actual.refusals).toEqual(expected.refusals);
  });

  it("ignores unreachable revoked pins", () => {
    const value = input(graph());
    value.revoked = [pin("unreached")];
    expect(compiled(value).grants).toEqual([{ ref: "R", ...pin("R") }]);
  });

  it("refuses generated clause ids that exceed ID_PATTERN", () => {
    const value = input(graph());
    const tooLong = "x".repeat(128);
    value.units[0]!.rights.licenses[0]!.licenseId = tooLong;
    value.units[0]!.rights.contributions[0]!.license.licenseId = tooLong;
    value.units[0]!.rights.licenses[0]!.requires.payments = [fixed("charge", "1")];
    refused(value, "CONTRIBUTION_ID_INVALID", "R");
  });

  it("refuses a generated operator clause id that exceeds ID_PATTERN", () => {
    const value = input(graph());
    const unitRef = "u".repeat(128);
    value.base.units[0]!.unitRef = unitRef;
    value.units[0]!.unitRef = unitRef;
    refused(value, "CONTRIBUTION_ID_INVALID", unitRef);
  });

  it("refuses a generated license clause id that collides with a base clause", () => {
    const value = input();
    value.base.clauses[0]!.clauseId = clauseId("D", "setup");
    refused(value, "CONTRIBUTION_ID_INVALID", "D");
  });

  it("refuses a generated operator clause id that collides with a base clause", () => {
    const value = input();
    value.base.clauses[0]!.clauseId = "operator/u1";
    refused(value, "CONTRIBUTION_ID_INVALID", "u1");
  });

  it("refuses a generated distribution split id that collides with a base split", () => {
    const rights = graph();
    rights.licenses[0]!.requires.payments = [{ ...fixed("share", "10"), payee: { distribution: [{ party: "author-R", weight: 1, role: null, subject: null }] } }];
    const value = input(rights);
    value.base.splits = [{ splitId: `${clauseId("R", "share")}/split`, label: "Existing split", members: [{ to: { party: "operator" }, weight: 1, role: null, subject: null }] }];
    refused(value, "CONTRIBUTION_ID_INVALID", "R");
  });

  it("refuses a generated split id even when only its suffix breaks ID_PATTERN", () => {
    const rights = graph();
    const licenseId = "l".repeat(100);
    rights.licenses[0]!.licenseId = licenseId;
    rights.contributions[0]!.license.licenseId = licenseId;
    rights.licenses[0]!.requires.payments = [{ ...fixed("p".repeat(20), "10"), payee: { distribution: [{ party: "author-R", weight: 1, role: null, subject: null }] } }];
    refused(input(rights), "CONTRIBUTION_ID_INVALID", "R");
  });

  it("snapshots canonically before validation and never evaluates accessors", () => {
    const value = input(graph());
    let calls = 0;
    Object.defineProperty(value.units[0]!, "quote", { enumerable: true, get: () => { calls += 1; throw new Error("do not run"); } });
    refused(value, "CONTRIBUTION_INPUT_INVALID");
    expect(calls).toBe(0);
    const plain = input(graph());
    expect(compiled({ ...plain, omittedByCanonicalJson: undefined })).toEqual(compiled(plain));
  });

  it.each([
    ["throwing proxy", () => new Proxy({}, { ownKeys() { throw new Error("no access"); } })],
    ["cyclic input", () => { const value: Record<string, unknown> = {}; value.self = value; return value; }],
    ["bigint", () => ({ ...input(graph()), units: [{ ...input(graph()).units[0]!, quote: 1n }] })],
    ["unsafe number", () => ({ ...input(graph()), ignored: Number.MAX_SAFE_INTEGER + 1 })],
    ["unexpected root field", () => ({ ...input(graph()), extra: true })],
    ["unexpected unit field", () => { const value = input(graph()); return { ...value, units: [{ ...value.units[0]!, extra: true }] }; }],
    ["decimal quote", () => { const value = input(graph()); value.units[0]!.quote = "1.5"; return value; }],
    ["too many revoked pins", () => ({ ...input(graph()), revoked: Array.from({ length: 65 }, (_, index) => pin(`revoked-${index}`)) })],
  ] as const)("never throws for %s", (_name, makeInput) => {
    refused(makeInput(), "CONTRIBUTION_INPUT_INVALID");
  });
});
