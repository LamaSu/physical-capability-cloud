import { describe, expect, it } from "vitest";
import {
  acceptedDealPreimage,
  compileAcceptedPlan,
  type AcceptedPlanInput,
  type AcceptedPlanNode,
  type CompiledAcceptedPlan,
  type NetSplitter,
  type ProgramGate,
} from "./accepted-plan-compiler.js";
import { readSealedAcceptedDeal } from "./sealed-deal-read.js";

const ADDR = (b: string) => `0x${b.repeat(20)}` as `0x${string}`;
const DIG = (b: string) => `0x${b.repeat(32)}`;
const USDC = 1_000_000n;
const PROGRAM_T2 = DIG("d2");
const DOC = "e62809887a42910a8af353d240984a2c971d5bc5567f9e0b046b5c14557dd8f3";

const gate: ProgramGate = ({ tierKey, committedProgramHash }) =>
  ["tier1", "tier2", "tier3"].includes(tierKey)
    && [PROGRAM_T2, DIG("d3")].includes(committedProgramHash?.toLowerCase() ?? "")
    ? { ok: true }
    : { ok: false, code: "program-hash-mismatch" };

// Copied from sealed-deal-read.test.ts; do not import another test suite.
function node(partial: Partial<AcceptedPlanNode> & { nodeId: string }): AcceptedPlanNode {
  return {
    capabilityId: `cap-${partial.nodeId}`,
    capabilityType: "document-printing",
    csd: "document-print-and-mail",
    tierKey: "tier0",
    operator: ADDR("AA"),
    payoutAddress: ADDR("A1"),
    grossBaseUnits: 10n * USDC,
    matchedCapabilityDigest: DIG("0C"),
    committedProgramHash: null,
    evidenceRequirements: [{ requirementId: "r", evidenceTypeId: "receipt.kernel_signed", tier: 0 }],
    ...partial,
  };
}

function goldenPlan(over: { print?: Partial<AcceptedPlanNode>; mail?: Partial<AcceptedPlanNode> } = {}): AcceptedPlanInput {
  return {
    planId: "plan.resv-1",
    requestId: "req-42",
    payer: ADDR("11"),
    currency: "USDC",
    feeBps: 235,
    feeRecipient: ADDR("fe"),
    reclaimAt: 1_900_604_800n,
    nodes: [
      node({
        nodeId: "print",
        tierKey: "tier2",
        committedProgramHash: PROGRAM_T2.toUpperCase().replace("0X", "0x"),
        grossBaseUnits: 6_500_000n,
        evidenceRequirements: [{ requirementId: "print.kernel-log", evidenceTypeId: "execution_completed", tier: 2 }],
        inputs: { documentHash: DOC, pages: 2, copies: 1, duplex: false, notes: null },
        constraints: { deadline: "2026-09-30T00:00:00.000Z", maxRetries: 2 },
        ...over.print,
      }),
      node({
        nodeId: "mail",
        capabilityType: "mail.drop",
        csd: "courier-route",
        operator: ADDR("bb"),
        payoutAddress: ADDR("b1"),
        grossBaseUnits: 3_250_000n,
        matchedCapabilityDigest: DIG("0d"),
        evidenceRequirements: [{ requirementId: "drop.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
        inputs: { recipient: { name: "Clerk of Court", city: "Zürich — 東京 ✓", lines: ["60 Centre St"] } },
        ...over.mail,
      }),
    ],
    edges: [{ from: "print", to: "mail" }],
    reservation: { reservationId: "resv-1", requestId: "req-42", currency: "USDC", maxAmountBaseUnits: 20n * USDC },
  };
}

function agreementPlan(): AcceptedPlanInput {
  const plan = goldenPlan();
  for (const node of plan.nodes) node.quoteBaseUnits = node.grossBaseUnits - 1000n;
  return plan;
}

type AgreementSplit = Extract<ReturnType<NetSplitter>, { ok: true }>;
type AgreementOverrides = Partial<Pick<AgreementSplit, "agreementHash" | "economicTermsHash" | "rightsTermsHash">> & {
  units?: (units: AgreementSplit["units"]) => AgreementSplit["units"];
};

function agreement(over: AgreementOverrides = {}): NetSplitter {
  return (units) => {
    const splitUnits: AgreementSplit["units"] = units.map((u) => ({
      unitRef: u.nodeId,
      gross: u.g.toString(),
      fee: u.f.toString(),
      net: u.n.toString(),
      payouts: [
        { recipient: u.payoutAddress, amount: (u.n - 1n).toString() },
        { recipient: ADDR("c7"), amount: "1" },
      ],
    }));
    return {
      ok: true,
      agreementHash: over.agreementHash ?? DIG("a7"),
      economicTermsHash: over.economicTermsHash ?? DIG("e7"),
      rightsTermsHash: over.rightsTermsHash ?? DIG("f7"),
      units: over.units ? over.units(splitUnits) : splitUnits,
    };
  };
}

function compiled(plan: AcceptedPlanInput, caseName: string, splitNet: NetSplitter | undefined): CompiledAcceptedPlan {
  const result = compileAcceptedPlan(plan, { assertProgramForTier: gate, splitNet });
  expect(result, caseName).toMatchObject({ ok: true });
  if (!result.ok) throw new Error(`${caseName}: ${JSON.stringify(result.violations)}`);
  return result.plan;
}

type AgreementCase = { caseName: string; splitNet: NetSplitter | undefined; plan?: () => AcceptedPlanInput };

const materialCases: AgreementCase[] = [
  { caseName: "agreementHash", splitNet: agreement({ agreementHash: DIG("a8") }) },
  { caseName: "economicTermsHash", splitNet: agreement({ economicTermsHash: DIG("e8") }) },
  { caseName: "rightsTermsHash", splitNet: agreement({ rightsTermsHash: DIG("f8") }) },
  {
    caseName: "print royalty recipient",
    splitNet: agreement({
      units: (units) => units.map((u) => u.unitRef === "print"
        ? { ...u, payouts: [u.payouts[0], { ...u.payouts[1], recipient: ADDR("c8") }] }
        : u),
    }),
  },
  {
    caseName: "print legs move one base unit",
    splitNet: agreement({
      units: (units) => units.map((u) => u.unitRef === "print"
        ? { ...u, payouts: [
          { ...u.payouts[0], amount: (BigInt(u.net) - 2n).toString() },
          { ...u.payouts[1], amount: "2" },
        ] }
        : u),
    }),
  },
  {
    caseName: "print royalty leg removed",
    splitNet: agreement({
      units: (units) => units.map((u) => u.unitRef === "print"
        ? { ...u, payouts: [{ ...u.payouts[0], amount: u.net }] }
        : u),
    }),
  },
  {
    caseName: "mail royalty recipient",
    splitNet: agreement({
      units: (units) => units.map((u) => u.unitRef === "mail"
        ? { ...u, payouts: [u.payouts[0], { ...u.payouts[1], recipient: ADDR("c8") }] }
        : u),
    }),
  },
  { caseName: "agreement split removed", splitNet: undefined, plan: goldenPlan },
];

const controls: Array<{ caseName: string; splitNet: NetSplitter }> = [
  {
    caseName: "agreementHash upper-case hex",
    splitNet: agreement({ agreementHash: DIG("a7").toUpperCase().replace("0X", "0x") }),
  },
  {
    caseName: "rightsTermsHash upper-case hex",
    splitNet: agreement({ rightsTermsHash: DIG("f7").toUpperCase().replace("0X", "0x") }),
  },
  { caseName: "splitter units reversed", splitNet: agreement({ units: (units) => [...units].reverse() }) },
];

describe("accepted-deal agreement terms", () => {
  it("reads the baseline v2 deal with its agreement and terms hashes", () => {
    const caseName = "agreement baseline";
    const { acceptedDealDigest: digest, ...rest } = compiled(agreementPlan(), caseName, agreement());
    for (const job of rest.jobs) {
      for (const unit of job.units) expect(unit.payouts, caseName).toHaveLength(2);
    }
    const result = readSealedAcceptedDeal(acceptedDealPreimage(rest), digest);
    expect(result.ok, caseName).toBe(true);
    if (!result.ok) return;
    expect(result.domain, caseName).toBe("PCC:accepted-deal:v2");
    expect(result.deal.agreementHash, caseName).toBe(DIG("a7"));
    expect(result.deal.economicTermsHash, caseName).toBe(DIG("e7"));
    expect(result.deal.rightsTermsHash, caseName).toBe(DIG("f7"));
  });

  it("covers at least 8 unique named material changes", () => {
    const caseName = "agreement material case table";
    expect(materialCases.length, caseName).toBeGreaterThanOrEqual(8);
    expect(new Set(materialCases.map((entry) => entry.caseName)).size, caseName).toBe(materialCases.length);
  });

  it.each(materialCases)("refuses the stale approval after changing $caseName", ({ caseName, splitNet, plan }) => {
    const baselineDigest = compiled(agreementPlan(), caseName, agreement()).acceptedDealDigest;
    const { acceptedDealDigest: newDigest, ...rest } = compiled(plan ? plan() : agreementPlan(), caseName, splitNet);
    const newPreimage = acceptedDealPreimage(rest);
    expect(newDigest, caseName).not.toBe(baselineDigest);
    expect(readSealedAcceptedDeal(newPreimage, baselineDigest), caseName)
      .toEqual({ ok: false, reason: "digest-mismatch" });
    expect(readSealedAcceptedDeal(newPreimage, newDigest).ok, caseName).toBe(true);
  });

  it.each(controls)("preserves the approval for $caseName", ({ caseName, splitNet }) => {
    const baselineDigest = compiled(agreementPlan(), caseName, agreement()).acceptedDealDigest;
    const { acceptedDealDigest: digest, ...rest } = compiled(agreementPlan(), caseName, splitNet);
    expect(digest, caseName).toBe(baselineDigest);
    expect(readSealedAcceptedDeal(acceptedDealPreimage(rest), baselineDigest).ok, caseName).toBe(true);
  });

  it("refuses a non-digest rightsTermsHash as malformed terms", () => {
    expect(compileAcceptedPlan(agreementPlan(), {
      assertProgramForTier: gate,
      splitNet: agreement({ rightsTermsHash: "0x12" }),
    })).toEqual({
      ok: false,
      violations: [{ code: "economics-malformed", detail: "terms-hash" }],
    });
  });
});
