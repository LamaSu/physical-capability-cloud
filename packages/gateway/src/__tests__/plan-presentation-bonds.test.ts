import { beforeEach, describe, it, expect, vi } from "vitest";
import { acceptedDealDigest, type CompiledAcceptedPlan, type EvidenceRequirement } from "@pcc/spec";
import { acceptExternalPlan, type ExternalPlanSubmission, type SeamDeps, type SeamResult } from "../services/external-plan-seam.js";
import type { LiveCapability, LiveKernel } from "../services/plan-snapshot-revalidation.js";
import { presentPlan, type SealRecord } from "../services/plan-presentation.js";

// Observe the owned copy at its integrity check without changing digest behavior.
vi.mock("@pcc/spec", async (original) => {
  const actual = await original<typeof import("@pcc/spec")>();
  return { ...actual, acceptedDealDigest: vi.fn(actual.acceptedDealDigest) };
});
beforeEach(() => { vi.mocked(acceptedDealDigest).mockClear(); });

const A = (b: string) => `0x${b.repeat(20)}` as `0x${string}`;
const OP_PRINT = A("aa");
const OP_MAIL = A("bb");
const PAYER = A("11");
const FEE = A("fe");
const PROGRAM = `0x${"d2".repeat(32)}`;
const NOW = 1_900_000_000;
const PRINT = "document-print-and-mail";
const ASOF = "2026-09-28T00:00:00.000Z";

const RESERVATION_ID = "resv-1";
const RESERVATION_EXPIRES_AT = NOW + 3600;

const LIVE_CAPS: LiveCapability[] = [
  { id: "cap-print", type: PRINT, kernelId: "k-print", pricing: { currency: "USDC", baseCost: "6.50", minimum: "6.50" }, assuranceTiers: [0, 1, 2], tenantId: null },
  { id: "cap-mail", type: "mail.drop", kernelId: "k-mail", pricing: { currency: "USDC", baseCost: "3.25", minimum: "3.25" }, assuranceTiers: [0], tenantId: null },
];
const LIVE_KERNELS: LiveKernel[] = [
  { id: "k-print", operatorAddress: OP_PRINT, status: "online" },
  { id: "k-mail", operatorAddress: OP_MAIL, status: "online" },
];
const CSD_OF_TYPE: Record<string, string> = { [PRINT]: PRINT, "mail.drop": "courier-route" };
const PROGRAMS: Record<string, string> = { [`${PRINT}|tier2`]: PROGRAM };
const EVIDENCE: Record<string, EvidenceRequirement[]> = {
  [`${PRINT}|tier2`]: [
    { requirementId: "print.kernel-log", evidenceTypeId: "execution_completed", tier: 2 },
    { requirementId: "mail.carrier-scan", evidenceTypeId: "courier_pickup_confirmed", tier: 2 },
  ],
  "courier-route|tier0": [{ requirementId: "drop.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
};
const CTX = { principal: "agent:buyer-1" };

function world(now: number = NOW): SeamDeps {
  return {
    revalidation: {
      loadCapabilities: (ids) => LIVE_CAPS.filter((c) => ids.includes(c.id)),
      loadKernels: (ids) => LIVE_KERNELS.filter((k) => ids.includes(k.id)),
      csdForType: (t) => CSD_OF_TYPE[t] ?? null,
    },
    resolveProgram: (csd, tierKey) => PROGRAMS[`${csd}|${tierKey}`] ?? null,
    assertProgramForTier: ({ csd, tierKey, committedProgramHash }) =>
      committedProgramHash !== null && PROGRAMS[`${csd}|${tierKey}`] === committedProgramHash.toLowerCase()
        ? { ok: true }
        : { ok: false, code: "program-hash-mismatch" },
    evidenceFor: (csd, tierKey) => EVIDENCE[`${csd}|${tierKey}`] ?? null,
    loadReservation: (id) =>
      id === RESERVATION_ID
        ? { reservationId: RESERVATION_ID, principal: CTX.principal, requestId: "req-42", currency: "USDC", maxAmountBaseUnits: 20_000_000n, expiresAt: RESERVATION_EXPIRES_AT, state: "issued", payer: PAYER }
        : null,
    policy: { feeBps: 235, feeRecipient: FEE, reclaimAfterSec: 7 * 24 * 3600 },
    now: () => now,
  };
}

/** The agent's plan: mail and print, print gated on a committed tier2 program. */
function agentDag(over: Partial<ExternalPlanSubmission> = {}): ExternalPlanSubmission {
  return {
    requestId: "req-42",
    reservationId: RESERVATION_ID,
    nodes: [
      { nodeId: "mail", capabilityId: "cap-mail", price: "3.25", currency: "USDC", tierKey: "tier0", kernelId: "k-mail", operator: OP_MAIL },
      { nodeId: "print", capabilityId: "cap-print", price: "6.50", currency: "USDC", tierKey: "tier2", kernelId: "k-print", operator: OP_PRINT, committedProgramHash: PROGRAM },
    ],
    edges: [{ from: "print", to: "mail" }],
    ...over,
  };
}

/** Accept `dag` through the real seam; throws (failing the calling test loudly) if it was refused. */
function accept(dag: ExternalPlanSubmission = agentDag()): Extract<SeamResult, { ok: true }> {
  const outcome = acceptExternalPlan(dag, CTX, world());
  if (!outcome.ok) throw new Error(`setup: expected an accepted deal, got refusal: ${JSON.stringify(outcome.refusal)}`);
  return outcome;
}

/** A seal record for `outcome`'s OWN digest — presentPlan only checks the digest matches; it needs no real store. */
function sealedRecordFor(outcome: Extract<SeamResult, { ok: true }>): SealRecord {
  return { reservationId: RESERVATION_ID, acceptedDealDigest: outcome.plan.acceptedDealDigest };
}


function bonded() {
  const outcome = accept();
  const [first, second] = outcome.plan.nodeToUnit;
  outcome.plan.bonds = {
    fundingOrder: outcome.plan.jobs.map((j) => j.jobId),
    entries: [
      { nodeId: first!.nodeId, jobId: first!.jobId, operator: first!.operator, kind: "lead", amountBaseUnits: 77n, covered: [second!.nodeId] },
      { nodeId: second!.nodeId, jobId: second!.jobId, operator: second!.operator, kind: "unit", amountBaseUnits: 11n, covered: [] },
    ],
  };
  return outcome;
}
function reseal(outcome: Extract<SeamResult, { ok: true }>) {
  outcome.plan.acceptedDealDigest = acceptedDealDigest(outcome.plan);
  return sealedRecordFor(outcome);
}
function presented(outcome: Extract<SeamResult, { ok: true }>, sealed = reseal(outcome)) {
  vi.mocked(acceptedDealDigest).mockClear();
  const result = presentPlan({ submission: agentDag(), outcome, sealed, asOf: ASOF });
  const read = vi.mocked(acceptedDealDigest).mock.calls[0]?.[0];
  return { result, read };
}

it("A-1 keeps the whole bonded plan intact, with bigint amounts in the reader's owned copy", () => {
  const outcome = bonded();
  const { result, read } = presented(outcome);
  expect(result.state).toBe("sealed");
  expect(result.layer).toBe("B");
  expect(result.deal?.acceptedDealDigest).toBe(outcome.plan.acceptedDealDigest);
  expect(read?.bonds).toEqual(outcome.plan.bonds);
  expect(read?.bonds).not.toBe(outcome.plan.bonds);
  expect(read?.bonds?.entries[0]?.amountBaseUnits).toBe(77n);
  expect(read?.bonds?.entries.every((entry) => typeof entry.amountBaseUnits === "bigint")).toBe(true);
});
it("A-2 leaves an unbonded plan intact without a bonds key", () => {
  const outcome = accept();
  delete outcome.plan.bonds;
  const { result, read } = presented(outcome);
  expect(result.state).toBe("sealed");
  expect(read).toBeDefined();
  expect(Object.hasOwn(read!, "bonds")).toBe(false);
});

type LooseBonds = { fundingOrder: unknown; entries: Array<Record<string, unknown>>; [key: string]: unknown };
const malformed: Array<[string, (b: LooseBonds) => unknown]> = [
  ["number amount", (b) => { b.entries[0]!.amountBaseUnits = 77; return b; }],
  ["unknown kind", (b) => { b.entries[0]!.kind = "other"; return b; }],
  ["null operator", (b) => { b.entries[0]!.operator = null; return b; }],
  ...["nodeId", "jobId", "operator", "kind", "amountBaseUnits", "covered"].map((field): [string, (b: LooseBonds) => unknown] =>
    [`missing ${field}`, (b) => { delete b.entries[0]![field]; return b; }]),
  ["covered is not a list", (b) => { b.entries[0]!.covered = "node"; return b; }],
  ["65 covered ids", (b) => { b.entries[0]!.covered = Array(65).fill("node"); return b; }],
  ["null bonds", () => null],
  ["string bonds", () => "bonds"],
  ["array bonds", () => []],
  ["1025 funding ids", (b) => { b.fundingOrder = Array(1025).fill("job"); return b; }],
  ["1025 entries", (b) => { b.entries = Array(1025).fill(b.entries[0]); return b; }],
  ["extra bonds key", (b) => { b.extra = true; return b; }],
  ["extra entry key", (b) => { b.entries[0]!.extra = true; return b; }],
  ["non-enumerable extra entry key", (b) => { Object.defineProperty(b.entries[0]!, "extra", { value: true, enumerable: false }); return b; }],
  ["non-string funding id", (b) => { b.fundingOrder = [1]; return b; }],
  ["non-string covered id", (b) => { b.entries[0]!.covered = [1]; return b; }],
];
describe("A-3 the reader refuses malformed bond shapes independently of the seal", () => {
  it.each(malformed)("A-3 refuses %s as malformed-outcome", (_, edit) => {
    const outcome = bonded();
    const sealed = reseal(outcome);
    const malformedBonds = edit(structuredClone(outcome.plan.bonds) as unknown as LooseBonds);
    outcome.plan.bonds = malformedBonds as CompiledAcceptedPlan["bonds"];
    // Some malformed shapes have no digest preimage at all (e.g. missing amount).
    // Re-seal all shapes for which the named-field preimage is defined.
    try { Object.assign(sealed, reseal(outcome)); } catch { /* The shape reader must refuse before hashing. */ }
    const { result } = presented(outcome, sealed);
    expect(result.state).toBe("invalid");
    expect(result.invalid).toEqual({ reason: "malformed-outcome" });
  });
});
