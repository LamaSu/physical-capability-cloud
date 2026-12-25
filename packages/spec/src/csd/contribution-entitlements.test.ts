import { describe, expect, it, vi } from "vitest";
import type { License, PaymentRequirement } from "../economics/index.js";
import {
  deriveContributionEntitlements,
  type ContributionEntitlement,
} from "./contribution-entitlements.js";
import * as contributionRights from "./contribution-rights.js";
import type {
  ContributionRightsInput,
  ContributionRightsRefusal,
} from "./contribution-rights.js";

type Edge = ContributionRightsInput["contributions"][number]["dependsOn"][number];

function license(ref: string): License {
  return {
    licenseId: `license-${ref}`,
    version: 1,
    label: `License for ${ref}`,
    licensor: `author-${ref}`,
    subject: ref,
    class: "open",
    shareAlikeTag: null,
    grants: {
      commercialUse: true,
      compose: true,
      resell: true,
      modify: true,
      fieldsOfUse: ["*"],
      regions: ["*"],
    },
    requires: { attribution: false, payments: [] },
    validFrom: null,
    validUntil: null,
    authority: "self-asserted",
  };
}

function graph(refs = ["A"]): ContributionRightsInput {
  return {
    root: refs[0]!,
    contributions: refs.map((ref) => ({
      ref,
      license: { licenseId: `license-${ref}`, version: 1 },
      dependsOn: [],
    })),
    licenses: refs.map(license),
  };
}

function addEdge(
  input: ContributionRightsInput,
  from: string,
  ref: string,
  invocations = [`ev-${from}-${ref}`],
  derivative: Edge["derivative"] = "compose",
): Edge {
  const edge: Edge = {
    ref,
    license: { licenseId: `license-${ref}`, version: 1 },
    derivative,
    invocations,
  };
  input.contributions.find((contribution) => contribution.ref === from)!.dependsOn.push(edge);
  return edge;
}

function payment(
  requirementId: string,
  per: PaymentRequirement["per"],
  role: PaymentRequirement["role"] = "model-author",
): PaymentRequirement {
  return {
    requirementId,
    role,
    per,
    payee: { licensor: true },
    rule: { kind: "fixed", amount: "9007199254740993" },
  };
}

function setPayments(input: ContributionRightsInput, ref: string, payments: PaymentRequirement[]) {
  input.licenses.find((entry) => entry.subject === ref)!.requires.payments = payments;
}

function diamond(sharedEvidence = false): ContributionRightsInput {
  const input = graph(["A", "B", "C", "D"]);
  addEdge(input, "A", "B");
  addEdge(input, "A", "C");
  addEdge(input, "B", "D", ["ev-1"]);
  addEdge(input, "C", "D", [sharedEvidence ? "ev-1" : "ev-2"]);
  setPayments(input, "D", [payment("setup", "agreement"), payment("per-run", "using-unit")]);
  return input;
}

function entitlement(
  ref: string,
  requirementId: string,
  trigger: ContributionEntitlement["trigger"],
  via: string[],
  role: ContributionEntitlement["role"] = "model-author",
): ContributionEntitlement {
  return {
    ref,
    licenseId: `license-${ref}`,
    version: 1,
    requirementId,
    role,
    payee: { party: `author-${ref}` },
    trigger,
    via,
  };
}

function derived(input: unknown): ContributionEntitlement[] {
  const result = deriveContributionEntitlements(input);
  if (!result.ok) throw new Error(JSON.stringify(result.refusals));
  return result.entitlements;
}

const agreement = { per: "agreement" } as const;
const using = (invocation: string) => ({ per: "using-unit", invocation } as const);

describe("deriveContributionEntitlements", () => {
  it("derives only declared D payments in a diamond, once per clause and evidenced trigger", () => {
    expect(derived(diamond())).toEqual([
      entitlement("D", "per-run", using("ev-1"), ["B"]),
      entitlement("D", "per-run", using("ev-2"), ["C"]),
      entitlement("D", "setup", agreement, ["B", "C"]),
    ]);
  });

  it("deduplicates a shared using-unit invocation across incoming edges", () => {
    expect(derived(diamond(true))).toEqual([
      entitlement("D", "per-run", using("ev-1"), ["B", "C"]),
      entitlement("D", "setup", agreement, ["B", "C"]),
    ]);
  });

  it("keeps two agreement requirements to the same licensor as separate entitlements", () => {
    const input = diamond();
    setPayments(input, "D", [payment("setup-z", "agreement"), payment("setup-a", "agreement")]);
    expect(derived(input)).toEqual([
      entitlement("D", "setup-a", agreement, ["B", "C"]),
      entitlement("D", "setup-z", agreement, ["B", "C"]),
    ]);
  });

  it("derives B's own using-unit payments and excludes root payments", () => {
    const input = diamond();
    input.contributions.find(({ ref }) => ref === "A")!.dependsOn[0]!.invocations = ["ev-b-2", "ev-b-1"];
    setPayments(input, "B", [payment("b-run", "using-unit", "protocol-author")]);
    setPayments(input, "A", [payment("root-setup", "agreement"), payment("root-run", "using-unit")]);
    expect(derived(input)).toEqual([
      entitlement("B", "b-run", using("ev-b-1"), ["A"], "protocol-author"),
      entitlement("B", "b-run", using("ev-b-2"), ["A"], "protocol-author"),
      entitlement("D", "per-run", using("ev-1"), ["B"]),
      entitlement("D", "per-run", using("ev-2"), ["C"]),
      entitlement("D", "setup", agreement, ["B", "C"]),
    ]);
  });

  it("copies a declared distribution in order without mutating the input", () => {
    const input = diamond();
    const distribution = [
      { party: "z-author", weight: 3, role: "model-author" as const, subject: "z-model" },
      { party: "a-author", weight: 1, role: "dataset-contributor" as const, subject: "a-data" },
      { party: "other-author", weight: 2, role: null, subject: null },
    ];
    setPayments(input, "D", [{ ...payment("setup", "agreement"), payee: { distribution } }]);
    const before = JSON.stringify(input);
    const result = derived(input);
    expect(result).toEqual([
      { ...entitlement("D", "setup", agreement, ["B", "C"]), payee: { distribution } },
    ]);
    expect(JSON.stringify(input)).toBe(before);
    expect(result[0]!.payee).not.toBe(input.licenses.find(({ subject }) => subject === "D")!.requires.payments[0]!.payee);
  });

  it.each([
    ["an unlisted dependency", "CONTRIBUTION_RIGHTS_UNKNOWN", () => {
      const input = graph();
      addEdge(input, "A", "unlisted");
      return input;
    }],
    ["a B to C to B cycle", "CONTRIBUTION_CYCLE", () => {
      const input = graph(["A", "B", "C"]);
      addEdge(input, "A", "B");
      addEdge(input, "B", "C");
      addEdge(input, "C", "B");
      return input;
    }],
    ["a license that does not grant compose", "CONTRIBUTION_LICENSE_INCOMPATIBLE", () => {
      const input = diamond();
      input.licenses.find(({ subject }) => subject === "D")!.grants.compose = false;
      return input;
    }],
  ] as const)("passes through refusal for %s without entitlements", (_name, code, makeInput) => {
    const input = makeInput();
    const result = deriveContributionEntitlements(input);
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("entitlements");
    if (result.ok) throw new Error("Expected a refusal");
    expect(result.refusals.map((refusal) => refusal.code)).toContain(code);
    expect(result).toEqual(contributionRights.resolveContributionRights(input));
  });

  it("returns the same sorted result when contributions, edges, invocations and payment declarations are reversed", () => {
    const input = diamond();
    input.contributions.find(({ ref }) => ref === "B")!.dependsOn[0]!.invocations = ["ev-z", "ev-a"];
    setPayments(input, "B", [payment("z-run", "using-unit"), payment("a-setup", "agreement")]);
    const expected = derived(input);
    expect(expected.map(({ ref, requirementId, trigger }) => [
      ref, requirementId, trigger.per === "using-unit" ? trigger.invocation : "agreement",
    ])).toEqual([
      ["B", "a-setup", "agreement"],
      ["B", "z-run", "ev-A-B"],
      ["D", "per-run", "ev-2"],
      ["D", "per-run", "ev-a"],
      ["D", "per-run", "ev-z"],
      ["D", "setup", "agreement"],
    ]);
    input.contributions.reverse();
    input.licenses.reverse();
    for (const contribution of input.contributions) {
      contribution.dependsOn.reverse();
      for (const edge of contribution.dependsOn) edge.invocations.reverse();
    }
    for (const entry of input.licenses) entry.requires.payments.reverse();
    expect(derived(input)).toEqual(expected);
  });

  it("deduplicates a parent ref repeated on multiple incoming edges", () => {
    const input = diamond(true);
    addEdge(input, "B", "D", ["ev-2", "ev-1"], "modify");
    expect(derived(input)).toEqual([
      entitlement("D", "per-run", using("ev-1"), ["B", "C"]),
      entitlement("D", "per-run", using("ev-2"), ["B"]),
      entitlement("D", "setup", agreement, ["B", "C"]),
    ]);
  });

  it("considers only reached non-root contributions even when the root sorts last", () => {
    const input = graph(["Z-root", "A-child", "unreachable"]);
    addEdge(input, "Z-root", "A-child");
    for (const entry of input.licenses) entry.requires.payments = [payment("setup", "agreement")];
    expect(derived(input)).toEqual([
      entitlement("A-child", "setup", agreement, ["Z-root"]),
    ]);
  });

  it("calls the rights resolver once and returns its refusal object unchanged", () => {
    const refusal: { ok: false; refusals: ContributionRightsRefusal[] } = {
      ok: false,
      refusals: [{ code: "CONTRIBUTION_RIGHTS_UNKNOWN", message: "missing rights", path: ["root"] }],
    };
    const resolve = vi.spyOn(contributionRights, "resolveContributionRights").mockReturnValue(refusal);
    const input = { root: "unknown" };
    try {
      expect(deriveContributionEntitlements(input)).toBe(refusal);
      expect(resolve).toHaveBeenCalledOnce();
      expect(resolve).toHaveBeenCalledWith(input);
      expect(refusal).not.toHaveProperty("entitlements");
    } finally {
      resolve.mockRestore();
    }
  });
});
