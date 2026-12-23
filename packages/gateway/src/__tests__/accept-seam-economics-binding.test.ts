/**
 * Real accept seam + economics binding + accepted-plan compiler. Live rows, evidence lookup and
 * the reservation store are in-memory stand-ins copied from external-plan-trace.test.ts.
 * The store proves the consume protocol and route ordering, not database atomicity.
 */
import { describe, expect, it } from "vitest";
import {
  acceptedDealDigest,
  economics,
  SETTLEMENT_TOKEN_DECIMALS,
  type Address,
  type CompiledAcceptedPlan,
  type EvidenceRequirement,
} from "@pcc/spec";
import type { AcceptedAgreementHashes, EconomicAgreement, IpAnchor, ServerEconomicsFacts } from "@pcc/spec/economics";
import {
  acceptExternalPlan,
  planIdForReservation,
  type EconomicsBinding,
  type ExternalPlanSubmission,
  type ReservationRecord,
  type SeamDeps,
  type SeamRefusal,
} from "../services/external-plan-seam.js";
import type { LiveCapability, LiveKernel } from "../services/plan-snapshot-revalidation.js";

const AGREEMENT = economics.examplePrintAndMail();
const NOW = AGREEMENT.asOf + 60;
function payTo(partyId: string): Address {
  const address = AGREEMENT.parties.find((p) => p.partyId === partyId)?.payTo;
  if (!address) throw new Error(`fixture party has no payTo: ${partyId}`);
  return address as Address;
}
const OP_PRINT = payTo("printshop");
const OP_MAIL = payTo("courier");
const INVENTOR = payTo("inventor");
const ORBIT = payTo("orbit");
const PRINT = "document-print-and-mail";
const CTX = { principal: "agent:buyer-1" };
const RESERVATION: ReservationRecord = {
  reservationId: "resv-1",
  principal: CTX.principal,
  requestId: "req-42",
  currency: "USDC",
  maxAmountBaseUnits: 25_000_000n,
  expiresAt: NOW + 3600,
  state: "issued",
  payer: payTo("buyer"),
};
const LIVE_CAPS: LiveCapability[] = [
  { id: "cap-print", type: PRINT, kernelId: "k-print", pricing: { currency: "USDC", baseCost: "12.00", minimum: "12.00" }, assuranceTiers: [0], tenantId: null },
  { id: "cap-mail", type: "mail.drop", kernelId: "k-mail", pricing: { currency: "USDC", baseCost: "5.68", minimum: "5.68" }, assuranceTiers: [0], tenantId: null },
];
const LIVE_KERNELS: LiveKernel[] = [
  { id: "k-print", operatorAddress: OP_PRINT, status: "online" },
  { id: "k-mail", operatorAddress: OP_MAIL, status: "online" },
];
const CSD_OF_TYPE: Record<string, string> = { [PRINT]: PRINT, "mail.drop": "courier-route" };
const PROGRAMS: Record<string, string> = {}; // tier0 commits no program
const EVIDENCE: Record<string, EvidenceRequirement[]> = {
  [`${PRINT}|tier0`]: [{ requirementId: "print.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
  "courier-route|tier0": [{ requirementId: "drop.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
};

/** Same R13 consume protocol as external-plan-trace, with calls and successful consumes counted. */
class ReservationStoreStandIn {
  private rows = new Map<string, ReservationRecord & { sealedDigest?: string }>();
  consumeCalls = 0;
  consumedCount = 0;
  issue(r: ReservationRecord): void {
    this.rows.set(r.reservationId, { ...r });
  }
  load = (id: string): ReservationRecord | null => {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  };
  sealed(id: string): string | undefined {
    return this.rows.get(id)?.sealedDigest;
  }
  consume(id: string, principal: string, plan: CompiledAcceptedPlan, now: number): { ok: true } | { ok: false; reason: string } {
    this.consumeCalls += 1;
    const r = this.rows.get(id);
    if (!r) return { ok: false, reason: "not-found" };
    if (r.principal !== principal) return { ok: false, reason: "wrong-principal" };
    if (r.state !== "issued") return { ok: false, reason: "not-issued" };
    if (r.expiresAt <= now) return { ok: false, reason: "expired" };
    if (plan.planId !== planIdForReservation(id) || plan.reservationId !== id || plan.requestId !== r.requestId || plan.currency !== r.currency) {
      return { ok: false, reason: "wrong-binding" };
    }
    if (plan.jobs.some((j) => j.payer.toLowerCase() !== r.payer.toLowerCase())) return { ok: false, reason: "wrong-payer" };
    const derived = plan.jobs.reduce((acc, j) => acc + j.units.reduce((a, u) => a + u.g, 0n), 0n);
    if (derived !== plan.totalObligationBaseUnits) return { ok: false, reason: "obligation-mismatch" };
    if (derived > r.maxAmountBaseUnits) return { ok: false, reason: "obligation-exceeds-reservation" };
    const { acceptedDealDigest: carried, ...rest } = plan;
    if (acceptedDealDigest(rest) !== carried) return { ok: false, reason: "digest-mismatch" };
    r.state = "consumed";
    r.sealedDigest = carried;
    this.consumedCount += 1;
    return { ok: true };
  }
}

/** Independent server registry copies; mutating an agreement never updates them implicitly. */
function serverFacts(agreement: EconomicAgreement = AGREEMENT): ServerEconomicsFacts {
  return {
    feeBps: 235,
    feeRecipient: AGREEMENT.fee.feeRecipient!,
    currency: { code: "USDC", decimals: 6 },
    now: NOW,
    intendedUse: structuredClone(agreement.use),
    licenses: structuredClone(agreement.licenses),
    parties: agreement.parties.flatMap((p) => p.payTo === null ? [] : [{ partyId: p.partyId, payTo: p.payTo }]),
    unitFacts: Object.fromEntries(agreement.units.map((u) => [u.unitRef, { components: structuredClone(u.components), measures: structuredClone(u.measures) }])),
    schedules: [],
    forbiddenRecipients: [],
  };
}

function agentDag(currency: string): ExternalPlanSubmission {
  return {
    requestId: RESERVATION.requestId,
    reservationId: RESERVATION.reservationId,
    nodes: [
      { nodeId: "a-print", capabilityId: "cap-print", price: "12.00", currency, tierKey: "tier0", kernelId: "k-print", operator: OP_PRINT },
      { nodeId: "b-mail", capabilityId: "cap-mail", price: "5.68", currency, tierKey: "tier0", kernelId: "k-mail", operator: OP_MAIL },
    ],
    edges: [{ from: "a-print", to: "b-mail" }],
  };
}

function run(over: { agreement?: EconomicAgreement; server?: ServerEconomicsFacts; accepted?: AcceptedAgreementHashes; currency?: string } = {}) {
  const agreement = over.agreement ?? structuredClone(AGREEMENT);
  const server = over.server ?? serverFacts();
  const accepted = over.accepted ?? null;
  const currency = over.currency ?? "USDC";
  const store = new ReservationStoreStandIn();
  store.issue({ ...RESERVATION, currency });
  const caps = LIVE_CAPS.map((c) => ({ ...c, pricing: { ...c.pricing, currency } }));
  const binding: EconomicsBinding = {
    unitGross: () => economics.agreementUnitGross(agreement),
    splitNet: economics.netSplitterFor({ agreement, accepted, server }),
  };
  const deps: SeamDeps = {
    revalidation: {
      loadCapabilities: (ids) => caps.filter((c) => ids.includes(c.id)),
      loadKernels: (ids) => LIVE_KERNELS.filter((k) => ids.includes(k.id)),
      csdForType: (t) => CSD_OF_TYPE[t] ?? null,
    },
    resolveProgram: (csd, tierKey) => PROGRAMS[`${csd}|${tierKey}`] ?? null,
    assertProgramForTier: ({ csd, tierKey, committedProgramHash }) =>
      committedProgramHash !== null && PROGRAMS[`${csd}|${tierKey}`] === committedProgramHash.toLowerCase()
        ? { ok: true }
        : { ok: false, code: "program-hash-mismatch" },
    evidenceFor: (csd, tierKey) => EVIDENCE[`${csd}|${tierKey}`] ?? null,
    loadReservation: store.load,
    policy: { feeBps: 235, feeRecipient: AGREEMENT.fee.feeRecipient! as Address, reclaimAfterSec: 7 * 24 * 3600 },
    now: () => NOW,
    economics: binding,
  };
  const result = acceptExternalPlan(agentDag(currency), CTX, deps);
  // The route's order: consume only the plan the seam successfully compiled.
  const consumeResult = result.ok ? store.consume(RESERVATION.reservationId, CTX.principal, result.plan, NOW) : null;
  return { result, store, consumeResult };
}

function expectRefused(outcome: ReturnType<typeof run>, refusal: SeamRefusal): void {
  expect(outcome.result.ok).toBe(false);
  if (outcome.result.ok) throw new Error("expected the accept seam to refuse");
  expect(outcome.result.refusal).toEqual(refusal);
  expect(outcome.consumeResult).toBeNull();
  expect(outcome.store.consumeCalls).toBe(0);
  expect(outcome.store.consumedCount).toBe(0);
  expect(outcome.store.load(RESERVATION.reservationId)?.state).toBe("issued");
  expect(outcome.store.sealed(RESERVATION.reservationId)).toBeUndefined();
}

function expectBindingRefused(outcome: ReturnType<typeof run>, reason: string): void {
  expectRefused(outcome, { stage: "compile", violations: [{ code: "economics-refused", reason }] });
}

// Accepted hashes are built from the original agreement, as in economics-anchors-cp1.test.ts.
const compiled = economics.compileEconomics(AGREEMENT);
if (!compiled.ok) throw new Error("the print-and-mail agreement must compile");
const ACCEPTED: AcceptedAgreementHashes = {
  agreementHash: compiled.agreementHash,
  economicTermsHash: compiled.economicTermsHash,
  rightsTermsHash: compiled.rightsTermsHash,
};

describe("accept seam with the real economics binding, before reservation consume", () => {
  it("pays the agreement's exact terms, including a free license, and consumes exactly once", () => {
    const { result, store, consumeResult } = run();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the control agreement to be accepted");
    expect(consumeResult).toEqual({ ok: true });
    expect(store.consumeCalls).toBe(1);
    expect(store.consumedCount).toBe(1);
    expect(store.load(RESERVATION.reservationId)?.state).toBe("consumed");
    expect(store.sealed(RESERVATION.reservationId)).toBe(result.plan.acceptedDealDigest);
    expect(result.plan.agreementHash).toBe(ACCEPTED.agreementHash);
    expect(result.plan.totalObligationBaseUnits).toBe(22_000_000n);
    expect(result.plan.nodeToUnit.map((b) => b.nodeId)).toEqual(["a-print", "b-mail"]);
    const units = result.plan.nodeToUnit.map((b) => result.plan.jobs[b.jobIndex]!.units[b.milestoneIndex]!);
    expect(units.map((u) => ({ g: u.g, f: u.f, n: u.n }))).toEqual([
      { g: 14_000_000n, f: 329_000n, n: 13_671_000n },
      { g: 8_000_000n, f: 188_000n, n: 7_812_000n },
    ]);
    const [print, mail] = units;
    // Full recipient totals prove the free kit adds no royalty to the fixed print price.
    expect(print!.payouts).toEqual([
      { recipient: ORBIT, amount: 1_671_000n },
      { recipient: OP_PRINT, amount: 12_000_000n },
    ]);
    expect(mail!.payouts).toEqual([
      { recipient: ORBIT, amount: 1_882_000n },
      { recipient: INVENTOR, amount: 250_000n },
      { recipient: OP_MAIL, amount: 680_000n },
      { recipient: OP_MAIL, amount: 5_000_000n },
    ]);
    for (const unit of units) {
      expect(unit.payouts.reduce((sum, p) => sum + p.amount, 0n)).toBe(unit.n);
      expect(unit.f + unit.n).toBe(unit.g);
      expect(unit.feeBps).toBe(235);
      expect(unit.feeRecipient).toBe(AGREEMENT.fee.feeRecipient);
    }
    expect(store.consume(RESERVATION.reservationId, CTX.principal, result.plan, NOW)).toEqual({ ok: false, reason: "not-issued" });
    expect(store.consumedCount).toBe(1);
  });

  it("refuses an inventor payout address that differs from the registry", () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.parties.find((p) => p.partyId === "inventor")!.payTo = ORBIT;
    expectBindingRefused(run({ agreement }), "economics:PARTY_MISMATCH:inventor");
  });

  it("refuses server currency facts that differ from the agreement", () => {
    const server = serverFacts();
    server.currency = { code: "USDT", decimals: 6 };
    expectBindingRefused(run({ server }), "economics:CURRENCY_MISMATCH");
  });

  it("refuses a reservation and live node quotes in a currency without settlement decimals", () => {
    const currency = "EURC";
    expect(Object.hasOwn(SETTLEMENT_TOKEN_DECIMALS, currency)).toBe(false);
    expectRefused(run({ currency }), {
      stage: "revalidation",
      verdicts: [
        { nodeId: "a-print", status: "unpriceable", reason: "currency-not-settleable" },
        { nodeId: "b-mail", status: "unpriceable", reason: "currency-not-settleable" },
      ],
    });
  });

  it("refuses v1 when an IP anchor names the registered v2 address-verification license", () => {
    const server = serverFacts();
    const v1 = server.licenses.find((l) => l.licenseId === "lic-address-verify")!;
    const v2 = { ...structuredClone(v1), version: 2 };
    server.licenses = [...server.licenses, v2];
    const anchor: IpAnchor = {
      subject: "method:address-verify@1",
      licenseId: v2.licenseId,
      version: 2,
      termsHash: economics.licenseTermsHash(v2),
      nft: { chainId: 84532, contract: OP_PRINT, tokenId: "7" },
      payTo: INVENTOR,
    };
    server.ipAnchors = [anchor];
    expectBindingRefused(run({ server }), "economics:LICENSE_NOT_CURRENT:lic-address-verify@1");
  });

  it("refuses a registry-anchored license without an IP anchor", () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.licenses.find((l) => l.licenseId === "lic-address-verify")!.authority = "registry-anchored";
    expectBindingRefused(run({ agreement, server: serverFacts(agreement) }), "economics:LICENSE_UNANCHORED:lic-address-verify@1");
  });

  it("refuses a changed mail gross after acceptance", () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.units.find((u) => u.unitRef === "b-mail")!.gross = "9000000";
    expectBindingRefused(run({ agreement, accepted: ACCEPTED }), "economics:AGREEMENT_HASH_MISMATCH:economics");
  });

  it("refuses a changed inventor payTo after acceptance even when the registry agrees", () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.parties.find((p) => p.partyId === "inventor")!.payTo = ORBIT;
    expectBindingRefused(run({ agreement, server: serverFacts(agreement), accepted: ACCEPTED }), "economics:AGREEMENT_HASH_MISMATCH:economics");
  });

  it("accepts the unchanged agreement with the same accepted hashes", () => {
    const { result, store, consumeResult } = run({ accepted: ACCEPTED });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the unchanged accepted agreement to succeed");
    expect(result.plan.agreementHash).toBe(ACCEPTED.agreementHash);
    expect(result.plan.economicTermsHash).toBe(ACCEPTED.economicTermsHash);
    expect(result.plan.rightsTermsHash).toBe(ACCEPTED.rightsTermsHash);
    expect(consumeResult).toEqual({ ok: true });
    expect(store.consumeCalls).toBe(1);
    expect(store.consumedCount).toBe(1);
    expect(store.load(RESERVATION.reservationId)?.state).toBe("consumed");
    expect(store.sealed(RESERVATION.reservationId)).toBe(result.plan.acceptedDealDigest);
  });
});
