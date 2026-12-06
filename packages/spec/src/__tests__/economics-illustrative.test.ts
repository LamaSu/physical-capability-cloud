import { describe, expect, it } from "vitest";
import { z } from "zod";
import { compileEconomics } from "../economics/compile.js";
import { ILLUSTRATIVE_ECONOMICS } from "../economics/illustrative.js";
import { REFUSAL_CODES } from "../economics/refusals.js";
import {
  EconomicAgreementSchema,
  RoleSchema,
  type Clause,
  type EconomicAgreement,
  type Party,
  type PercentRule,
} from "../economics/types.js";

const LABELS = [
  "Buyer", "Operator", "Verifier", "Model author", "Dataset contributor", "Hardware designer",
  "Upstream licensor", "Residual party", "Member A", "Member B", "Member C",
] as const;
const integer = z.string().regex(/^(0|[1-9][0-9]*)$/);
const acceptedSchema = z.object({
  id: z.string(),
  title: z.string(),
  gross: integer,
  parties: z.array(z.object({ id: z.string(), label: z.enum(LABELS), role: RoleSchema.nullable() }).strict()),
  amounts: z.array(z.object({ partyId: z.string(), amount: integer }).strict()),
}).strict();
const refusedSchema = z.object({
  id: z.string(),
  title: z.string(),
  refusal: z.string().refine((code) => Object.hasOwn(REFUSAL_CODES, code)),
}).strict();
const storedSchema = z.array(z.union([acceptedSchema, refusedSchema]));
type StoredCase = (typeof ILLUSTRATIVE_ECONOMICS)[number];

function party(partyId: string, label: (typeof LABELS)[number], addressDigit: string): Party {
  return { partyId, label, kind: "person", payTo: `0x${addressDigit.repeat(40)}` };
}

function clause(clauseId: string, partyId: string, role: Clause["role"], rule: Clause["rule"]): Clause {
  return {
    clauseId, label: clauseId, role, to: { party: partyId }, subject: null,
    appliesTo: { allUnits: true }, underLicense: null, rule,
  };
}

function partsOfGross(parts: number): PercentRule {
  return { kind: "percent", bps: parts, of: "gross", min: null, max: null, rateSource: null };
}

function agreement(
  agreementId: string,
  gross: string,
  parties: Party[],
  clauses: Clause[],
): EconomicAgreement {
  return {
    schema: "pcc.economic-agreement.v1", agreementId, version: 1, supersedes: null, asOf: 0,
    currency: { code: "BU", decimals: 0 }, payer: "buyer", parties,
    units: [{ unitRef: "job", label: "Illustrative job", gross, components: [], measures: [] }],
    splits: [], clauses, licenses: [],
    use: {
      commercial: true, composite: false, resell: false, fieldOfUse: "illustrative", region: "illustrative",
      modifies: [], outbound: { class: "permissive", shareAlikeTag: null },
    },
    fee: { feeBps: 0, feeRecipient: null },
    terms: { acceptBy: null, changePolicy: "new-version-required" },
  };
}

function nested(): EconomicAgreement {
  const result = agreement("nested", "100000000", [
    party("buyer", "Buyer", "b"),
    party("model-author", "Model author", "a"),
    party("dataset-contributor", "Dataset contributor", "d"),
    party("verifier", "Verifier", "e"),
    party("operator", "Operator", "c"),
  ], [
    {
      ...clause("licence-payment", "model-author", "model-author", partsOfGross(300)),
      to: { split: "licence-distribution" }, subject: "model",
      appliesTo: { usingComponent: "model" }, underLicense: { licenseId: "registered-model", version: 1 },
    },
    clause("verification", "verifier", "verifier", { kind: "fixed", amount: "5000000" }),
    clause("operator-residual", "operator", "operator", { kind: "residual" }),
  ]);
  result.units[0]!.components = [{ ref: "model", uses: "1" }];
  result.splits = [{
    splitId: "licence-distribution", label: "Licence distribution",
    members: [
      { to: { party: "model-author" }, weight: 9, role: "model-author", subject: null },
      { to: { party: "dataset-contributor" }, weight: 1, role: "dataset-contributor", subject: null },
    ],
  }];
  result.licenses = [{
    licenseId: "registered-model", version: 1, label: "Registered model licence", licensor: "model-author",
    subject: "model", class: "permissive", shareAlikeTag: null,
    grants: {
      commercialUse: true, compose: true, resell: true, modify: true, fieldsOfUse: ["*"], regions: ["*"],
    },
    requires: {
      attribution: false,
      payments: [{
        requirementId: "model-payment", role: "model-author", per: "using-unit",
        payee: { distribution: [
          { party: "model-author", weight: 9, role: "model-author", subject: null },
          { party: "dataset-contributor", weight: 1, role: "dataset-contributor", subject: null },
        ] },
        rule: partsOfGross(300),
      }],
    },
    validFrom: null, validUntil: null, authority: "registry-anchored",
  }];
  return result;
}

function plainParty(): EconomicAgreement {
  const result = agreement("plain-party", "50000000", [
    party("buyer", "Buyer", "b"), party("operator", "Operator", "c"),
    party("hardware-designer", "Hardware designer", "f"),
  ], [{
    ...clause("operator-payment", "operator", "operator", { kind: "fixed", amount: "50000000" }),
    to: { split: "operator-distribution" },
  }]);
  result.splits = [{
    splitId: "operator-distribution", label: "Operator distribution",
    members: [
      { to: { party: "operator" }, weight: 49, role: "operator", subject: null },
      { to: { party: "hardware-designer" }, weight: 1, role: null, subject: null },
    ],
  }];
  return result;
}

function thirds(): EconomicAgreement {
  const result = agreement("rounding-thirds", "100", [
    party("buyer", "Buyer", "b"), party("member-a", "Member A", "a"),
    party("member-b", "Member B", "c"), party("member-c", "Member C", "d"),
  ], [{
    ...clause("member-payment", "member-a", "operator", { kind: "fixed", amount: "100" }),
    to: { split: "equal-members" },
  }]);
  result.splits = [{
    splitId: "equal-members", label: "Equal members",
    members: ["member-c", "member-b", "member-a"].map((id) => ({
      to: { party: id }, weight: 1, role: null, subject: null,
    })),
  }];
  return result;
}

const droppedPayment = nested();
droppedPayment.agreementId = "refused-licence-payment";
droppedPayment.clauses = droppedPayment.clauses.filter((entry) => entry.clauseId !== "licence-payment");

const agreements: Record<StoredCase["id"], EconomicAgreement> = {
  "two-party": agreement("two-party", "100000000", [
    party("buyer", "Buyer", "b"), party("operator", "Operator", "c"),
  ], [clause("operator-payment", "operator", "operator", { kind: "fixed", amount: "100000000" })]),
  nested: nested(),
  "plain-party": plainParty(),
  "rounding-share": agreement("rounding-share", "10000001", [
    party("buyer", "Buyer", "b"), party("upstream-licensor", "Upstream licensor", "a"),
    party("residual-party", "Residual party", "c"),
  ], [
    clause("upstream-payment", "upstream-licensor", "model-author", partsOfGross(3333)),
    clause("residual", "residual-party", "operator", { kind: "residual" }),
  ]),
  "rounding-tie": agreement("rounding-tie", "10000001", [
    party("buyer", "Buyer", "b"), party("upstream-licensor", "Upstream licensor", "a"),
    party("residual-party", "Residual party", "c"),
  ], [
    clause("upstream-payment", "upstream-licensor", "model-author", partsOfGross(5000)),
    clause("residual", "residual-party", "operator", { kind: "residual" }),
  ]),
  "rounding-thirds": thirds(),
  "refused-licence-payment": droppedPayment,
  "refused-remainder": agreement("refused-remainder", "100000000", [
    party("buyer", "Buyer", "b"), party("operator", "Operator", "c"),
  ], [clause("operator-payment", "operator", "operator", { kind: "fixed", amount: "5000000" })]),
  "refused-over-allocated": agreement("refused-over-allocated", "100000000", [
    party("buyer", "Buyer", "b"), party("operator", "Operator", "c"), party("verifier", "Verifier", "e"),
  ], [
    clause("operator-payment", "operator", "operator", { kind: "fixed", amount: "100000000" }),
    clause("verification", "verifier", "verifier", { kind: "fixed", amount: "5000000" }),
  ]),
};

function recompute(stored: StoredCase) {
  const input = EconomicAgreementSchema.parse(agreements[stored.id]);
  const result = compileEconomics(input, { fee: { feeBps: 0, feeRecipient: null } });
  if (!result.ok) {
    expect(result.refusals.map((entry) => entry.code)).toEqual(["refusal" in stored ? stored.refusal : undefined]);
    return { id: input.agreementId, title: stored.title, refusal: result.refusals[0]!.code };
  }
  const roles = new Map<string, Clause["role"] | null>();
  for (const entry of input.clauses) {
    if ("party" in entry.to) roles.set(entry.to.party, entry.role);
  }
  // Keep declared member roles: a plain party can inherit a role in compiled legs.
  for (const split of input.splits) {
    for (const member of split.members) {
      if ("party" in member.to) roles.set(member.to.party, member.role);
    }
  }
  return {
    id: input.agreementId, title: stored.title, gross: result.totals.gross,
    parties: input.parties.map((entry) => ({
      id: entry.partyId, label: entry.label, role: roles.get(entry.partyId) ?? null,
    })),
    amounts: result.totals.byParty,
  };
}

function accepted(id: StoredCase["id"]) {
  const stored = ILLUSTRATIVE_ECONOMICS.find((entry) => entry.id === id)!;
  const result = recompute(stored);
  if (!("amounts" in result)) throw new Error("Expected an accepted agreement");
  return acceptedSchema.parse(result);
}

describe("illustrative agreements", () => {
  it.each(ILLUSTRATIVE_ECONOMICS)("recomputes $id", (stored) => {
    expect(recompute(stored)).toEqual(stored);
  });

  it("accepts only the stored keys, labels and canonical roles and refusals", () => {
    expect(storedSchema.parse(ILLUSTRATIVE_ECONOMICS)).toEqual(ILLUSTRATIVE_ECONOMICS);
    for (const stored of ILLUSTRATIVE_ECONOMICS) {
      expect(storedSchema.safeParse([{ ...stored, extra: null }]).success).toBe(false);
      if (!("parties" in stored)) continue;
      for (const entry of stored.parties) expect(LABELS).toContain(entry.label);
      expect(acceptedSchema.safeParse({
        ...stored, parties: stored.parties.map((entry) => ({ ...entry, extra: null })),
      }).success).toBe(false);
      expect(acceptedSchema.safeParse({
        ...stored, amounts: stored.amounts.map((entry) => ({ ...entry, extra: null })),
      }).success).toBe(false);
    }
  });

  it("conserves every accepted gross as nonnegative integer amounts", () => {
    for (const stored of ILLUSTRATIVE_ECONOMICS) {
      if (!("amounts" in stored)) continue;
      const result = accepted(stored.id);
      for (const value of [stored, result]) {
        for (const entry of value.amounts) expect(entry.amount).toMatch(/^(0|[1-9][0-9]*)$/);
        expect(value.amounts.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)).toBe(BigInt(value.gross));
      }
    }
  });

  it("distributes the required licence payment before the operator residual", () => {
    const result = accepted("nested");
    expect(result.gross).toBe("100000000");
    expect(result.amounts).toEqual([
      { partyId: "dataset-contributor", amount: "300000" },
      { partyId: "model-author", amount: "2700000" },
      { partyId: "operator", amount: "92000000" },
      { partyId: "verifier", amount: "5000000" },
    ]);
    expect(result.amounts
      .filter((entry) => entry.partyId === "model-author" || entry.partyId === "dataset-contributor")
      .reduce((sum, entry) => sum + BigInt(entry.amount), 0n)).toBe(3_000_000n);
  });

  it("keeps the hardware designer a plain party", () => {
    const result = accepted("plain-party");
    expect(result.gross).toBe("50000000");
    expect(result.amounts).toEqual([
      { partyId: "hardware-designer", amount: "1000000" },
      { partyId: "operator", amount: "49000000" },
    ]);
    expect(result.parties.find((entry) => entry.id === "hardware-designer")!.role).toBeNull();
  });

  it("apportions a share of gross by largest remainder, the unclaimed rest ranked last", () => {
    const result = accepted("rounding-share");
    expect(result.gross).toBe("10000001");
    expect(result.amounts).toEqual([
      { partyId: "residual-party", amount: "6667001" },
      { partyId: "upstream-licensor", amount: "3333000" },
    ]);
  });

  it("gives a tied extra unit to the share, not the unclaimed rest", () => {
    const result = accepted("rounding-tie");
    expect(result.gross).toBe("10000001");
    expect(result.amounts).toEqual([
      { partyId: "residual-party", amount: "5000000" },
      { partyId: "upstream-licensor", amount: "5000001" },
    ]);
  });

  it("floors a fractional addition through the canonical compiler", () => {
    // The stored cases use apportionment. This additional probe reaches the floor primitive.
    const input = EconomicAgreementSchema.parse(agreement("floor-probe", "100", [
      party("buyer", "Buyer", "b"), party("operator", "Operator", "c"),
      party("residual-party", "Residual party", "a"),
    ], [
      clause("operator-payment", "operator", "operator", {
        kind: "pass_through", cost: "33", markupBps: 300, costRef: null,
      }),
      clause("residual", "residual-party", "operator", { kind: "residual" }),
    ]));
    const result = compileEconomics(input, { fee: { feeBps: 0, feeRecipient: null } });
    if (!result.ok) throw new Error("Expected an accepted agreement");
    expect(result.totals.byParty.find((entry) => entry.partyId === "operator")!.amount).toBe("33");
    for (const entry of result.totals.byParty) expect(entry.amount).toMatch(/^(0|[1-9][0-9]*)$/);
    expect(result.totals.byParty.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)).toBe(BigInt(result.totals.gross));
  });

  it("hands out extra units by largest remainder, then the lowest tie rank", () => {
    const input = agreement("remainder-probe", "7", [
      party("buyer", "Buyer", "b"), party("operator", "Operator", "c"),
      party("member-a", "Member A", "a"), party("member-b", "Member B", "d"),
      party("member-c", "Member C", "e"),
    ], [{
      ...clause("operator-payment", "operator", "operator", { kind: "fixed", amount: "7" }),
      to: { split: "weighted-members" },
    }]);
    input.splits = [{
      splitId: "weighted-members", label: "Weighted members",
      members: [
        { to: { party: "operator" }, weight: 2, role: "operator", subject: null },
        { to: { party: "member-c" }, weight: 1, role: null, subject: null },
        { to: { party: "member-b" }, weight: 1, role: null, subject: null },
        { to: { party: "member-a" }, weight: 1, role: null, subject: null },
      ],
    }];
    const result = compileEconomics(EconomicAgreementSchema.parse(input), { fee: { feeBps: 0, feeRecipient: null } });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected an accepted agreement");
    expect(result.totals.byParty).toEqual([
      { partyId: "member-a", amount: "2" },
      { partyId: "member-b", amount: "1" },
      { partyId: "member-c", amount: "1" },
      { partyId: "operator", amount: "3" },
    ]);
  });

  it("gives the extra unit to the lowest member tie rank", () => {
    const result = accepted("rounding-thirds");
    expect(result.gross).toBe("100");
    expect(result.amounts).toEqual([
      { partyId: "member-a", amount: "34" },
      { partyId: "member-b", amount: "33" },
      { partyId: "member-c", amount: "33" },
    ]);
  });
});
