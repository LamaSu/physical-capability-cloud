import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  acceptedDealPreimage,
  compileAcceptedPlan,
  type AcceptedPlanInput,
  type AcceptedPlanNode,
  type CompiledAcceptedPlan,
  type ProgramGate,
} from "./accepted-plan-compiler.js";
import type { PlanJsonObject } from "./plan-json.js";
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

function compiled(plan: AcceptedPlanInput, caseName: string): CompiledAcceptedPlan {
  const result = compileAcceptedPlan(plan, { assertProgramForTier: gate });
  expect(result, caseName).toMatchObject({ ok: true });
  if (!result.ok) throw new Error(`${caseName}: ${JSON.stringify(result.violations)}`);
  return result.plan;
}

function addPrintRequirement(plan: AcceptedPlanInput): void {
  plan.nodes[0].evidenceRequirements.push({
    requirementId: "print.verified",
    evidenceTypeId: "execution_verified",
    tier: 2,
  });
}

function planWithTwoPrintRequirements(): AcceptedPlanInput {
  const plan = goldenPlan();
  addPrintRequirement(plan);
  return plan;
}

function planWithIndependentEdge(): AcceptedPlanInput {
  const plan = goldenPlan();
  plan.nodes.push(
    node({ nodeId: "pack", operator: ADDR("cc"), payoutAddress: ADDR("c1"), grossBaseUnits: USDC }),
    node({ nodeId: "store", operator: ADDR("dd"), payoutAddress: ADDR("d1"), grossBaseUnits: USDC }),
  );
  plan.edges.push({ from: "pack", to: "store" });
  return plan;
}

type PlanChange = { caseName: string; change: (plan: AcceptedPlanInput) => void };

const materialCases: PlanChange[] = [
  { caseName: "plan.planId", change: (p) => { p.planId = "plan.resv-2"; } },
  { caseName: "plan.payer", change: (p) => { p.payer = ADDR("12"); } },
  { caseName: "plan.feeBps", change: (p) => { p.feeBps = 236; } },
  { caseName: "plan.feeRecipient", change: (p) => { p.feeRecipient = ADDR("fd"); } },
  { caseName: "plan.reclaimAt", change: (p) => { p.reclaimAt += 1n; } },
  { caseName: "plan.reservation.reservationId", change: (p) => { p.reservation.reservationId = "resv-2"; } },
  {
    caseName: "plan.requestId (and reservation.requestId)",
    change: (p) => { p.requestId = "req-43"; p.reservation.requestId = "req-43"; },
  },
  { caseName: "plan.edges (dependency removed)", change: (p) => { p.edges = []; } },
  { caseName: "print.operator", change: (p) => { p.nodes[0].operator = ADDR("ab"); } },
  { caseName: "print.payoutAddress", change: (p) => { p.nodes[0].payoutAddress = ADDR("a2"); } },
  { caseName: "print.grossBaseUnits", change: (p) => { p.nodes[0].grossBaseUnits += 1n; } },
  { caseName: "print.matchedCapabilityDigest", change: (p) => { p.nodes[0].matchedCapabilityDigest = DIG("0e"); } },
  { caseName: "print.capabilityId", change: (p) => { p.nodes[0].capabilityId = "cap-print-2"; } },
  { caseName: "print.committedProgramHash", change: (p) => { p.nodes[0].committedProgramHash = DIG("d3"); } },
  { caseName: "print.tierKey", change: (p) => { p.nodes[0].tierKey = "tier3"; } },
  {
    caseName: "print.evidenceRequirements[0].evidenceTypeId",
    change: (p) => { p.nodes[0].evidenceRequirements[0].evidenceTypeId = "execution_verified"; },
  },
  {
    caseName: "print.evidenceRequirements[0].tier",
    change: (p) => { p.nodes[0].evidenceRequirements[0].tier = 1; },
  },
  {
    caseName: "print.evidenceRequirements[0].requirementId",
    change: (p) => { p.nodes[0].evidenceRequirements[0].requirementId = "print.kernel-log-2"; },
  },
  { caseName: "print.evidenceRequirements (second requirement)", change: addPrintRequirement },
  { caseName: "mail.capabilityType", change: (p) => { p.nodes[1].capabilityType = "mail.drop2"; } },
  { caseName: "mail.csd", change: (p) => { p.nodes[1].csd = "courier-route-2"; } },
  {
    caseName: "mail.inputs.recipient.lines",
    change: (p) => {
      const inputs = p.nodes[1].inputs!;
      p.nodes[1].inputs = { ...inputs, recipient: { ...inputs.recipient as PlanJsonObject, lines: ["61 Centre St"] } };
    },
  },
  { caseName: "mail.constraints", change: (p) => { p.nodes[1].constraints = { maxRetries: 1 }; } },
  {
    caseName: "print.inputs.pages",
    change: (p) => { p.nodes[0].inputs = { ...p.nodes[0].inputs, pages: 3 }; },
  },
];

const controls: Array<PlanChange & { baseline: () => AcceptedPlanInput }> = [
  { caseName: "nodes reversed", baseline: goldenPlan, change: (p) => { p.nodes.reverse(); } },
  {
    caseName: "edges reversed (two independent pairs)",
    baseline: planWithIndependentEdge,
    change: (p) => { p.edges.reverse(); },
  },
  {
    caseName: "print.evidenceRequirements reversed (two requirements)",
    baseline: planWithTwoPrintRequirements,
    change: (p) => { p.nodes[0].evidenceRequirements.reverse(); },
  },
  { caseName: "mail.operator upper-case hex", baseline: goldenPlan, change: (p) => { p.nodes[1].operator = ADDR("BB"); } },
  { caseName: "mail.payoutAddress upper-case hex", baseline: goldenPlan, change: (p) => { p.nodes[1].payoutAddress = ADDR("B1"); } },
];

const vectors = JSON.parse(readFileSync(
  fileURLToPath(new URL("./execution-contract.vectors.json", import.meta.url)),
  "utf8",
)) as { expected: { acceptedDealDigest: string } };

describe("accepted-deal material fields", () => {
  it("anchors the published v2 golden digest and reads its stored deal", () => {
    const caseName = "published v2 golden example";
    const { acceptedDealDigest: digest, ...rest } = compiled(goldenPlan(), caseName);
    expect(digest, caseName).toBe(vectors.expected.acceptedDealDigest);
    const result = readSealedAcceptedDeal(acceptedDealPreimage(rest), digest);
    expect(result.ok, caseName).toBe(true);
    if (!result.ok) return;
    expect(result.domain, caseName).toBe("PCC:accepted-deal:v2");
  });

  it("covers at least 24 named material changes", () => {
    const caseName = "material case table";
    expect(materialCases.length, caseName).toBeGreaterThanOrEqual(24);
    expect(new Set(materialCases.map((entry) => entry.caseName)).size, caseName).toBe(materialCases.length);
  });

  it.each(materialCases)("refuses the stale approval after changing $caseName", ({ caseName, change }) => {
    const goldenDigest = compiled(goldenPlan(), caseName).acceptedDealDigest;
    const plan = goldenPlan();
    change(plan);
    const { acceptedDealDigest: newDigest, ...rest } = compiled(plan, caseName);
    const newPreimage = acceptedDealPreimage(rest);
    expect(newDigest, caseName).not.toBe(goldenDigest);
    expect(readSealedAcceptedDeal(newPreimage, goldenDigest), caseName)
      .toEqual({ ok: false, reason: "digest-mismatch" });
    expect(readSealedAcceptedDeal(newPreimage, newDigest).ok, caseName).toBe(true);
  });

  it.each(controls)("preserves the approval for $caseName", ({ caseName, baseline, change }) => {
    // Approve each augmented fixture before reordering: adding nodes or evidence is material.
    const plan = baseline();
    const { acceptedDealDigest: approvedDigest, ...approvedRest } = compiled(plan, caseName);
    expect(readSealedAcceptedDeal(acceptedDealPreimage(approvedRest), approvedDigest).ok, caseName).toBe(true);
    change(plan);
    const { acceptedDealDigest: digest, ...rest } = compiled(plan, caseName);
    expect(digest, caseName).toBe(approvedDigest);
    expect(readSealedAcceptedDeal(acceptedDealPreimage(rest), approvedDigest).ok, caseName).toBe(true);
  });
});
