import { describe, expect, it, vi } from "vitest";
import {
  compileEconomics,
  hashNormalizedAgreement,
  netSplitterFor,
  normalizeAgreement,
  type PlanSplitResult,
  type PlanSplitUnit,
  type ServerEconomicsFacts,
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
    expect(result.trail).toEqual(["run", "setup", "unit-fee"].map((requirement) => ({ clauseId: clauseId("D", requirement), ref: "D", ...pin("D"), via: ["W1", "W2"], invocations: ["ev-1", "ev-2"], units: ["u1"], perUnit: [{ unitRef: "u1", uses: "2", edges: [{ from: "W1", invocations: ["ev-1"] }, { from: "W2", invocations: ["ev-2"] }] }] })));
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
    expect(refused(value, "CONTRIBUTION_RIGHTS_UNKNOWN", "unlisted").refusals).toEqual(rights.refusals.map((refusal) => ({ ...refusal, unitRef: "u3" })));
  });

  it("returns identical results with contributions, edges, licenses and payments reversed", () => {
    const value = input();
    const reversed = structuredClone(value);
    const rights = reversed.units[0]!.rights;
    rights.contributions.reverse();
    for (const contribution of rights.contributions) contribution.dependsOn.reverse();
    rights.licenses.reverse();
    for (const entry of rights.licenses) entry.requires.payments.reverse();
    const expected = compiled(value);
    // Everything is identical except that each license body is the reversed registry copy, as given.
    const given = expected.agreement.licenses.map((emitted) => rights.licenses.find((entry) => entry.licenseId === emitted.licenseId && entry.version === emitted.version)!);
    expect(compiled(reversed)).toEqual({ ...expected, agreement: { ...expected.agreement, licenses: given } });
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
    const reversedLicense = { ...rights.licenses[0]!, requires: { attribution: false, payments: [{ ...rights.licenses[0]!.requires.payments[0]!, payee: { distribution: [...distribution].reverse() } }] } };
    // Identical except that the license body is the reversed registry copy, as given.
    expect(compiled({ ...value, units: [{ ...value.units[0]!, rights: { ...rights, licenses: [reversedLicense] } }] }))
      .toEqual({ ...result, agreement: { ...result.agreement, licenses: [reversedLicense] } });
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
    expect(refused(value, "CONTRIBUTION_RIGHTS_UNKNOWN", "unlisted").refusals).toEqual(rights.refusals.map((refusal) => ({ ...refusal, unitRef: "u1" })));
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
    expect(result.trail.find(({ clauseId: id }) => id === clauseId("D", "run"))).toEqual({ clauseId: clauseId("D", "run"), ref: "D", ...pin("D"), via: ["R2", "W1", "W2"], invocations: ["ev-1", "ev-2", "ev-3", "ev-4", "ev-5"], units: ["u1", "u2"], perUnit: [
      { unitRef: "u1", uses: "2", edges: [{ from: "W1", invocations: ["ev-1"] }, { from: "W2", invocations: ["ev-2"] }] },
      { unitRef: "u2", uses: "3", edges: [{ from: "R2", invocations: ["ev-3", "ev-4", "ev-5"] }] },
    ] });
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

  it("counts every payout to the operator's address against the quote, as binding does", () => {
    const value = input();
    value.base.clauses[0]!.rule = { kind: "fixed", amount: "500" };
    const registry: Registry = { licenses: structuredClone(value.units[0]!.rights.licenses), parties: structuredClone(value.base.parties) };
    const operatorPayTo = address(2).toLowerCase();
    value.units[0]!.quote = "9000";
    const { result, outcome } = bindCompiled(value, registry, 9000n);
    expect(amount(result, "operator/u1")).toBe("8550");
    const toOperator = result.compiled.units[0]!.payouts
      .filter(({ recipient }) => recipient === operatorPayTo)
      .reduce((sum, payout) => sum + BigInt(payout.amount), 0n);
    expect(toOperator).toBe(9050n);
    if (!outcome.ok) throw new Error(outcome.code);
    value.units[0]!.quote = "9050";
    const atFloor = bindCompiled(value, registry, 9050n);
    if (!atFloor.outcome.ok) throw new Error(atFloor.outcome.code);
    // The agreement carries no quote: the one compiled at 9,050 is the agreement for a 9,051 quote too.
    expect(atFloor.result.agreement).toEqual(result.agreement);
    value.units[0]!.quote = "9051";
    const below = refused(value, "OPERATOR_BELOW_QUOTE", "u1");
    expect(below.refusals.map(({ message }) => message)).toEqual(["operator payouts for unit u1 total 9050, below quote floor 9051"]);
    const split = netSplitterFor({ agreement: result.agreement, accepted: null, server: server(result.agreement, registry) });
    expect(refusal(split(planUnits(result.agreement, { u1: address(2) }, 9051n)))).toBe("economics:OPERATOR_BELOW_QUOTE:u1");
  });

  it("does not count a payout to another party at another address toward the operator's quote", () => {
    const value = input();
    value.base.parties.push({ partyId: "integrator", label: "Integrator", kind: "organization", payTo: address(3) });
    value.base.clauses[0]!.rule = { kind: "fixed", amount: "500" };
    value.base.clauses[0]!.to = { party: "integrator" };
    value.units[0]!.quote = "9000";
    const result = refused(value, "OPERATOR_BELOW_QUOTE", "u1");
    expect(result.refusals.map(({ message }) => message)).toEqual(["operator payouts for unit u1 total 8550, below quote floor 9000"]);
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

// Fixture ids for the blocks below never contain a contribution ref, so a message that names
// a contribution does so on purpose, not because its license id or licensor happens to.
const alias: Record<string, string> = { R: "origin", R2: "second-origin", W1: "west", W2: "east", B: "bravo", C: "charlie", D: "delta", E: "echo" };
const termsPin = (ref: string) => ({ licenseId: `terms-${alias[ref]}`, version: 1 });
const termsClause = (ref: string, requirement: string): string => `terms-${alias[ref]}@1/${requirement}`;
const maker = (ref: string): string => `maker-${alias[ref]}`;

function termsGraph(refs: string[]): ContributionRightsInput {
  return {
    root: refs[0]!,
    contributions: refs.map((ref) => ({ ref, license: termsPin(ref), dependsOn: [] })),
    licenses: refs.map((ref) => ({ ...license(ref), ...termsPin(ref), licensor: maker(ref) })),
  };
}

function link(rights: ContributionRightsInput, from: string, ref: string, invocations: string[]): void {
  rights.contributions.find((contribution) => contribution.ref === from)!.dependsOn.push({ ref, license: termsPin(ref), derivative: "compose", invocations });
}

function payments(rights: ContributionRightsInput, ref: string): PaymentRequirement[] {
  return rights.licenses.find(({ subject }) => subject === ref)!.requires.payments;
}

/** D's terms: an agreement-scoped 700, a using-unit 50 and 100 per proven use of D. */
function chargeD(rights: ContributionRightsInput): ContributionRightsInput {
  payments(rights, "D").push(
    fixed("setup", "700", "agreement"),
    fixed("unit-fee", "50"),
    { requirementId: "run", role: "protocol-author", per: "using-unit", payee: { licensor: true }, rule: { kind: "per_use", rate: "100", per: { component: "D" }, cap: null } },
  );
  return rights;
}

function termsDiamond(w1: string[], w2: string[]): ContributionRightsInput {
  const rights = termsGraph(["R", "W1", "W2", "D"]);
  link(rights, "R", "W1", ["ev-w1"]);
  link(rights, "R", "W2", ["ev-w2"]);
  link(rights, "W1", "D", w1);
  link(rights, "W2", "D", w2);
  return chargeD(rights);
}

/** Compile, and prove every amount is exactly what compileEconomics produces for the agreement. */
function exact(value: unknown, options: CompileOptions = {}) {
  const result = compiled(value, options);
  expect(result.compiled).toEqual(compileEconomics(result.agreement, options));
  const bound = result.agreement.clauses.filter((entry) => entry.underLicense !== null).map((entry) => entry.clauseId).sort();
  expect(result.trail.map((entry) => entry.clauseId)).toEqual(bound);
  for (const unit of result.compiled.units) {
    expect(BigInt(unit.fee) + unit.legs.reduce((total, leg) => total + BigInt(leg.amount), 0n)).toBe(BigInt(unit.gross));
  }
  return result;
}

function linesFor(result: ReturnType<typeof compiled>, ref: string, unitRef: string): Array<{ clauseId: string; amount: bigint }> {
  const prefix = `terms-${alias[ref]}@1/`;
  return result.compiled.units.find((unit) => unit.unitRef === unitRef)!.clauses
    .filter(({ clauseId: id }) => id.startsWith(prefix))
    .map(({ clauseId: id, amount: value }) => ({ clauseId: id, amount: BigInt(value) }));
}

function totalFor(result: ReturnType<typeof compiled>, ref: string, unitRef: string): bigint {
  const total = linesFor(result, ref, unitRef).reduce((sum, line) => sum + line.amount, 0n);
  const leg = result.compiled.units.find((unit) => unit.unitRef === unitRef)!.legs.find((entry) => entry.partyIds.includes(maker(ref)));
  expect(leg === undefined ? 0n : BigInt(leg.amount)).toBe(total);
  return total;
}

function trailFor(result: ReturnType<typeof compiled>, ref: string, requirement: string) {
  return result.trail.find((entry) => entry.clauseId === termsClause(ref, requirement))!;
}

describe("reuse totals in base units", () => {
  it("one unit, two parents, one shared invocation: 850 to D and 9150 to the operator", () => {
    const result = exact(input(termsDiamond(["ev-1"], ["ev-1"])));
    expect(linesFor(result, "D", "u1")).toEqual([
      { clauseId: termsClause("D", "run"), amount: 100n },
      { clauseId: termsClause("D", "setup"), amount: 700n },
      { clauseId: termsClause("D", "unit-fee"), amount: 50n },
    ]);
    expect(totalFor(result, "D", "u1")).toBe(850n);
    expect(amount(result, "operator/u1")).toBe("9150");
  });

  it("one unit, two parents, two invocations: 950 with a single 50 clause and line", () => {
    const result = exact(input(termsDiamond(["ev-1"], ["ev-2"])));
    expect(totalFor(result, "D", "u1")).toBe(950n);
    expect(amount(result, termsClause("D", "run"))).toBe("200");
    expect(amount(result, "operator/u1")).toBe("9050");
    const fee = termsClause("D", "unit-fee");
    expect(result.agreement.clauses.filter((entry) => entry.clauseId === fee)).toHaveLength(1);
    expect(result.compiled.units[0]!.clauses.filter((entry) => entry.clauseId === fee)).toEqual([{ clauseId: fee, amount: "50" }]);
    expect(trailFor(result, "D", "unit-fee")).toEqual({
      clauseId: fee, ref: "D", ...termsPin("D"), via: ["W1", "W2"], invocations: ["ev-1", "ev-2"], units: ["u1"],
      perUnit: [{ unitRef: "u1", uses: "2", edges: [{ from: "W1", invocations: ["ev-1"] }, { from: "W2", invocations: ["ev-2"] }] }],
    });
    expect(result.trail).toHaveLength(3);
  });

  it("two units, three distinct uses: 1100 in total with the agreement charge counted once", () => {
    const first = chargeD(termsGraph(["R", "D"]));
    link(first, "R", "D", ["ev-1", "ev-2"]);
    const second = chargeD(termsGraph(["R2", "D"]));
    link(second, "R2", "D", ["ev-3"]);
    const value = input(first);
    addUnit(value, second);
    const result = exact(value);
    expect(totalFor(result, "D", "u1") + totalFor(result, "D", "u2")).toBe(1100n);
    const setup = termsClause("D", "setup");
    expect(result.agreement.clauses.filter((entry) => entry.clauseId === setup)).toHaveLength(1);
    // compileEconomics spreads an agreement-scoped charge over the units that use the component,
    // pro rata by gross (largest remainder): equal grosses split the single 700 as 350 + 350.
    const setupLines = ["u1", "u2"].map((unitRef) => linesFor(result, "D", unitRef).find((line) => line.clauseId === setup)!.amount);
    expect(setupLines).toEqual([350n, 350n]);
    expect(setupLines.reduce((sum, line) => sum + line, 0n)).toBe(700n);
    expect(amount(result, termsClause("D", "unit-fee"), "u1")).toBe("50");
    expect(amount(result, termsClause("D", "unit-fee"), "u2")).toBe("50");
    expect(amount(result, termsClause("D", "run"), "u1")).toBe("200");
    expect(amount(result, termsClause("D", "run"), "u2")).toBe("100");
    for (const requirement of ["run", "setup", "unit-fee"]) {
      expect(trailFor(result, "D", requirement)).toMatchObject({ via: ["R", "R2"], invocations: ["ev-1", "ev-2", "ev-3"], units: ["u1", "u2"] });
    }
  });

  it("two different parents count distinct uses once each and fixed charges once", () => {
    const rights = chargeD(termsGraph(["R", "B", "C", "D"]));
    link(rights, "R", "B", ["ev-b"]);
    link(rights, "R", "C", ["ev-c"]);
    link(rights, "B", "D", ["ev-1", "ev-2"]);
    link(rights, "C", "D", ["ev-1"]);
    const result = exact(input(rights));
    expect(amount(result, termsClause("D", "run"))).toBe("200");
    expect(amount(result, termsClause("D", "unit-fee"))).toBe("50");
    expect(amount(result, termsClause("D", "setup"))).toBe("700");
    expect(totalFor(result, "D", "u1")).toBe(950n);
    expect(trailFor(result, "D", "run")).toMatchObject({ via: ["B", "C"], invocations: ["ev-1", "ev-2"], units: ["u1"] });

    const repeated = structuredClone(rights);
    link(repeated, "B", "D", ["ev-3"]);
    const resolver = resolveContributionRights(repeated);
    if (resolver.ok) throw new Error("Expected the resolver to refuse a repeated edge");
    const result2 = refused(input(repeated), resolver.refusals[0]!.code, "D");
    expect(result2.refusals).toEqual(resolver.refusals.map((refusal) => ({ ...refusal, unitRef: "u1" })));
    expect(result2.refusals[0]!.message).toMatch(/\bD\b/);
  });
});

describe("treatment", () => {
  it("root license: its own fixed charges are paid once and a root per_use stays refused", () => {
    const rights = termsGraph(["R", "D"]);
    link(rights, "R", "D", ["ev-1", "ev-2", "ev-3"]);
    payments(rights, "R").push(fixed("root-fee", "50"), fixed("root-setup", "700", "agreement"));
    const result = exact(input(rights));
    expect(result.agreement.units[0]!.components).toContainEqual({ ref: "R", uses: "1" });
    expect(amount(result, termsClause("R", "root-fee"))).toBe("50");
    expect(amount(result, termsClause("R", "root-setup"))).toBe("700");
    expect(totalFor(result, "R", "u1")).toBe(750n);

    payments(rights, "R").push({ requirementId: "root-run", role: "protocol-author", per: "using-unit", payee: { licensor: true }, rule: { kind: "per_use", rate: "100", per: { component: "R" }, cap: null } });
    const refusal = refused(input(rights), "CONTRIBUTION_TERMS_UNSUPPORTED", "R");
    expect(refusal.refusals[0]!.message).toMatch(/\bR\b/);
  });

  it("free grant: a license with no payments is a pinned grant with no clause and no refusal", () => {
    const rights = chargeD(termsGraph(["R", "E", "D"]));
    link(rights, "R", "E", ["ev-e"]);
    link(rights, "R", "D", ["ev-1"]);
    const result = exact(input(rights));
    expect(result.grants).toHaveLength(2);
    expect(result.grants).toEqual(expect.arrayContaining([{ ref: "E", ...termsPin("E") }, { ref: "R", ...termsPin("R") }]));
    expect(result.agreement.clauses.some((entry) => entry.subject === "E")).toBe(false);
    expect(result.trail.some((entry) => entry.ref === "E")).toBe(false);
    expect(result.agreement.licenses).toContainEqual(expect.objectContaining({ subject: "E", ...termsPin("E") }));
  });

  it("unsupported rule: percent_by_schedule on a dependency refuses and produces no amount", () => {
    const rights = termsGraph(["R", "D"]);
    link(rights, "R", "D", ["ev-1"]);
    payments(rights, "D").push({ ...fixed("scheduled", "1"), rule: { kind: "percent_by_schedule", scheduleHash: `0x${"b".repeat(64)}`, of: "gross", min: null, max: null } });
    const result = refused(input(rights), "CONTRIBUTION_TERMS_UNSUPPORTED", "D");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.message).toMatch(/\bD\b/);
    expect(result).not.toHaveProperty("compiled");
    expect(result).not.toHaveProperty("agreement");
  });

  it("rounding: weights 1 and 2 on a fixed 100 split 33 and 67 and the unit conserves its gross", () => {
    const rights = termsGraph(["R", "D"]);
    link(rights, "R", "D", ["ev-1"]);
    payments(rights, "D").push({ ...fixed("shared", "100"), payee: { distribution: [
      { party: "member-one", weight: 1, role: null, subject: null },
      { party: "member-two", weight: 2, role: null, subject: null },
    ] } });
    const value = input(rights);
    value.base.parties.push(
      { partyId: "member-one", label: "Member one", kind: "person", payTo: address(801) },
      { partyId: "member-two", label: "Member two", kind: "person", payTo: address(802) },
    );
    const result = exact(value);
    const unit = result.compiled.units[0]!;
    const share = (party: string) => unit.legs.find((leg) => leg.partyIds.includes(party))!.amount;
    expect([share("member-one"), share("member-two")]).toEqual(["33", "67"]);
    expect(amount(result, termsClause("D", "shared"))).toBe("100");
    expect(BigInt(unit.fee) + unit.legs.reduce((total, leg) => total + BigInt(leg.amount), 0n)).toBe(10000n);
  });

  it("repeated event: same input repeats, a shared invocation counts once, a cross-unit replay refuses", () => {
    const value = input(termsDiamond(["ev-1"], ["ev-1"]));
    const result = exact(value);
    expect(compileContributionPayees(value, {})).toEqual(result);
    expect(compileContributionPayees(structuredClone(value), {})).toEqual(result);
    expect(result.agreement.units[0]!.components).toContainEqual({ ref: "D", uses: "1" });
    expect(amount(result, termsClause("D", "run"))).toBe("100");

    const first = chargeD(termsGraph(["R", "D"]));
    link(first, "R", "D", ["ev-1"]);
    const second = chargeD(termsGraph(["R2", "D"]));
    link(second, "R2", "D", ["ev-1"]);
    const replay = input(first);
    addUnit(replay, second);
    const refusal = refused(replay, "CONTRIBUTION_INVOCATION_REPLAYED", "D");
    expect(refusal.refusals[0]!.message).toMatch(/\bD\b/);
  });

  it("changed recipient: conflicting licensor copies refuse, a base license clause refuses, and the result does not alias the input", () => {
    const first = chargeD(termsGraph(["R", "D"]));
    link(first, "R", "D", ["ev-1"]);
    const second = chargeD(termsGraph(["R2", "D"]));
    link(second, "R2", "D", ["ev-2"]);
    second.licenses.find(({ subject }) => subject === "D")!.licensor = "maker-other";
    const conflicting = input(first);
    addUnit(conflicting, second);
    const conflict = refused(conflicting, "CONTRIBUTION_LICENSE_CONFLICT", "D");
    expect(conflict.refusals[0]!.message).toMatch(/\bD\b/);

    const baseNamed = input(first);
    baseNamed.base.clauses[0]!.underLicense = termsPin("D");
    expect(refused(baseNamed, "CONTRIBUTION_INPUT_INVALID").refusals.map(({ path }) => path))
      .toContainEqual(["base", "clauses", "0", "underLicense"]);

    const value = input(first);
    const result = exact(value);
    const payeeOf = () => ({
      to: result.agreement.clauses.filter((entry) => entry.subject === "D").map((entry) => entry.to),
      party: result.agreement.parties.find(({ partyId }) => partyId === maker("D")),
    });
    const before = structuredClone(payeeOf());
    expect(before.to).toEqual([{ party: maker("D") }, { party: maker("D") }, { party: maker("D") }]);
    value.units[0]!.rights.licenses.find(({ subject }) => subject === "D")!.licensor = "maker-other";
    value.base.parties.find(({ partyId }) => partyId === maker("D"))!.payTo = address(999);
    expect(payeeOf()).toEqual(before);
  });

  it("listed twice: a pin repeated in one unit's registry refuses and names D", () => {
    const rights = chargeD(termsGraph(["R", "D"]));
    link(rights, "R", "D", ["ev-1"]);
    rights.licenses.push(structuredClone(rights.licenses.find(({ subject }) => subject === "D")!));
    const result = refused(input(rights), "CONTRIBUTION_INPUT_INVALID", "D");
    expect(result.refusals[0]!.message).toContain("for D:");
  });
});

// Copied from src/__tests__/economics-bind.test.ts (server, planUnits, refusal) rather than importing a
// test file. Adapted: the server's licenses and parties are the registry's copies, passed in, never the
// compiled agreement's; there are no rate schedules; and every plan quote is 1 unless a test passes one.
const BIND_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

interface Registry { licenses: License[]; parties: EconomicAgreement["parties"] }

/** What an honest server would know about this agreement's deal, with the registry's licenses and parties. */
function server(ag: EconomicAgreement, registry: Registry, over: Partial<ServerEconomicsFacts> = {}): ServerEconomicsFacts {
  return {
    feeBps: ag.fee.feeBps,
    feeRecipient: ag.fee.feeRecipient ?? BIND_ZERO_ADDRESS,
    currency: { code: "USDC", decimals: 6 },
    now: ag.asOf + 600,
    intendedUse: structuredClone(ag.use),
    licenses: structuredClone(registry.licenses),
    parties: registry.parties.flatMap((p) => (p.payTo === null ? [] : [{ partyId: p.partyId, payTo: p.payTo }])),
    unitFacts: Object.fromEntries(ag.units.map((u) => [u.unitRef, { components: structuredClone(u.components), measures: structuredClone(u.measures) }])),
    schedules: [],
    forbiddenRecipients: [address(0xe5c0f)],
    ...over,
  };
}

/** The units the accepted-plan compiler would hand over, each paying its operator at the given address. */
function planUnits(ag: EconomicAgreement, payoutAddress: Record<string, string>, quote = 1n): PlanSplitUnit[] {
  return ag.units.map((u) => {
    const g = BigInt(u.gross);
    const f = (g * BigInt(ag.fee.feeBps)) / 10000n;
    return { nodeId: u.unitRef, operator: payoutAddress[u.unitRef]!, payoutAddress: payoutAddress[u.unitRef]!, quote, g, f, n: g - f };
  });
}

const refusal = (r: PlanSplitResult) => (r.ok ? "ok" : r.code);

/**
 * The 850 case, with the registry's copies of its licenses and parties taken before any caller edit.
 * The registry stores D's requirements as chargeD declares them, [setup, unit-fee, run], which is not
 * requirementId order: bind compares license copies verbatim, so the agreement must carry them as given.
 */
function registeredDiamond(edit: (rights: ContributionRightsInput) => void = () => {}): { value: Input; registry: Registry } {
  const rights = termsDiamond(["ev-1"], ["ev-1"]);
  edit(rights);
  const value = input(rights);
  return { value, registry: { licenses: structuredClone(rights.licenses), parties: structuredClone(value.base.parties) } };
}

const registryKey = (entry: { licenseId: string; version: number }): string => `${entry.licenseId}@${entry.version}`;

function bindCompiled(value: Input, registry: Registry, quote = 1n) {
  const result = compiled(value);
  const operator = registry.parties.find(({ partyId }) => partyId === "operator")!.payTo!;
  const split = netSplitterFor({ agreement: result.agreement, accepted: null, server: server(result.agreement, registry) });
  return { result, outcome: split(planUnits(result.agreement, { u1: operator }, quote)) };
}

describe("recipients are checked by bind, not by compileContributionPayees", () => {
  it("bind: the unmodified 850 case binds against registry licenses and parties and pays D 850", () => {
    const { value, registry } = registeredDiamond();
    const { outcome } = bindCompiled(value, registry);
    if (!outcome.ok) throw new Error(outcome.code);
    const payTo = registry.parties.find(({ partyId }) => partyId === maker("D"))!.payTo!.toLowerCase();
    const toD = outcome.units[0]!.payouts.filter(({ recipient }) => recipient === payTo);
    expect(toD.reduce((sum, payout) => sum + BigInt(payout.amount), 0n)).toBe(850n);
  });

  it("bind: a caller-changed payTo for D still compiles, and bind refuses it PARTY_MISMATCH", () => {
    const { value, registry } = registeredDiamond();
    value.base.parties.find(({ partyId }) => partyId === maker("D"))!.payTo = address(999);
    const { result, outcome } = bindCompiled(value, registry);
    expect(result.ok).toBe(true);
    expect(refusal(outcome)).toBe(`economics:PARTY_MISMATCH:${maker("D")}`);
  });

  it("bind: a caller registry copy naming another licensor for D still compiles, and bind refuses it LICENSE_MISMATCH", () => {
    const { value, registry } = registeredDiamond();
    value.units[0]!.rights.licenses.find(({ subject }) => subject === "D")!.licensor = "maker-other";
    value.base.parties.push({ partyId: "maker-other", label: "Other maker", kind: "person", payTo: address(998) });
    const { result, outcome } = bindCompiled(value, registry);
    expect(result.ok).toBe(true);
    expect(result.agreement.clauses.filter((entry) => entry.subject === "D").map((entry) => entry.to))
      .toEqual([{ party: "maker-other" }, { party: "maker-other" }, { party: "maker-other" }]);
    expect(refusal(outcome)).toBe(`economics:LICENSE_MISMATCH:${termsPin("D").licenseId}@1`);
  });
});

describe("license bodies are emitted as the registry gave them", () => {
  it("registry bodies: the agreement carries each reached pin's registry copy with every array in its given order", () => {
    const { value, registry } = registeredDiamond((rights) => {
      const d = rights.licenses.find(({ subject }) => subject === "D")!;
      d.grants.fieldsOfUse = ["testing", "research"];
      d.grants.regions = ["US", "CA"];
    });
    expect(registry.licenses.find(({ subject }) => subject === "D")!.requires.payments.map(({ requirementId }) => requirementId))
      .toEqual(["setup", "unit-fee", "run"]);
    const result = exact(value);
    expect(result.agreement.licenses.map(registryKey)).toEqual(registry.licenses.map(registryKey).sort());
    for (const emitted of result.agreement.licenses) {
      expect(emitted).toEqual(registry.licenses.find((entry) => registryKey(entry) === registryKey(emitted)));
    }
    const d = result.agreement.licenses.find(({ subject }) => subject === "D")!;
    expect(d.requires.payments.map(({ requirementId }) => requirementId)).toEqual(["setup", "unit-fee", "run"]);
    expect(d.grants.fieldsOfUse).toEqual(["testing", "research"]);
    expect(d.grants.regions).toEqual(["US", "CA"]);
  });

  it("registry bodies: hashes and amounts equal those of the same deal with D's requirements pre-sorted", () => {
    const { value } = registeredDiamond();
    const sorted = registeredDiamond((rights) => {
      payments(rights, "D").sort((a, b) => (a.requirementId < b.requirementId ? -1 : a.requirementId > b.requirementId ? 1 : 0));
    }).value;
    const given = exact(value);
    const presorted = exact(sorted);
    expect(hashNormalizedAgreement(normalizeAgreement(given.agreement)))
      .toEqual(hashNormalizedAgreement(normalizeAgreement(presorted.agreement)));
    expect(given.compiled).toEqual(presorted.compiled);
    expect(given.trail).toEqual(presorted.trail);
    expect(given.grants).toEqual(presorted.grants);
    expect(totalFor(given, "D", "u1")).toBe(850n);
  });

  it("registry bodies: two units carrying D's license with payments in different orders compile and emit u1's copy", () => {
    const first = chargeD(termsGraph(["R", "D"]));
    link(first, "R", "D", ["ev-1"]);
    const second = chargeD(termsGraph(["R2", "D"]));
    link(second, "R2", "D", ["ev-2"]);
    payments(second, "D").reverse();
    const value = input(first);
    addUnit(value, second);
    const given = structuredClone(first.licenses.find(({ subject }) => subject === "D")!);
    const result = exact(value);
    expect(result.agreement.licenses.filter(({ subject }) => subject === "D")).toEqual([given]);
    expect(payments(second, "D").map(({ requirementId }) => requirementId)).toEqual(["run", "unit-fee", "setup"]);
    // Listing u2 first changes nothing: u1 is first in unitRef order.
    const reversed = structuredClone(value);
    reversed.units.reverse();
    reversed.base.units.reverse();
    expect(compiled(reversed)).toEqual(result);
  });
});

describe("per-unit trail", () => {
  it("per-unit trail: in the 1,100 case each unit's per-use evidence is its own uses and ids, credited to the parent that made them", () => {
    const first = chargeD(termsGraph(["R", "D"]));
    link(first, "R", "D", ["ev-1", "ev-2"]);
    const second = chargeD(termsGraph(["R2", "D"]));
    link(second, "R2", "D", ["ev-3"]);
    const value = input(first);
    addUnit(value, second);
    const result = exact(value);
    expect(trailFor(result, "D", "run").perUnit).toEqual([
      { unitRef: "u1", uses: "2", edges: [{ from: "R", invocations: ["ev-1", "ev-2"] }] },
      { unitRef: "u2", uses: "1", edges: [{ from: "R2", invocations: ["ev-3"] }] },
    ]);
    // Each unit's per-use line is the rate times that unit's own uses, as the trail records them.
    for (const { unitRef, uses } of trailFor(result, "D", "run").perUnit) {
      expect(amount(result, termsClause("D", "run"), unitRef)).toBe(String(100n * BigInt(uses)));
      expect(result.agreement.units.find((unit) => unit.unitRef === unitRef)!.components).toContainEqual({ ref: "D", uses });
    }
  });

  it("per-unit trail: two parents in one unit are credited their own ids, uses is 2 and the fixed charge appears once", () => {
    const rights = chargeD(termsGraph(["R", "B", "C", "D"]));
    link(rights, "R", "B", ["ev-b"]);
    link(rights, "R", "C", ["ev-c"]);
    link(rights, "B", "D", ["x"]);
    link(rights, "C", "D", ["y"]);
    const result = exact(input(rights));
    const evidence = [{ unitRef: "u1", uses: "2", edges: [{ from: "B", invocations: ["x"] }, { from: "C", invocations: ["y"] }] }];
    for (const requirement of ["run", "setup", "unit-fee"]) expect(trailFor(result, "D", requirement).perUnit).toEqual(evidence);
    expect(amount(result, termsClause("D", "run"))).toBe("200");
    const fee = termsClause("D", "unit-fee");
    expect(result.agreement.clauses.filter((entry) => entry.clauseId === fee)).toHaveLength(1);
    expect(result.compiled.units[0]!.clauses.filter((entry) => entry.clauseId === fee)).toEqual([{ clauseId: fee, amount: "50" }]);
  });
});

describe("quote, clause limit and unit on refusals", () => {
  it("quote: a quote of 0 refuses CONTRIBUTION_INPUT_INVALID and names its unit", () => {
    const value = input(graph());
    addUnit(value, graph(["R2"]));
    value.units[1]!.quote = "0";
    const result = refused(value, "CONTRIBUTION_INPUT_INVALID", "u2");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]).toMatchObject({ path: ["units", "1", "quote"], unitRef: "u2" });
    expect(result.refusals[0]!.message).toContain("unit u2");
  });

  it("clause limit: 128 units with no requirements refuse CONTRIBUTION_CLAUSES_EXCEEDED with count and limit, not a schema refusal", () => {
    const sized = (count: number): Input => {
      const value = input(graph());
      value.base.units = Array.from({ length: count }, (_, index) => ({ unitRef: `u${index + 1}`, label: `Unit ${index + 1}`, gross: "10000", components: [], measures: [] }));
      value.units = value.base.units.map(({ unitRef }) => ({ unitRef, operator: "operator", quote: "1", rights: graph() }));
      return value;
    };
    const result = refused(sized(128), "CONTRIBUTION_CLAUSES_EXCEEDED");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.message).toContain("129 clauses");
    expect(result.refusals[0]!.message).toContain("limit of 128");
    // One base clause and 127 operator clauses is exactly the limit, and compiles.
    expect(compiled(sized(127)).agreement.clauses).toHaveLength(128);
  });

  it("unit on refusals: a resolver refusal from u2's graph carries unitRef u2", () => {
    const value = input(graph());
    const other = graph(["R2"]);
    edge(other, "R2", "unlisted");
    addUnit(value, other);
    const result = refused(value, "CONTRIBUTION_RIGHTS_UNKNOWN", "unlisted");
    expect(result.refusals.map(({ unitRef }) => unitRef)).toEqual(["u2"]);
  });

  it.each([
    ["base license clause", ["base", "clauses", "0", "underLicense"], (value: Input) => { value.base.clauses[0]!.underLicense = pin("D"); }],
    ["base license", ["base", "licenses", "0"], (value: Input) => { value.base.licenses = [license("D")]; }],
    ["base use", ["base", "use", "modifies"], (value: Input) => { value.base.use.modifies = ["D"]; }],
    ["revoked list", ["revoked"], (value: Input) => { value.revoked = Array.from({ length: 65 }, (_, index) => pin(`revoked-${index}`)); }],
  ] as const)("unit on refusals: a %s refusal names no unit", (_name, path, mutate) => {
    const value = input();
    mutate(value);
    const result = refused(value, "CONTRIBUTION_INPUT_INVALID");
    const matches = result.refusals.filter((entry) => entry.path.join("/") === path.join("/"));
    expect(matches).toHaveLength(1);
    expect(matches[0]).not.toHaveProperty("unitRef");
    expect(matches[0]!.message).not.toContain("unit u1");
  });

  it("unit on refusals: a failure inside compilation is CONTRIBUTION_COMPILE_FAILED and does not blame the JSON data", async () => {
    vi.resetModules();
    vi.doMock("../economics/index.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../economics/index.js")>()),
      compileEconomics: () => { throw new Error("compiler failed"); },
    }));
    try {
      const { compileContributionPayees: isolated } = await import("./contribution-payees.js");
      let result: ReturnType<typeof compileContributionPayees> | undefined;
      expect(() => { result = isolated(input(), {}); }).not.toThrow();
      if (result === undefined || result.ok) throw new Error("Expected a refusal");
      expect(result.refusals).toHaveLength(1);
      expect(result.refusals[0]!.code).toBe("CONTRIBUTION_COMPILE_FAILED");
      expect(result.refusals[0]!.message).not.toMatch(/json|data|input/i);
      expect(result.refusals[0]).not.toHaveProperty("unitRef");
    } finally {
      vi.doUnmock("../economics/index.js");
      vi.resetModules();
    }
  });
});

describe("per-use subjects, untrusted unit ids, agreement limits and non-JSON input", () => {
  it("per-use subject: D's license charging per use of component B refuses, naming D and its unit", () => {
    const rights = termsGraph(["R", "B", "D"]);
    link(rights, "R", "B", ["ev-b1", "ev-b2", "ev-b3"]);
    link(rights, "R", "D", ["ev-d1"]);
    payments(rights, "D").push({ requirementId: "run", role: "protocol-author", per: "using-unit", payee: { licensor: true }, rule: { kind: "per_use", rate: "100", per: { component: "B" }, cap: null } });
    const result = refused(input(rights), "CONTRIBUTION_TERMS_UNSUPPORTED", "D");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.message).toMatch(/\bD\b/);
    expect(result.refusals[0]!.message).toContain("u1");
    expect(result).not.toHaveProperty("agreement");
  });

  it("per-use subject: a per-use charge on a unit measure refuses the same way", () => {
    const rights = termsGraph(["R", "D"]);
    link(rights, "R", "D", ["ev-d1"]);
    payments(rights, "D").push({ requirementId: "hourly", role: "protocol-author", per: "using-unit", payee: { licensor: true }, rule: { kind: "per_use", rate: "100", per: { measure: "hours" }, cap: null } });
    const value = input(rights);
    value.base.units[0]!.measures = [{ key: "hours", value: "2" }];
    const result = refused(value, "CONTRIBUTION_TERMS_UNSUPPORTED", "D");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.message).toMatch(/\bD\b/);
    expect(result.refusals[0]!.message).toContain("u1");
  });

  it("untrusted unit id: a 5,000-character unitRef with a line break is never echoed", () => {
    const unitRef = `u\n${"x".repeat(4998)}`;
    expect(unitRef).toHaveLength(5000);
    const value = input(graph());
    value.base.units[0]!.unitRef = unitRef;
    value.units[0]!.unitRef = unitRef;
    value.units[0]!.quote = "0";
    const result = refused(value, "CONTRIBUTION_INPUT_INVALID");
    const quote = result.refusals.find(({ path }) => path.join("/") === "units/0/quote");
    expect(quote).toBeDefined();
    expect(quote).not.toHaveProperty("unitRef");
    for (const refusal of result.refusals) {
      expect(refusal).not.toHaveProperty("unitRef");
      expect(refusal.message).not.toContain("\n");
      expect(refusal.message).not.toContain("x".repeat(129));
      expect(refusal.message.length).toBeLessThan(1000);
    }
  });

  it("untrusted operator id: a 5,000-character operator with a line break is never echoed", () => {
    const operator = `o\n${"x".repeat(4998)}`;
    expect(operator).toHaveLength(5000);
    const value = input(graph());
    value.units[0]!.operator = operator;
    const result = refused(value, "CONTRIBUTION_INPUT_INVALID");
    expect(result.refusals.map(({ path }) => path.join("/"))).toContain("units/0/operator");
    expect(result.refusals.some(({ message }) => message.includes("(invalid operator id)"))).toBe(true);
    for (const refusal of result.refusals) {
      for (const field of [refusal.code, refusal.message, ...refusal.path, refusal.unitRef ?? ""]) {
        expect(field).not.toContain("\n");
        expect(field).not.toContain("x".repeat(129));
      }
      expect(JSON.stringify(refusal)).not.toContain("\\n");
      expect(JSON.stringify(refusal)).not.toContain("x".repeat(129));
    }
  });

  /** Units whose graphs reach the given numbers of distinct free-grant contributions, all licensed by one party. */
  function freeGrants(sizes: number[]): Input {
    const rightsFor = (unit: number, size: number): ContributionRightsInput => {
      const refs = Array.from({ length: size }, (_, index) => `c${unit}-${index}`);
      const rights = graph(refs);
      for (const entry of rights.licenses) entry.licensor = "author-shared";
      // Fan out under two parents so no contribution exceeds 32 dependencies or the depth limit.
      for (let index = 1; index < size; index += 1) edge(rights, refs[index <= 32 ? 0 : 1]!, refs[index]!);
      return rights;
    };
    const value = input(rightsFor(1, sizes[0]!));
    value.base.parties = [
      ...value.base.parties.filter(({ partyId }) => partyId === "buyer" || partyId === "operator"),
      { partyId: "author-shared", label: "Shared author", kind: "person", payTo: address(4242) },
    ];
    for (const [index, size] of sizes.slice(1).entries()) addUnit(value, rightsFor(index + 2, size), `u${index + 2}`);
    return value;
  }

  it("license limit: one more distinct free grant than the agreement's license limit refuses CONTRIBUTION_LICENSES_EXCEEDED", () => {
    const result = refused(freeGrants([64, 1]), "CONTRIBUTION_LICENSES_EXCEEDED");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.message).toContain("65 licenses");
    expect(result.refusals[0]!.message).toContain("limit of 64");
    expect(result.refusals.some(({ code }) => code === "SCHEMA_INVALID")).toBe(false);
  });

  it("license limit: exactly the agreement's license limit compiles", () => {
    const result = compiled(freeGrants([63, 1]));
    expect(result.agreement.licenses).toHaveLength(64);
    expect(result.grants).toHaveLength(64);
  });

  /** One unit whose licenses carry the given number of distribution-paid requirements, eight per license. */
  function distributions(count: number): Input {
    const refs = ["R", ...Array.from({ length: Math.ceil(count / 8) }, (_, index) => `D${index}`)];
    const rights = graph(refs);
    for (const ref of refs.slice(1)) edge(rights, "R", ref);
    for (let index = 0; index < count; index += 1) {
      const ref = refs[1 + Math.floor(index / 8)]!;
      rights.licenses.find(({ subject }) => subject === ref)!.requires.payments.push({
        ...fixed(`share-${index % 8}`, "1"),
        payee: { distribution: [{ party: "author-shared", weight: 1, role: null, subject: null }] },
      });
    }
    const value = input(rights);
    value.base.parties.push({ partyId: "author-shared", label: "Shared author", kind: "person", payTo: address(4242) });
    return value;
  }

  it("split limit: one more split than the agreement's split limit refuses CONTRIBUTION_SPLITS_EXCEEDED", () => {
    const result = refused(distributions(65), "CONTRIBUTION_SPLITS_EXCEEDED");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.message).toContain("65 splits");
    expect(result.refusals[0]!.message).toContain("limit of 64");
    expect(result.refusals.some(({ code }) => code === "SCHEMA_INVALID")).toBe(false);
  });

  it("split limit: exactly the agreement's split limit compiles", () => {
    const result = compiled(distributions(64));
    expect(result.agreement.splits).toHaveLength(64);
  });

  it("non-JSON input: a getter on base.fee refuses CONTRIBUTION_INPUT_INVALID with path []", () => {
    const value = input(graph());
    Object.defineProperty(value.base, "fee", { enumerable: true, get: () => ({ feeBps: 0, feeRecipient: null }) });
    const result = refused(value, "CONTRIBUTION_INPUT_INVALID");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]!.path).toEqual([]);
  });
});

describe("percent and pass-through terms", () => {
  /** R reaches D through both B and C; D's license carries only the given requirement. */
  function reachedTwice(requirement: PaymentRequirement, cFirst = false): ContributionRightsInput {
    const rights = termsGraph(["R", "B", "C", "D"]);
    link(rights, "R", "B", ["ev-b"]);
    link(rights, "R", "C", ["ev-c"]);
    if (cFirst) {
      link(rights, "C", "D", ["ev-2"]);
      link(rights, "B", "D", ["ev-1"]);
    } else {
      link(rights, "B", "D", ["ev-1"]);
      link(rights, "C", "D", ["ev-2"]);
    }
    payments(rights, "D").push(requirement);
    return rights;
  }

  const percent: PaymentRequirement = {
    requirementId: "royalty", role: "protocol-author", per: "using-unit", payee: { licensor: true },
    rule: { kind: "percent", bps: 500, of: "gross", min: null, max: null, rateSource: null },
  };
  const passThrough = (per: PaymentRequirement["per"]): PaymentRequirement => ({
    requirementId: "materials", role: "protocol-author", per, payee: { licensor: true },
    rule: { kind: "pass_through", cost: "700", markupBps: 0, costRef: null },
  });

  /** Two units, each reaching D through two parents, with D's license carrying only the given requirement. */
  function twoUnits(requirement: PaymentRequirement): Input {
    const value = input(reachedTwice(requirement));
    const second = termsGraph(["R2", "B", "C", "D"]);
    link(second, "R2", "B", ["ev-b2"]);
    link(second, "R2", "C", ["ev-c2"]);
    link(second, "B", "D", ["ev-3"]);
    link(second, "C", "D", ["ev-4"]);
    payments(second, "D").push(structuredClone(requirement));
    addUnit(value, second);
    return value;
  }

  it("percent: D reached through B and C pays 500 bps of gross once, as compileEconomics computes it", () => {
    const value = input(reachedTwice(percent));
    const result = exact(value);
    const id = termsClause("D", "royalty");
    expect(result.agreement.clauses.filter((entry) => entry.clauseId === id)).toHaveLength(1);
    expect(result.agreement.clauses.find((entry) => entry.clauseId === id)).toMatchObject({ rule: percent.rule, appliesTo: { usingComponent: "D" } });
    expect(result.trail.filter((entry) => entry.clauseId === id)).toHaveLength(1);
    expect(trailFor(result, "D", "royalty")).toMatchObject({ via: ["B", "C"], invocations: ["ev-1", "ev-2"], units: ["u1"] });
    const recomputed = compileEconomics(result.agreement, {});
    if (!recomputed.ok) throw new Error("Expected the agreement to compile");
    const own = recomputed.units[0]!.clauses.find((entry) => entry.clauseId === id)!.amount;
    expect(own).toBe("500");
    expect(amount(result, id)).toBe("500");
    expect(linesFor(result, "D", "u1")).toEqual([{ clauseId: id, amount: 500n }]);
    expect(totalFor(result, "D", "u1")).toBe(500n);
    expect(amount(result, "operator/u1")).toBe("9500");
    const unit = result.compiled.units[0]!;
    expect(unit.clauses.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)).toBe(BigInt(unit.gross) - BigInt(unit.fee));
    // Which reference to D is listed first changes nothing.
    expect(compiled(input(reachedTwice(percent, true)))).toEqual(result);
  });

  it("pass_through per agreement: D used in two units is charged 700 in total, not 1,400", () => {
    const result = exact(twoUnits(passThrough("agreement")));
    const id = termsClause("D", "materials");
    expect(result.agreement.clauses.filter((entry) => entry.clauseId === id)).toHaveLength(1);
    expect(result.agreement.clauses.find((entry) => entry.clauseId === id)!.appliesTo).toEqual({ oncePerAgreementUsing: "D" });
    expect(result.trail.filter((entry) => entry.clauseId === id)).toHaveLength(1);
    const lines = ["u1", "u2"].map((unitRef) => BigInt(amount(result, id, unitRef)));
    expect(lines).toEqual([350n, 350n]);
    expect(totalFor(result, "D", "u1") + totalFor(result, "D", "u2")).toBe(700n);
    for (const unit of result.compiled.units) {
      expect(unit.clauses.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)).toBe(BigInt(unit.gross) - BigInt(unit.fee));
    }
  });

  it("pass_through per using-unit: each unit charges 700 once although it reaches D twice", () => {
    const result = exact(twoUnits(passThrough("using-unit")));
    const id = termsClause("D", "materials");
    expect(result.agreement.clauses.filter((entry) => entry.clauseId === id)).toHaveLength(1);
    expect(result.agreement.clauses.find((entry) => entry.clauseId === id)!.appliesTo).toEqual({ usingComponent: "D" });
    for (const unitRef of ["u1", "u2"]) {
      expect(result.compiled.units.find((unit) => unit.unitRef === unitRef)!.clauses.filter((entry) => entry.clauseId === id))
        .toEqual([{ clauseId: id, amount: "700" }]);
      expect(totalFor(result, "D", unitRef)).toBe(700n);
      expect(result.agreement.units.find((unit) => unit.unitRef === unitRef)!.components).toContainEqual({ ref: "D", uses: "2" });
    }
    for (const unit of result.compiled.units) {
      expect(unit.clauses.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)).toBe(BigInt(unit.gross) - BigInt(unit.fee));
    }
  });
});

describe("invalid base ids are never echoed", () => {
  const untrusted = `z\n${"q".repeat(4998)}`;

  function neverEchoed(value: Input, placeholder: string): void {
    expect(untrusted).toHaveLength(5000);
    const result = refused(value, "CONTRIBUTION_INPUT_INVALID");
    const slices = Array.from({ length: untrusted.length - 999 }, (_, start) => untrusted.slice(start, start + 1000));
    for (const refusal of result.refusals) {
      const fields = [refusal.code, refusal.message, ...refusal.path, refusal.unitRef ?? "", JSON.stringify(refusal)];
      // Boolean checks, so a failure never prints the 5,000-character value either.
      for (const field of fields) {
        expect(field.includes(untrusted), `refusal at ${refusal.path.join("/")} repeats the value`).toBe(false);
        expect(field.includes("\n"), `refusal at ${refusal.path.join("/")} contains a line break`).toBe(false);
        expect(slices.some((slice) => field.includes(slice)), `refusal at ${refusal.path.join("/")} repeats a 1,000-character slice`).toBe(false);
      }
    }
    expect(result.refusals.some(({ message }) => message.includes(placeholder))).toBe(true);
  }

  it("base license subject: a 5,000-character subject with a line break prints (invalid subject)", () => {
    const value = input();
    value.base.licenses = [{ ...license("D"), subject: untrusted }];
    neverEchoed(value, "(invalid subject)");
  });

  it("base clause id: a 5,000-character clauseId with a line break prints (invalid clause id)", () => {
    const value = input();
    value.base.clauses[0]!.clauseId = untrusted;
    value.base.clauses[0]!.underLicense = pin("D");
    neverEchoed(value, "(invalid clause id)");
  });

  it("base modifies: a 5,000-character ref with a line break prints (invalid ref)", () => {
    const value = input();
    value.base.use.modifies = [untrusted];
    neverEchoed(value, "(invalid ref)");
  });
});
