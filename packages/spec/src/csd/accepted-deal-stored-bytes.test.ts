import { sha256 } from "@noble/hashes/sha256";
import { describe, expect, it } from "vitest";
import {
  acceptedDealDigest,
  acceptedDealPreimage,
  compileAcceptedPlan,
  type AcceptedPlanInput,
  type AcceptedPlanNode,
  type CompiledAcceptedPlan,
  type ProgramGate,
} from "./accepted-plan-compiler.js";
import { canonicalize } from "../util/canonical.js";
import { readSealedAcceptedDeal } from "./sealed-deal-read.js";
import stored from "./accepted-deal-v2-stored.vectors.json" with { type: "json" };
import execution from "./execution-contract.vectors.json" with { type: "json" };

// Copied from sealed-deal-read.test.ts; never import another test suite.
const ADDR = (b: string) => `0x${b.repeat(20)}` as `0x${string}`;
const DIG = (b: string) => `0x${b.repeat(32)}`;
const USDC = 1_000_000n;
const PROGRAM_T2 = DIG("d2");
const DOC = "e62809887a42910a8af353d240984a2c971d5bc5567f9e0b046b5c14557dd8f3";

const gate: ProgramGate = ({ csd, tierKey, committedProgramHash }) =>
  csd === "document-print-and-mail" && tierKey === "tier2" && committedProgramHash?.toLowerCase() === PROGRAM_T2
    ? { ok: true }
    : { ok: false, code: "program-hash-mismatch" };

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

function bondedPlan(): Omit<CompiledAcceptedPlan, "acceptedDealDigest"> {
  const result = compileAcceptedPlan(goldenPlan(), { assertProgramForTier: gate });
  if (!result.ok) throw new Error("Golden plan did not compile");
  const { acceptedDealDigest: _sealed, ...rest } = result.plan;
  return structuredClone({
    ...rest,
    bonds: {
      fundingOrder: [rest.jobs[0].jobId],
      entries: [{
        nodeId: "print",
        jobId: rest.jobs[0].jobId,
        operator: rest.jobs[0].operator,
        kind: "lead" as const,
        amountBaseUnits: 1n,
        covered: [],
      }],
    },
  });
}

function digest(text: string): string {
  return `0x${Array.from(sha256(new TextEncoder().encode(text)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const unbonded = stored.deals.find(({ name }) => name === "golden-unbonded")!;
const bonded = stored.deals.find(({ name }) => name === "golden-bonded")!;

describe("stored accepted-deal v2 bytes", () => {
  it("pins exactly two deals with distinct names and digests", () => {
    expect(stored.vector).toBe("pcc.accepted-deal.stored/v2");
    expect(stored.deals).toHaveLength(2);
    expect(new Set(stored.deals.map(({ name }) => name)).size).toBe(2);
    expect(new Set(stored.deals.map(({ digest }) => digest)).size).toBe(2);
    expect(stored.deals.map(({ name }) => name).sort()).toEqual(["golden-bonded", "golden-unbonded"]);
  });

  it.each(stored.deals)("hashes and reads the literal $name bytes", ({ domain, preimage, digest: sealed }) => {
    expect(sealed).toMatch(/^0x[0-9a-f]{64}$/);
    expect(digest(preimage)).toBe(sealed);
    expect(domain).toBe("PCC:accepted-deal:v2");
    const result = readSealedAcceptedDeal(preimage, sealed);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.domain).toBe("PCC:accepted-deal:v2");
    expect(result.deal).toEqual(JSON.parse(preimage));
  });

  it("reads golden-unbonded with the execution-contract digest and original obligations", () => {
    expect(unbonded.digest).toBe(execution.expected.acceptedDealDigest);
    const result = readSealedAcceptedDeal(unbonded.preimage, unbonded.digest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deal.totalObligationBaseUnits).toBe("9750000");
    expect(result.deal).not.toHaveProperty("bonds");
    expect(result.deal.jobs).toHaveLength(2);
  });

  it("reads golden-bonded with its decimal string bond and print-job funding order", () => {
    const result = readSealedAcceptedDeal(bonded.preimage, bonded.digest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bonds = result.deal.bonds as { entries: Array<{ amountBaseUnits: string }>; fundingOrder: string[] };
    const jobs = result.deal.jobs as Array<{ jobId: string }>;
    expect(bonds.entries[0].amountBaseUnits).toBe("1");
    expect(bonds.fundingOrder).toEqual([jobs[0].jobId]);
  });

  it.each(stored.deals)("the compiler still reproduces the stored $name bytes and digest", ({ name, preimage, digest }) => {
    const result = compileAcceptedPlan(goldenPlan(), { assertProgramForTier: gate });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { acceptedDealDigest: _sealed, ...rest } = result.plan;
    const plan = name === "golden-bonded" ? bondedPlan() : rest;
    expect(acceptedDealPreimage(plan)).toBe(preimage);
    expect(acceptedDealDigest(plan)).toBe(digest);
  });

  describe("golden-bonded bond fields", () => {
    const cases: Array<{
      name: string;
      change: (plan: ReturnType<typeof bondedPlan>) => void;
      expectedDigest?: string;
    }> = [
      {
        name: "entry nodeId",
        change: (plan) => { plan.bonds!.entries[0].nodeId = "mail"; },
      },
      {
        name: "entry jobId",
        change: (plan) => { plan.bonds!.entries[0].jobId = plan.jobs[1].jobId; },
      },
      {
        name: "entry operator",
        change: (plan) => { plan.bonds!.entries[0].operator = ADDR("cd"); },
      },
      {
        name: "entry kind",
        change: (plan) => { plan.bonds!.entries[0].kind = "unit"; },
      },
      {
        name: "entry amountBaseUnits",
        change: (plan) => { plan.bonds!.entries[0].amountBaseUnits = 2n; },
      },
      {
        name: "entry covered",
        change: (plan) => { plan.bonds!.entries[0].covered = ["mail"]; },
      },
      {
        name: "fundingOrder jobId",
        change: (plan) => { plan.bonds!.fundingOrder = [plan.jobs[1].jobId]; },
      },
      {
        name: "fundingOrder emptied",
        change: (plan) => { plan.bonds!.fundingOrder = []; },
      },
      {
        name: "second entry appended",
        change: (plan) => {
          plan.bonds!.entries.push({
            nodeId: "mail",
            jobId: plan.jobs[1].jobId,
            operator: plan.jobs[1].operator,
            kind: "unit",
            amountBaseUnits: 1n,
            covered: [],
          });
        },
      },
      {
        name: "bonds removed entirely",
        change: (plan) => { delete plan.bonds; },
        expectedDigest: unbonded.digest,
      },
    ];

    it("reproduces the golden-bonded digest before any change", () => {
      expect(acceptedDealDigest(bondedPlan()), "unchanged bonded plan").toBe(bonded.digest);
    });

    it("has at least ten uniquely named bond field cases", () => {
      expect(cases.length, "bond field cases").toBeGreaterThanOrEqual(10);
      expect(new Set(cases.map(({ name }) => name)).size, "bond field case names").toBe(cases.length);
    });

    it.each(cases)("refuses a stale approval when $name changes", ({ name, change, expectedDigest }) => {
      const changed = bondedPlan();
      change(changed);
      const newPreimage = acceptedDealPreimage(changed);
      const newDigest = acceptedDealDigest(changed);
      expect(newPreimage, name).not.toBe(bonded.preimage);
      expect(readSealedAcceptedDeal(newPreimage, bonded.digest), name).toEqual({ ok: false, reason: "digest-mismatch" });
      expect(readSealedAcceptedDeal(newPreimage, newDigest).ok, name).toBe(true);
      if (expectedDigest !== undefined) expect(newDigest, name).toBe(expectedDigest);
    });

    it("keeps approval when only entry operator hex case changes", () => {
      const name = "entry operator hex case";
      const changed = bondedPlan();
      const entry = changed.bonds!.entries[0];
      entry.operator = `0x${entry.operator.slice(2).toUpperCase()}`;
      const preimage = acceptedDealPreimage(changed);
      expect(acceptedDealDigest(changed), name).toBe(bonded.digest);
      expect(readSealedAcceptedDeal(preimage, bonded.digest).ok, name).toBe(true);
    });
  });

  describe.each(stored.deals)("$name version checks", ({ preimage }) => {
    it.each(["PCC:accepted-deal:v1", "PCC:accepted-deal:v3"])("rejects domain %s with a matching digest", (domain) => {
      const changed = JSON.parse(preimage);
      changed.domain = domain;
      const text = canonicalize(changed);
      expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "unrecognized-version" });
    });
  });

  it.each(stored.deals)("rejects a changed obligation in $name against the original digest", ({ preimage, digest }) => {
    const changed = preimage.replace("9750000", "9750001");
    expect(changed).not.toBe(preimage);
    expect(readSealedAcceptedDeal(changed, digest)).toEqual({ ok: false, reason: "digest-mismatch" });
  });

  it("rejects a changed golden-bonded amount against the original digest", () => {
    const changed = bonded.preimage.replace('"amountBaseUnits":"1"', '"amountBaseUnits":"2"');
    expect(changed).not.toBe(bonded.preimage);
    expect(readSealedAcceptedDeal(changed, bonded.digest)).toEqual({ ok: false, reason: "digest-mismatch" });
  });

  it.each(stored.deals)("rejects $name against the other deal's digest", ({ name, preimage }) => {
    const other = stored.deals.find((deal) => deal.name !== name)!;
    expect(readSealedAcceptedDeal(preimage, other.digest)).toEqual({ ok: false, reason: "digest-mismatch" });
  });
});
