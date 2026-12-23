/**
 * HTTP accept route with the real economics binding and accepted-plan compiler.
 * Live rows, evidence, the reservation consume protocol and deterministic escrow encoder
 * are stand-ins copied from the route and seam tests; this does not prove database atomicity.
 */
import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptedDealDigest,
  computeAcceptedPolicyDigest,
  computeSubjectBlockHash,
  economics,
  type Address,
  type CompiledAcceptedPlan,
  type EvidenceRequirement,
  type SubjectBlockFields,
} from "@pcc/spec";
import type { AcceptedAgreementHashes, EconomicAgreement, IpAnchor, ServerEconomicsFacts } from "@pcc/spec/economics";
import { agentPlanRoutes, type AgentPlanRouteDeps, type ConsumeReservation } from "../routes/agent-plans.js";
import type { DealEncoder } from "../services/agent-plan-deal.js";
import { planIdForReservation, type ExternalPlanSubmission, type ReservationRecord, type SeamDeps } from "../services/external-plan-seam.js";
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

/** A stand-in for the R13 store: the consume PROTOCOL, in memory (the trace's, unchanged). */
class ReservationStoreStandIn {
  private rows = new Map<string, ReservationRecord & { sealedDigest?: string }>();
  issue(r: ReservationRecord): void {
    this.rows.set(r.reservationId, { ...r });
  }
  load = (id: string): ReservationRecord | null => {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  };
  state(id: string): string | undefined {
    return this.rows.get(id)?.state;
  }
  sealed(id: string): string | undefined {
    return this.rows.get(id)?.sealedDigest;
  }
  consume: ConsumeReservation = (id, principal, plan, now) => {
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
    if (derived !== plan.totalObligationBaseUnits || derived > r.maxAmountBaseUnits) return { ok: false, reason: "obligation" };
    const { acceptedDealDigest: carried, ...rest } = plan;
    if (acceptedDealDigest(rest) !== carried) return { ok: false, reason: "digest-mismatch" };
    r.state = "consumed";
    r.sealedDigest = carried;
    return { ok: true };
  };
}

/** Stand-in for escrow's encoder: one deterministic bytes32 per unit, derived from the deal and the unit's place. */
const unitIdOf = (plan: CompiledAcceptedPlan, jobId: string, m: number) =>
  `0x${createHash("sha256").update(`${plan.acceptedDealDigest}|${jobId}|${m}`).digest("hex")}`;
function policyFor(address: string) {
  const word = (b: string) => `0x${b.repeat(32)}` as `0x${string}`;
  const subject: SubjectBlockFields = {
    payer: word("a1"),
    operatorPrincipal: word("a2"),
    operatorSettlementAddress: address as `0x${string}`,
    authorizedTuplesRoot: word("a3"),
    expertSetRoot: word("a4"),
    executorSetRoot: word("a5"),
    expectedRecipient: word("a6"),
    targetSystemIdentity: word("a7"),
    committedProgramHash: word("a8"),
    recipeRef: word("a9"),
    sampleManifestRef: word("ab"),
    childrenRoot: word("ac"),
    operatingEnvelopeHash: word("ad"),
    expectedRouteArea: word("ae"),
    expectedLocationHash: word("af"),
    captureNonceAnchor: word("b1"),
    challengeAnchor: word("b2"),
    integrityGrade: 1,
  };
  const termsHash = word("bc");
  const bindingsRoot = word("cd");
  const acceptedPolicyDigest = computeAcceptedPolicyDigest({ termsHash, subjectBlockHash: computeSubjectBlockHash(subject), bindingsRoot });
  return { subject, termsHash, bindingsRoot, acceptedPolicyDigest };
}

const standInEncoder: DealEncoder = (plan) => plan.jobs.map((j) => ({
  jobId: j.jobId,
  unitIds: j.units.map((_, m) => unitIdOf(plan, j.jobId, m)),
  ...policyFor(j.operator.toLowerCase()),
}));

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

// Accepted hashes are built from the original agreement, as in the seam test.
const compiled = economics.compileEconomics(AGREEMENT);
if (!compiled.ok) throw new Error("the print-and-mail agreement must compile");
const ACCEPTED: AcceptedAgreementHashes = {
  agreementHash: compiled.agreementHash,
  economicTermsHash: compiled.economicTermsHash,
  rightsTermsHash: compiled.rightsTermsHash,
};

function labFixture() {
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
  return fixture;
}

interface WorldOpts {
  agreement?: EconomicAgreement;
  server?: ServerEconomicsFacts;
  accepted?: AcceptedAgreementHashes;
}

function world(
  o: WorldOpts = {},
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
  const agreement = o.agreement ?? structuredClone(fixture.agreement);
  const server = o.server ?? serverFacts(fixture.agreement);
  const accepted = o.accepted ?? null;
  const store = new ReservationStoreStandIn();
  store.issue(fixture.reservation);
  const calls = { encoder: 0, consume: 0 };
  const seam: SeamDeps = {
    revalidation: {
      loadCapabilities: (ids) => fixture.liveCaps.filter((c) => ids.includes(c.id)),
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
    now: () => fixture.agreement.asOf + 60,
    economics: {
      unitGross: () => economics.agreementUnitGross(agreement),
      splitNet: economics.netSplitterFor({ agreement, accepted, server }),
    },
  };
  const deps: AgentPlanRouteDeps = {
    revalidation: seam.revalidation,
    accept: {
      seam,
      encodeDeal: (plan) => {
        calls.encoder += 1;
        return standInEncoder(plan);
      },
      consumeReservation: (...args) => {
        calls.consume += 1;
        return store.consume(...args);
      },
    },
  };
  return { store, deps, calls, reservation: fixture.reservation, submission: fixture.agentDag("USDC") };
}

async function appWith(deps?: AgentPlanRouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    const p = req.headers["x-test-principal"];
    const t = req.headers["x-test-tenant"];
    const r = req as unknown as { operatorId?: string; tenantId?: string };
    if (typeof p === "string" && p) r.operatorId = p;
    if (typeof t === "string" && t) r.tenantId = t;
  });
  await app.register(agentPlanRoutes, deps ? { deps: () => deps } : {});
  await app.ready();
  return app;
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function appFor(w: ReturnType<typeof world>): Promise<FastifyInstance> {
  const app = await appWith(w.deps);
  apps.push(app);
  return app;
}

const accept = (app: FastifyInstance, payload: ExternalPlanSubmission) =>
  app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload, headers: { "x-test-principal": CTX.principal } });

/** Check monetary leaves throughout the HTTP body, including verdicts and presentation. */
function expectMoneyStrings(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (["totalObligationBaseUnits", "grossBaseUnits", "quoteBaseUnits", "baseUnits", "g", "f", "n"].includes(key)
      || (["amount", "gross", "fee", "net"].includes(key) && typeof child !== "object")) {
      expect(child).toBeTypeOf("string");
      expect(child).toMatch(/^\d+$/);
    } else if (key === "price" || key === "priceDecimal") {
      expect(child).toBeTypeOf("string");
      expect(child).toMatch(/^\d+(?:\.\d+)?$/);
    }
    expectMoneyStrings(child);
  }
}

async function expectBindingRefused(w: ReturnType<typeof world>, reason: string): Promise<void> {
  const app = await appFor(w);
  const res = await accept(app, w.submission);
  expect(res.statusCode).toBe(422);
  const body = res.json();
  expect(body.refusal).toEqual({ stage: "compile", violations: [{ code: "economics-refused", reason }] });
  expect(w.calls).toEqual({ encoder: 0, consume: 0 });
  expect(w.store.state(w.reservation.reservationId)).toBe("issued");
  expect(w.store.sealed(w.reservation.reservationId)).toBeUndefined();
  expect(body.sealed).toBeUndefined();
  expect(body.plan).toBeUndefined();
  expect(body.presentation.state).toBe("refused");
  expectMoneyStrings(body);
}

describe("POST /api/settlement/agent-plans/accept with the real economics binding", () => {
  it("seals unchanged print-and-mail with accepted hashes and exact payouts, then refuses a second accept", async () => {
    const w = world({ accepted: ACCEPTED });
    const app = await appFor(w);
    const res = await accept(app, w.submission);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.plan).toMatchObject({ ...ACCEPTED, totalObligationBaseUnits: "22000000" });
    expect(body.plan.nodeToUnit.map((b: { nodeId: string }) => b.nodeId)).toEqual(["a-print", "b-mail"]);
    const [printBinding, mailBinding] = body.plan.nodeToUnit;
    const print = body.plan.jobs[printBinding.jobIndex].units[printBinding.milestoneIndex];
    const mail = body.plan.jobs[mailBinding.jobIndex].units[mailBinding.milestoneIndex];
    expect({ g: print.g, f: print.f, n: print.n }).toEqual({ g: "14000000", f: "329000", n: "13671000" });
    expect({ g: mail.g, f: mail.f, n: mail.n }).toEqual({ g: "8000000", f: "188000", n: "7812000" });
    // The free kit adds no royalty: these are the print unit's ONLY payouts.
    expect(print.payouts).toEqual([
      { recipient: ORBIT, amount: "1671000" },
      { recipient: OP_PRINT, amount: "12000000" },
    ]);
    expect(mail.payouts).toEqual([
      { recipient: ORBIT, amount: "1882000" },
      { recipient: INVENTOR, amount: "250000" },
      { recipient: OP_MAIL, amount: "680000" },
      { recipient: OP_MAIL, amount: "5000000" },
    ]);
    expectMoneyStrings(body);
    expect(w.calls).toEqual({ encoder: 1, consume: 1 });
    expect(body.sealed).toEqual({ reservationId: w.reservation.reservationId, acceptedDealDigest: body.plan.acceptedDealDigest });
    expect(w.store.state(w.reservation.reservationId)).toBe("consumed");
    expect(w.store.sealed(w.reservation.reservationId)).toBe(body.sealed.acceptedDealDigest);
    expect(body.presentation.state).toBe("sealed");
    expect(body.presentation.deal).toMatchObject({ sealed: true, acceptedDealDigest: body.sealed.acceptedDealDigest });

    const again = await accept(app, w.submission);
    expect(again.statusCode).toBe(409);
    expect(again.json().refusal).toEqual({ stage: "reservation", reason: "not-issued" });
    expect(w.calls).toEqual({ encoder: 1, consume: 1 });
    expect(w.store.sealed(w.reservation.reservationId)).toBe(body.sealed.acceptedDealDigest);
    expectMoneyStrings(again.json());
  });

  it("refuses an inventor payTo swapped while the registry stays unchanged before encoding or consuming", async () => {
    const agreement = structuredClone(AGREEMENT);
    agreement.parties.find((p) => p.partyId === "inventor")!.payTo = ORBIT;
    // As in the seam test, acceptance happens now so this exercises the registry check.
    await expectBindingRefused(world({ agreement }), "economics:PARTY_MISMATCH:inventor");
  });

  it("refuses server currency facts changed to USDT before encoding or consuming", async () => {
    const server = serverFacts();
    server.currency = { code: "USDT", decimals: 6 };
    await expectBindingRefused(world({ server, accepted: ACCEPTED }), "economics:CURRENCY_MISMATCH");
  });

  it("refuses server time past the agreement age window before encoding or consuming", async () => {
    const server = serverFacts();
    server.now = AGREEMENT.asOf + 86_400 + 1;
    await expectBindingRefused(world({ server, accepted: ACCEPTED }), `economics:AS_OF_OUT_OF_WINDOW:${AGREEMENT.asOf}`);
  });

  it("refuses v1 when an IP anchor names the registry's v2 license before encoding or consuming", async () => {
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
    await expectBindingRefused(world({ server, accepted: ACCEPTED }), "economics:LICENSE_NOT_CURRENT:lic-address-verify@1");
  });

  it("seals unchanged lab-assay with accepted hashes and each nested contributor's exact payout", async () => {
    const fixture = labFixture();
    const compiled = economics.compileEconomics(fixture.agreement);
    if (!compiled.ok) throw new Error("the lab-assay agreement must compile");
    const accepted: AcceptedAgreementHashes = {
      agreementHash: compiled.agreementHash,
      economicTermsHash: compiled.economicTermsHash,
      rightsTermsHash: compiled.rightsTermsHash,
    };
    const w = world({ accepted }, fixture);
    const app = await appFor(w);
    const res = await accept(app, w.submission);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.plan).toMatchObject({ ...accepted, totalObligationBaseUnits: "400000000" });
    expect(body.plan.jobs).toHaveLength(1);
    expect(body.plan.jobs[0].payer).toBe(payTo("client", fixture.agreement));
    expect(body.plan.jobs[0].units).toHaveLength(1);
    const unit = body.plan.jobs[0].units[0];
    expect({ g: unit.g, f: unit.f, n: unit.n }).toEqual({ g: "400000000", f: "9400000", n: "390600000" });
    // The model license's $15 minimum is split 7000/1800/1200; the protocol clause also pays.
    expect(unit.payouts).toHaveLength(6);
    expect(unit.payouts).toEqual(expect.arrayContaining([
      { recipient: payTo("model-author", fixture.agreement), amount: "10500000" },
      { recipient: payTo("dataset-a", fixture.agreement), amount: "2700000" },
      { recipient: payTo("dataset-b", fixture.agreement), amount: "1800000" },
      { recipient: payTo("lab", fixture.agreement), amount: "320000000" },
      { recipient: payTo("lab", fixture.agreement), amount: "53647000" },
      { recipient: payTo("protocol-author", fixture.agreement), amount: "1953000" },
    ]));
    expectMoneyStrings(body);
    expect(w.calls).toEqual({ encoder: 1, consume: 1 });
    expect(body.sealed).toEqual({ reservationId: fixture.reservation.reservationId, acceptedDealDigest: body.plan.acceptedDealDigest });
    expect(w.store.state(fixture.reservation.reservationId)).toBe("consumed");
    expect(w.store.sealed(fixture.reservation.reservationId)).toBe(body.sealed.acceptedDealDigest);
    expect(body.presentation.state).toBe("sealed");
  });

  it("refuses a nested dataset payout swapped to the lab before encoding or consuming", async () => {
    const fixture = labFixture();
    const agreement = structuredClone(fixture.agreement);
    agreement.parties.find((p) => p.partyId === "dataset-b")!.payTo = payTo("lab", fixture.agreement);
    await expectBindingRefused(world({ agreement }, fixture), "economics:PARTY_MISMATCH:dataset-b");
  });
});
