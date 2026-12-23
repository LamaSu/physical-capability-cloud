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
function payTo(partyId: string, agreement: EconomicAgreement = AGREEMENT): Address {
  const address = agreement.parties.find((p) => p.partyId === partyId)?.payTo;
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
    now: agreement.asOf + 60,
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

function run(
  over: { agreement?: EconomicAgreement; server?: ServerEconomicsFacts; accepted?: AcceptedAgreementHashes; currency?: string } = {},
  fixture = {
    agreement: AGREEMENT,
    reservation: RESERVATION,
    liveCaps: LIVE_CAPS,
    liveKernels: LIVE_KERNELS,
    csdOfType: CSD_OF_TYPE,
    evidence: EVIDENCE,
    agentDag,
  },
) {
  const agreement = over.agreement ?? structuredClone(fixture.agreement);
  const server = over.server ?? serverFacts(fixture.agreement);
  const reservation = fixture.reservation;
  const now = fixture.agreement.asOf + 60;
  const accepted = over.accepted ?? null;
  const currency = over.currency ?? "USDC";
  const store = new ReservationStoreStandIn();
  store.issue({ ...reservation, currency });
  const caps = fixture.liveCaps.map((c) => ({ ...c, pricing: { ...c.pricing, currency } }));
  const binding: EconomicsBinding = {
    unitGross: () => economics.agreementUnitGross(agreement),
    splitNet: economics.netSplitterFor({ agreement, accepted, server }),
  };
  const deps: SeamDeps = {
    revalidation: {
      loadCapabilities: (ids) => caps.filter((c) => ids.includes(c.id)),
      loadKernels: (ids) => fixture.liveKernels.filter((k) => ids.includes(k.id)),
      csdForType: (t) => fixture.csdOfType[t] ?? null,
    },
    resolveProgram: (csd, tierKey) => PROGRAMS[`${csd}|${tierKey}`] ?? null,
    assertProgramForTier: ({ csd, tierKey, committedProgramHash }) =>
      committedProgramHash !== null && PROGRAMS[`${csd}|${tierKey}`] === committedProgramHash.toLowerCase()
        ? { ok: true }
        : { ok: false, code: "program-hash-mismatch" },
    evidenceFor: (csd, tierKey) => fixture.evidence[`${csd}|${tierKey}`] ?? null,
    loadReservation: store.load,
    policy: { feeBps: 235, feeRecipient: AGREEMENT.fee.feeRecipient! as Address, reclaimAfterSec: 7 * 24 * 3600 },
    now: () => now,
    economics: binding,
  };
  const result = acceptExternalPlan(fixture.agentDag(currency), CTX, deps);
  // The route's order: consume only the plan the seam successfully compiled.
  const consumeResult = result.ok ? store.consume(reservation.reservationId, CTX.principal, result.plan, now) : null;
  return { result, store, consumeResult, reservation };
}

function expectRefused(outcome: ReturnType<typeof run>, refusal: SeamRefusal): void {
  expect(outcome.result.ok).toBe(false);
  if (outcome.result.ok) throw new Error("expected the accept seam to refuse");
  expect(outcome.result.refusal).toEqual(refusal);
  expect(outcome.consumeResult).toBeNull();
  expect(outcome.store.consumeCalls).toBe(0);
  expect(outcome.store.consumedCount).toBe(0);
  expect(outcome.store.load(outcome.reservation.reservationId)?.state).toBe("issued");
  expect(outcome.store.sealed(outcome.reservation.reservationId)).toBeUndefined();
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

describe("accept seam pays nested lab-assay license contributors before reservation consume", () => {
  const agreement = economics.exampleLabAssay();
  const now = agreement.asOf + 60;
  const lab = payTo("lab", agreement);
  const assay = "hplc-assay";
  const csd = "hplc-assay";
  const reservation: ReservationRecord = {
    ...RESERVATION,
    reservationId: "resv-assay",
    requestId: "req-assay",
    maxAmountBaseUnits: 500_000_000n,
    expiresAt: now + 3600,
    payer: payTo("client", agreement),
  };
  const liveCaps: LiveCapability[] = [
    { id: "cap-assay", type: assay, kernelId: "k-lab", pricing: { currency: "USDC", baseCost: "320.00", minimum: "320.00" }, assuranceTiers: [0], tenantId: null },
  ];
  const liveKernels: LiveKernel[] = [{ id: "k-lab", operatorAddress: lab, status: "online" }];
  const csdOfType: Record<string, string> = { [assay]: csd };
  const evidence: Record<string, EvidenceRequirement[]> = {
    [`${csd}|tier0`]: [{ requirementId: "assay.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
  };
  const fixture = {
    agreement,
    reservation,
    liveCaps,
    liveKernels,
    csdOfType,
    evidence,
    agentDag: (currency: string): ExternalPlanSubmission => ({
      requestId: reservation.requestId,
      reservationId: reservation.reservationId,
      nodes: [{ nodeId: "assay", capabilityId: "cap-assay", price: "320.00", currency, tierKey: "tier0", kernelId: "k-lab", operator: lab }],
      edges: [],
    }),
  };
  const runLab = (over: Parameters<typeof run>[0] = {}) => run(over, fixture);
  const compiled = economics.compileEconomics(agreement);
  if (!compiled.ok) throw new Error("the lab-assay agreement must compile");
  const accepted: AcceptedAgreementHashes = {
    agreementHash: compiled.agreementHash,
    economicTermsHash: compiled.economicTermsHash,
    rightsTermsHash: compiled.rightsTermsHash,
  };

  it("pays each nested contributor exactly, honors the explicit protocol clause, and consumes once", () => {
    const { result, store, consumeResult } = runLab();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the lab-assay agreement to be accepted");
    expect(consumeResult).toEqual({ ok: true });
    expect(store.consumeCalls).toBe(1);
    expect(store.consumedCount).toBe(1);
    expect(store.load(reservation.reservationId)?.state).toBe("consumed");
    expect(store.sealed(reservation.reservationId)).toBe(result.plan.acceptedDealDigest);
    expect(result.plan.totalObligationBaseUnits).toBe(400_000_000n);
    expect(result.plan.nodeToUnit.map((b) => b.nodeId)).toEqual([agreement.units[0]!.unitRef]);
    expect(result.plan.jobs).toHaveLength(1);
    expect(result.plan.jobs[0]!.payer).toBe(payTo("client", agreement));
    expect(result.plan.jobs[0]!.units).toHaveLength(1);
    const unit = result.plan.jobs[0]!.units[0]!;
    expect({ g: unit.g, f: unit.f, n: unit.n }).toEqual({ g: 400_000_000n, f: 9_400_000n, n: 390_600_000n });
    // 3% of $400 is $12, so the $15 minimum is split 7000/1800/1200.
    expect(unit.payouts).toHaveLength(6);
    expect(unit.payouts).toEqual(expect.arrayContaining([
      { recipient: payTo("model-author", agreement), amount: 10_500_000n },
      { recipient: payTo("dataset-a", agreement), amount: 2_700_000n },
      { recipient: payTo("dataset-b", agreement), amount: 1_800_000n },
      { recipient: lab, amount: 320_000_000n },
      { recipient: lab, amount: 53_647_000n },
      { recipient: payTo("protocol-author", agreement), amount: 1_953_000n },
    ]));
    expect(agreement.licenses.find((l) => l.licenseId === "lic-hplc-protocol")!.requires.payments).toEqual([]);
    expect(unit.payouts.reduce((sum, p) => sum + p.amount, 0n)).toBe(unit.n);
    expect(unit.f + unit.n).toBe(unit.g);
    expect(unit.feeBps).toBe(235);
    expect(unit.feeRecipient).toBe(AGREEMENT.fee.feeRecipient);
    expect(store.consume(reservation.reservationId, CTX.principal, result.plan, now)).toEqual({ ok: false, reason: "not-issued" });
    expect(store.consumeCalls).toBe(2);
    expect(store.consumedCount).toBe(1);
  });

  it("refuses a nested dataset contributor's payout swapped to the lab while the registry stays unchanged", () => {
    const swapped = structuredClone(agreement);
    swapped.parties.find((p) => p.partyId === "dataset-b")!.payTo = lab;
    expectBindingRefused(runLab({ agreement: swapped }), "economics:PARTY_MISMATCH:dataset-b");
  });

  it("refuses a changed dataset weight in both the split and license distribution after acceptance", () => {
    const changed = structuredClone(agreement);
    changed.splits.find((s) => s.splitId === "model-lineage")!.members.find((m) => "party" in m.to && m.to.party === "dataset-b")!.weight = 2400;
    const payee = changed.licenses.find((l) => l.licenseId === "lic-peak-detect")!.requires.payments[0]!.payee;
    if (!("distribution" in payee)) throw new Error("expected the model license's contributor distribution");
    payee.distribution.find((p) => p.party === "dataset-b")!.weight = 2400;
    // bind.ts joins the changed rights and economics hashes because both distributions changed.
    expectBindingRefused(runLab({ agreement: changed, accepted }), "economics:AGREEMENT_HASH_MISMATCH:rights+economics");
  });

  it("accepts the unchanged assay with all three accepted hashes and consumes once", () => {
    const { result, store, consumeResult } = runLab({ accepted });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the unchanged accepted lab-assay agreement to succeed");
    expect(result.plan.agreementHash).toBe(accepted.agreementHash);
    expect(result.plan.economicTermsHash).toBe(accepted.economicTermsHash);
    expect(result.plan.rightsTermsHash).toBe(accepted.rightsTermsHash);
    expect(consumeResult).toEqual({ ok: true });
    expect(store.consumeCalls).toBe(1);
    expect(store.consumedCount).toBe(1);
    expect(store.load(reservation.reservationId)?.state).toBe("consumed");
    expect(store.sealed(reservation.reservationId)).toBe(result.plan.acceptedDealDigest);
  });
});

describe("accept seam refuses unresolved rights, stale terms and fee drift before reservation consume", () => {
  it("refuses a license missing from the server registry", () => {
    const server = serverFacts();
    server.licenses = server.licenses.filter((l) => l.licenseId !== "lic-address-verify");
    expectBindingRefused(run({ server }), "economics:LICENSE_NOT_REGISTERED:lic-address-verify@1");
  });

  it("refuses a registry license that differs from the agreement", () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.licenses.find((l) => l.licenseId === "lic-address-verify")!.authority = "externally-attested";
    const server = serverFacts();
    expectBindingRefused(run({ agreement, server }), "economics:LICENSE_MISMATCH:lic-address-verify@1");
  });

  it("refuses externally attested rights even when the registry agrees", () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.licenses.find((l) => l.licenseId === "lic-address-verify")!.authority = "externally-attested";
    const server = serverFacts(agreement);
    expectBindingRefused(run({ agreement, server }), "economics:LICENSE_ATTESTATION_UNSUPPORTED:lic-address-verify@1");
  });

  it("refuses a licensor without a registered payout", () => {
    const server = serverFacts();
    expect(server.parties.find((p) => p.partyId === "inventor")?.payTo).toBe(INVENTOR);
    server.parties = server.parties.filter((p) => p.partyId !== "inventor");
    expectBindingRefused(run({ server }), "economics:PARTY_NOT_REGISTERED:inventor");
  });

  it("refuses a stale agreement", () => {
    const server = serverFacts();
    server.now = AGREEMENT.asOf + 86_400 + 1;
    expectBindingRefused(run({ server }), `economics:AS_OF_OUT_OF_WINDOW:${AGREEMENT.asOf}`);
  });

  it("refuses an expired offer while the agreement is still within the age window", () => {
    const acceptBy = AGREEMENT.terms.acceptBy;
    expect(acceptBy).not.toBeNull();
    if (acceptBy === null) throw new Error("expected the agreement to have an acceptance deadline");
    const server = serverFacts();
    server.now = acceptBy + 1;
    server.maxAgreementAgeSeconds = 2 * 86_400;
    expectBindingRefused(run({ server }), `economics:OFFER_EXPIRED:${acceptBy}`);
  });

  it("refuses a server fee policy that differs from the agreement", () => {
    const server = serverFacts();
    server.feeBps = server.feeBps + 1;
    expectBindingRefused(run({ server }), "economics:FEE_MISMATCH");
  });

  it("refuses a server fee recipient that differs from the agreement", () => {
    const server = serverFacts();
    server.feeRecipient = OP_PRINT;
    expectBindingRefused(run({ server }), "economics:FEE_MISMATCH");
  });

  it("still accepts the unchanged agreement and consumes the reservation", () => {
    const { result, consumeResult } = run();
    expect(result.ok).toBe(true);
    expect(consumeResult).toEqual({ ok: true });
  });
});
