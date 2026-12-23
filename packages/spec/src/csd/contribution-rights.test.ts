import { describe, expect, it } from "vitest";
import {
  compileEconomics,
  type EconomicAgreement,
  type License,
  type PaymentRequirement,
} from "../economics/index.js";
import { resolveContributionRights, type ContributionRightsInput } from "./contribution-rights.js";

type Resolved = Extract<ReturnType<typeof resolveContributionRights>, { ok: true }>;
type Compiled = Extract<ReturnType<typeof compileEconomics>, { ok: true }>;

const pin = (ref: string, version = 1) => ({ licenseId: `license-${ref}`, version });
const edge = (ref: string, invocation: string, derivative: "compose" | "modify" = "compose") => ({
  ref,
  license: pin(ref),
  derivative,
  invocations: [invocation],
});

function license(ref: string, payments: PaymentRequirement[] = []): License {
  return {
    ...pin(ref),
    label: `Test license ${ref}`,
    licensor: `maker-${ref}`,
    subject: ref,
    class: "open",
    shareAlikeTag: null,
    grants: { commercialUse: true, compose: true, resell: true, modify: true, fieldsOfUse: ["*"], regions: ["*"] },
    requires: { attribution: false, payments },
    validFrom: null,
    validUntil: null,
    authority: "counterparty-accepted",
  };
}

function setup(amount = "700"): PaymentRequirement {
  return {
    requirementId: "setup",
    role: "protocol-author",
    per: "agreement",
    payee: { licensor: true },
    rule: { kind: "fixed", amount },
  };
}

function diamond(sameInvocation = false): ContributionRightsInput {
  return {
    root: "A",
    contributions: [
      { ref: "A", license: pin("A"), dependsOn: [edge("B", "call-B"), edge("C", "call-C")] },
      { ref: "B", license: pin("B"), dependsOn: [edge("D", "ev-1")] },
      { ref: "C", license: pin("C"), dependsOn: [edge("D", sameInvocation ? "ev-1" : "ev-2")] },
      { ref: "D", license: pin("D"), dependsOn: [] },
    ],
    licenses: [
      license("A"),
      license("B"),
      license("C"),
      license("D", [
        setup(),
        {
          requirementId: "per-run",
          role: "protocol-author",
          per: "using-unit",
          payee: { licensor: true },
          rule: { kind: "per_use", rate: "100", per: { component: "D" }, cap: null },
        },
      ]),
    ],
  };
}

function resolved(input: unknown): Resolved {
  const result = resolveContributionRights(input);
  if (!result.ok) throw new Error(`expected resolved rights, got ${JSON.stringify(result.refusals)}`);
  return result;
}

function refused(input: unknown, code?: string) {
  const result = resolveContributionRights(input);
  if (result.ok) throw new Error("expected contribution rights to be refused");
  expect(result.refusals.length).toBeGreaterThan(0);
  if (code !== undefined) expect(result.refusals.map((r) => r.code)).toContain(code);
  return result.refusals;
}

function agreement(rights: Resolved): EconomicAgreement {
  const partyIds = [...new Set(["test-buyer", "test-operator", ...rights.parties])].sort();
  return {
    schema: "pcc.economic-agreement.v1",
    agreementId: "test-nested-rights",
    version: 1,
    supersedes: null,
    asOf: 1,
    currency: { code: "ZZT", decimals: 0 },
    payer: "test-buyer",
    parties: partyIds.map((partyId, i) => ({
      partyId,
      label: partyId,
      kind: "person",
      payTo: `0x${(i + 1).toString(16).padStart(40, "0")}`,
    })),
    units: [{ unitRef: "test-unit", label: "Test unit", gross: "10000", components: rights.components, measures: [] }],
    licenses: rights.licenses,
    splits: rights.splits,
    clauses: [
      ...rights.clauses,
      {
        clauseId: "operator-rest",
        label: "Operator residual",
        role: "operator",
        subject: null,
        underLicense: null,
        appliesTo: { allUnits: true },
        to: { party: "test-operator" },
        rule: { kind: "residual" },
      },
    ],
    use: {
      commercial: true,
      composite: rights.composite,
      resell: false,
      fieldOfUse: "test-manufacturing",
      region: "test-region",
      modifies: rights.modifies,
      outbound: { class: "permissive", shareAlikeTag: null },
    },
    fee: { feeBps: 0, feeRecipient: null },
    terms: { acceptBy: null, changePolicy: "new-version-required" },
  };
}

function compiled(rights: Resolved): Compiled {
  const result = compileEconomics(agreement(rights));
  if (!result.ok) throw new Error(`expected compiled economics, got ${JSON.stringify(result.refusals)}`);
  return result;
}

function paid(result: Compiled, partyId: string): string {
  return result.units[0]!.legs
    .filter((leg) => leg.partyIds.includes(partyId))
    .reduce((sum, leg) => sum + BigInt(leg.amount), 0n)
    .toString();
}

describe("resolveContributionRights", () => {
  it("flattens a diamond into one setup and one metered clause, paying D directly", () => {
    const result = resolved(diamond());
    expect(result.components).toEqual([
      { ref: "A", uses: "1" },
      { ref: "B", uses: "1" },
      { ref: "C", uses: "1" },
      { ref: "D", uses: "2" },
    ]);
    expect(result.clauses).toHaveLength(2);
    expect(result.clauses.map((clause) => clause.clauseId)).toEqual(["license-D@1/per-run", "license-D@1/setup"]);
    expect(result.clauses).toEqual(expect.arrayContaining([
      expect.objectContaining({
        clauseId: "license-D@1/setup",
        role: "protocol-author",
        subject: "D",
        underLicense: pin("D"),
        to: { party: "maker-D" },
        appliesTo: { oncePerAgreementUsing: "D" },
        rule: { kind: "fixed", amount: "700" },
      }),
      expect.objectContaining({
        clauseId: "license-D@1/per-run",
        subject: "D",
        to: { party: "maker-D" },
        appliesTo: { usingComponent: "D" },
        rule: { kind: "per_use", rate: "100", per: { component: "D" }, cap: null },
      }),
    ]));
    expect(result.trail).toEqual(["per-run", "setup"].map((requirementId) => ({
      clauseId: `license-D@1/${requirementId}`,
      paths: [["A", "B", "D"], ["A", "C", "D"]],
      invocations: ["ev-1", "ev-2"],
    })));
    expect(result.splits).toEqual([]);
    expect(result.modifies).toEqual([]);
    expect(result.composite).toBe(true);
    expect(result.parties).toEqual(["maker-A", "maker-B", "maker-C", "maker-D"]);
    const economics = compiled(result);
    expect(economics.units[0]!.clauses).toEqual([
      { clauseId: "license-D@1/per-run", amount: "200" },
      { clauseId: "license-D@1/setup", amount: "700" },
      { clauseId: "operator-rest", amount: "9100" },
    ]);
    expect(paid(economics, "maker-D")).toBe("900");
    expect(paid(economics, "test-operator")).toBe("9100");
    expect(paid(economics, "maker-B")).toBe("0");
    expect(paid(economics, "maker-C")).toBe("0");
  });

  it("counts a repeated invocation id once even when two paths reach it", () => {
    const result = resolved(diamond(true));
    expect(result.components.find((component) => component.ref === "D")!.uses).toBe("1");
    expect(result.trail.find((entry) => entry.clauseId === "license-D@1/setup")).toEqual({
      clauseId: "license-D@1/setup",
      paths: [["A", "B", "D"], ["A", "C", "D"]],
      invocations: ["ev-1"],
    });
    const economics = compiled(result);
    expect(economics.units[0]!.clauses.find((clause) => clause.clauseId === "license-D@1/per-run")!.amount).toBe("100");
    expect(paid(economics, "maker-D")).toBe("800");
    expect(paid(economics, "test-operator")).toBe("9200");
  });

  it("the economics compiler rejects a second payment for the same setup requirement", () => {
    const input = agreement(resolved(diamond()));
    const clause = input.clauses.find((entry) => entry.clauseId === "license-D@1/setup")!;
    input.clauses.push({ ...clause, clauseId: "duplicate-path-setup" });
    const result = compileEconomics(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.code)).toContain("LICENSE_PAYMENT_UNMATCHED");
  });

  it("pays a wrapper only for its own requirement without changing D's clauses", () => {
    const input = diamond();
    input.licenses.find((entry) => entry.subject === "B")!.requires.payments.push(setup("50"));
    const result = resolved(input);
    expect(result.clauses).toHaveLength(3);
    expect(result.clauses.filter((clause) => clause.subject === "D")).toEqual(resolved(diamond()).clauses);
    expect(result.clauses.find((clause) => clause.subject === "B")).toMatchObject({
      clauseId: "license-B@1/setup",
      subject: "B",
      to: { party: "maker-B" },
      appliesTo: { oncePerAgreementUsing: "B" },
      rule: { kind: "fixed", amount: "50" },
    });
    expect(result.splits).toEqual([]);
    const economics = compiled(result);
    expect(paid(economics, "maker-B")).toBe("50");
    expect(paid(economics, "maker-C")).toBe("0");
    expect(paid(economics, "maker-D")).toBe("900");
    expect(paid(economics, "test-operator")).toBe("9050");
  });

  it("emits the root's own requirement with one root path and no incoming invocations", () => {
    const input = diamond();
    input.licenses.find((entry) => entry.subject === "A")!.requires.payments.push(setup("50"));
    const result = resolved(input);
    expect(result.components.find((entry) => entry.ref === "A")!.uses).toBe("1");
    expect(result.trail.find((entry) => entry.clauseId === "license-A@1/setup")).toEqual({
      clauseId: "license-A@1/setup",
      paths: [["A"]],
      invocations: [],
    });
    expect(result.clauses.find((entry) => entry.subject === "A")).toMatchObject({
      subject: "A",
      to: { party: "maker-A" },
      appliesTo: { oncePerAgreementUsing: "A" },
    });
    const economics = compiled(result);
    expect(paid(economics, "maker-A")).toBe("50");
    expect(paid(economics, "maker-D")).toBe("900");
    expect(paid(economics, "test-operator")).toBe("9050");
  });

  it("uses only the licensor's distribution for a required payment", () => {
    const input = diamond();
    input.licenses.find((entry) => entry.subject === "D")!.requires.payments[0]!.payee = {
      distribution: [
        { party: "test-author-Z", weight: 1, role: "dataset-contributor", subject: "dataset-Z" },
        { party: "test-author-A", weight: 3, role: null, subject: null },
      ],
    };
    const result = resolved(input);
    expect(result.clauses.find((clause) => clause.clauseId === "license-D@1/setup")!.to).toEqual({ split: "license-D@1/setup/split" });
    expect(result.splits).toEqual([expect.objectContaining({
      splitId: "license-D@1/setup/split",
      members: [
        { to: { party: "test-author-A" }, weight: 3, role: null, subject: null },
        { to: { party: "test-author-Z" }, weight: 1, role: "dataset-contributor", subject: "dataset-Z" },
      ],
    })]);
    expect(result.parties).toEqual(["maker-A", "maker-B", "maker-C", "maker-D", "test-author-A", "test-author-Z"]);
    const economics = compiled(result);
    expect(paid(economics, "test-author-A")).toBe("525");
    expect(paid(economics, "test-author-Z")).toBe("175");
    expect(paid(economics, "maker-D")).toBe("200");
    expect(paid(economics, "maker-B")).toBe("0");
  });

  it("ignores unreachable contributions, their edges, and unselected registry licenses", () => {
    const input = diamond();
    input.contributions.push({ ref: "unused", license: pin("unused"), dependsOn: [edge("unknown", "unused-invocation")] });
    input.licenses.push(license("unselected", [setup("5000")]));
    expect(resolved(input)).toEqual(resolved(diamond()));
  });

  it("emits one root component with no edges and records modification uses", () => {
    const input = diamond();
    const rootOnly = resolved({ root: "A", contributions: [{ ref: "A", license: pin("A"), dependsOn: [] }], licenses: input.licenses });
    expect(rootOnly.components).toEqual([{ ref: "A", uses: "1" }]);
    expect(rootOnly.composite).toBe(false);
    expect(rootOnly.clauses).toEqual([]);
    expect(paid(compiled(rootOnly), "test-operator")).toBe("10000");
    const modified = diamond();
    modified.contributions.find((entry) => entry.ref === "B")!.dependsOn[0]!.derivative = "modify";
    const result = resolved(modified);
    expect(result.modifies).toEqual(["D"]);
    expect(paid(compiled(result), "maker-D")).toBe("900");
  });

  it("is deterministic under input array order and does not mutate the input", () => {
    const input = diamond();
    const before = structuredClone(input);
    const expected = resolved(input);
    expect(input).toEqual(before);
    input.contributions.reverse().forEach((entry) => entry.dependsOn.reverse());
    input.licenses.reverse().forEach((entry) => entry.requires.payments.reverse());
    expect(resolved(input)).toEqual(expected);
  });
});

describe("contribution rights refusals", () => {
  it("refuses a missing registry license, a missing pinned version, and a wrong subject", () => {
    const missing = diamond();
    missing.licenses = missing.licenses.filter((entry) => entry.subject !== "D");
    refused(missing, "CONTRIBUTION_RIGHTS_UNKNOWN");
    const version = diamond();
    version.licenses.find((entry) => entry.subject === "D")!.version = 2;
    refused(version, "CONTRIBUTION_RIGHTS_UNKNOWN");
    const subject = diamond();
    subject.licenses.find((entry) => entry.subject === "D")!.subject = "different-subject";
    refused(subject, "CONTRIBUTION_RIGHTS_UNKNOWN");
  });

  it("refuses a reached ref missing from the contribution list and a missing root", () => {
    const input = diamond();
    input.contributions = input.contributions.filter((entry) => entry.ref !== "D");
    refused(input, "CONTRIBUTION_RIGHTS_UNKNOWN");
    refused({ ...diamond(), root: "unknown-root" }, "CONTRIBUTION_RIGHTS_UNKNOWN");
  });

  it("refuses a dependency cycle and a self-edge", () => {
    const cycle = diamond();
    cycle.contributions.find((entry) => entry.ref === "D")!.dependsOn.push(edge("B", "back-to-B"));
    refused(cycle, "CONTRIBUTION_CYCLE");
    const self = diamond();
    self.contributions.find((entry) => entry.ref === "A")!.dependsOn.push(edge("A", "self"));
    refused(self, "CONTRIBUTION_CYCLE");
  });

  it("accepts depth sixteen and refuses a seventeenth contribution on a path", () => {
    const chain = (length: number): ContributionRightsInput => {
      const refs = Array.from({ length }, (_, i) => `node-${i}`);
      return {
        root: refs[0]!,
        contributions: refs.map((ref, i) => ({ ref, license: pin(ref), dependsOn: i + 1 === refs.length ? [] : [edge(refs[i + 1]!, `call-${i}`)] })),
        licenses: refs.map((ref) => license(ref)),
      };
    };
    expect(resolved(chain(16)).components).toHaveLength(16);
    refused(chain(17), "CONTRIBUTION_TOO_DEEP");
  });

  it("checks a shared node's deep path even after reaching it directly", () => {
    const shared = (middleNodes: number): ContributionRightsInput => {
      const refs = Array.from({ length: middleNodes }, (_, i) => `node-${i}`);
      return {
        root: "A",
        contributions: [
          { ref: "A", license: pin("A"), dependsOn: [edge("D", "direct-D"), edge(refs[0]!, "start-chain")] },
          ...refs.map((ref, i) => ({ ref, license: pin(ref), dependsOn: [edge(refs[i + 1] ?? "D", `call-${i}`)] })),
          { ref: "D", license: pin("D"), dependsOn: [] },
        ],
        licenses: [license("A"), ...refs.map((ref) => license(ref)), license("D", [setup()])],
      };
    };
    expect(resolved(shared(14)).components.find((entry) => entry.ref === "D")!.uses).toBe("2");
    refused(shared(15), "CONTRIBUTION_TOO_DEEP");
  });

  it.each(["compose", "modify"] as const)("refuses %s when the dependency license does not grant it", (derivative) => {
    const input = diamond();
    input.contributions.find((entry) => entry.ref === "B")!.dependsOn[0]!.derivative = derivative;
    input.licenses.find((entry) => entry.subject === "D")!.grants[derivative] = false;
    const refusals = refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    expect(refusals).toEqual(expect.arrayContaining([expect.objectContaining({
      code: "CONTRIBUTION_LICENSE_INCOMPATIBLE",
      path: ["B", "D", expect.any(String)],
    })]));
  });

  it("refuses modifying a share-alike dependency under a permissive parent", () => {
    const input = diamond();
    input.contributions.find((entry) => entry.ref === "B")!.dependsOn[0]!.derivative = "modify";
    input.licenses.find((entry) => entry.subject === "B")!.class = "permissive";
    const dependency = input.licenses.find((entry) => entry.subject === "D")!;
    dependency.class = "share-alike";
    dependency.shareAlikeTag = "test-share-alike";
    const refusals = refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    expect(refusals).toEqual(expect.arrayContaining([expect.objectContaining({ path: ["B", "D", expect.any(String)] })]));
  });

  it("accepts matching parent share-alike tags and refuses mismatched tags", () => {
    const input = diamond();
    input.contributions.find((entry) => entry.ref === "B")!.dependsOn[0]!.derivative = "modify";
    for (const ref of ["B", "D"]) {
      const entry = input.licenses.find((item) => item.subject === ref)!;
      entry.class = "share-alike";
      entry.shareAlikeTag = "test-share-alike";
    }
    expect(resolved(input).modifies).toEqual(["D"]);
    input.licenses.find((entry) => entry.subject === "B")!.shareAlikeTag = "another-tag";
    refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
  });

  it("refuses conflicting edge pins for a contribution", () => {
    const input = diamond();
    input.licenses.push({ ...structuredClone(input.licenses.find((entry) => entry.subject === "D")!), version: 2 });
    input.contributions.find((entry) => entry.ref === "C")!.dependsOn[0]!.license.version = 2;
    refused(input, "CONTRIBUTION_LICENSE_CONFLICT");
    const anotherLicense = diamond();
    const alternate = { ...structuredClone(anotherLicense.licenses.find((entry) => entry.subject === "D")!), licenseId: "alternate-D" };
    anotherLicense.licenses.push(alternate);
    anotherLicense.contributions.find((entry) => entry.ref === "C")!.dependsOn[0]!.license = { licenseId: alternate.licenseId, version: 1 };
    refused(anotherLicense, "CONTRIBUTION_LICENSE_CONFLICT");
  });

  it("refuses duplicate contribution refs and duplicate registry keys", () => {
    const duplicateRef = diamond();
    duplicateRef.contributions.push(structuredClone(duplicateRef.contributions[0]!));
    refused(duplicateRef);
    const duplicateKey = diamond();
    duplicateKey.licenses.push(structuredClone(duplicateKey.licenses[0]!));
    refused(duplicateKey);
  });

  it("refuses distinct requirements whose valid generated clause ids collide", () => {
    const input = diamond();
    const wrapper = input.licenses.find((entry) => entry.subject === "B")!;
    wrapper.licenseId = "a";
    wrapper.requires.payments = [{ ...setup("50"), requirementId: "b@1/c" }];
    const dependency = input.licenses.find((entry) => entry.subject === "D")!;
    dependency.licenseId = "a@1/b";
    dependency.requires.payments = [{ ...setup(), requirementId: "c" }];
    for (const contribution of input.contributions) {
      if (contribution.ref === "B") contribution.license.licenseId = wrapper.licenseId;
      if (contribution.ref === "D") contribution.license.licenseId = dependency.licenseId;
      for (const dependencyEdge of contribution.dependsOn) {
        if (dependencyEdge.ref === "B") dependencyEdge.license.licenseId = wrapper.licenseId;
        if (dependencyEdge.ref === "D") dependencyEdge.license.licenseId = dependency.licenseId;
      }
    }
    refused(input, "CONTRIBUTION_INPUT_INVALID");
  });

  it("refuses schedule requirements that need information outside this resolver", () => {
    const input = diamond();
    input.licenses.find((entry) => entry.subject === "D")!.requires.payments[1]!.rule = {
      kind: "percent_by_schedule",
      scheduleHash: `0x${"1".repeat(64)}`,
      of: "net",
      min: null,
      max: null,
    };
    refused(input, "CONTRIBUTION_REQUIREMENT_UNSUPPORTED");
  });

  it("refuses generated clause and split ids that exceed the economics Id grammar", () => {
    const input = diamond();
    const dependency = input.licenses.find((entry) => entry.subject === "D")!;
    dependency.requires.payments[0]!.requirementId = "x".repeat(128);
    refused(input, "CONTRIBUTION_ID_TOO_LONG");
    const splitInput = diamond();
    const setupPayment = splitInput.licenses.find((entry) => entry.subject === "D")!.requires.payments[0]!;
    setupPayment.requirementId = "x".repeat(112);
    setupPayment.payee = { distribution: [{ party: "test-author", weight: 1, role: null, subject: null }] };
    refused(splitInput, "CONTRIBUTION_ID_TOO_LONG");
  });

  it("refuses invalid input without throwing, including unknown keys and invalid invocations", () => {
    const emptyInvocations = diamond();
    emptyInvocations.contributions[0]!.dependsOn[0]!.invocations = [];
    const duplicateInvocations = diamond();
    duplicateInvocations.contributions[0]!.dependsOn[0]!.invocations = ["same", "same"];
    const nestedUnknown = diamond();
    Object.assign(nestedUnknown.contributions[0]!.dependsOn[0]!, { unknown: true });
    for (const input of [null, 5, "not an object", [], { ...diamond(), unknown: true }, emptyInvocations, duplicateInvocations, nestedUnknown]) {
      expect(() => resolveContributionRights(input)).not.toThrow();
      refused(input);
    }
  });

  it("refuses accessors without evaluating them", () => {
    let reads = 0;
    const input = diamond();
    Object.defineProperty(input, "root", { enumerable: true, get: () => { reads++; return "A"; } });
    expect(() => resolveContributionRights(input)).not.toThrow();
    refused(input);
    expect(reads).toBe(0);
  });
});
