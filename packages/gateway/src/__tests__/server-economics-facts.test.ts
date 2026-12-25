/**
 * Server-only facts, the real economics binding and the real accept seam. Registries, live rows
 * and the reservation store are in-memory stand-ins; no request changes their stored copies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptedDealDigest,
  canonicalize,
  computeScheduleHash,
  economics,
  SETTLEMENT_TOKEN_DECIMALS,
  type Address,
  type CompiledAcceptedPlan,
  type EvidenceRequirement,
  type RateSchedule,
} from "@pcc/spec";
import type { EconomicAgreement, IpAnchor } from "@pcc/spec/economics";
import { closeStore, getRepos, initStore } from "../db.js";
import {
  ECONOMICS_FACTS_REFUSAL_CODES,
  configuredProtocolFee,
  economicsBindingFor,
  ownedJson,
  productionEconomicsFactsSources,
  sealedSchedules,
  serverEconomicsFacts,
  type EconomicsFactsSources,
  type PlanNodeRef,
} from "../services/server-economics-facts.js";
import {
  acceptExternalPlan,
  planIdForReservation,
  type ExternalPlanSubmission,
  type ReservationRecord,
  type SeamDeps,
} from "../services/external-plan-seam.js";
import type { LiveCapability, LiveKernel } from "../services/plan-snapshot-revalidation.js";

const TREASURY = "0xfee0000000000000000000000000000000000fee";
const TOKEN = "0x00000000000000000000000000000000000e5c0f";
const FACTORY = "0x00000000000000000000000000000000000fac70";
const ZERO = "0x0000000000000000000000000000000000000000";
const AS_OF = economics.examplePrintAndMail().asOf;
const NOW = AS_OF + 60;
const SERVER = { currency: "USDC", now: NOW };
const ACCEPT_NOW = { ...SERVER, acceptance: { kind: "payer-accepts-now" as const } };
const ENV = { PCC_PROTOCOL_FEE_BPS: "235", PCC_PROTOCOL_FEE_RECIPIENT: TREASURY, PCC_FORBIDDEN_RECIPIENTS: `${TOKEN},${FACTORY}` };
const NODES: PlanNodeRef[] = [
  { nodeId: "a-print", capabilityId: "cap-print" },
  { nodeId: "b-mail", capabilityId: "cap-mail" },
];
const CTX = { principal: "agent:buyer-1" };

const codes = (r: { ok: boolean; refusals?: Array<{ code: string }> }) => (r.ok ? "ok" : r.refusals!.map((x) => x.code));
const submissionJson = (agreement: unknown, nodes: unknown = NODES) => JSON.stringify({ agreement, nodes });
const today = (env: NodeJS.ProcessEnv = { ...ENV }): EconomicsFactsSources => ({ ...productionEconomicsFactsSources(), env });

function payTo(agreement: EconomicAgreement, partyId: string): Address {
  const address = agreement.parties.find((p) => p.partyId === partyId)?.payTo;
  if (!address) throw new Error(`fixture party has no payout address: ${partyId}`);
  return address as Address;
}

/** Independent registry copies and plan facts, captured before any caller mutation. */
function honest(agreement: EconomicAgreement, over: Partial<EconomicsFactsSources> = {}): EconomicsFactsSources {
  const snapshot = structuredClone(agreement);
  const licenses = new Map(snapshot.licenses.map((l) => [`${l.licenseId}@${l.version}`, l] as const));
  const parties = new Map(snapshot.parties.flatMap((p) => p.payTo === null ? [] : [[p.partyId, p.payTo] as const]));
  return {
    env: { ...ENV },
    sealedSchedules,
    licenseRegistry: (id, version) => structuredClone(licenses.get(`${id}@${version}`)) ?? null,
    partyRegistry: (id) => parties.get(id) ?? null,
    intendedUse: () => structuredClone(snapshot.use),
    unitFacts: (nodes) => Object.fromEntries(nodes.map((n) => {
      const unit = snapshot.units.find((u) => u.unitRef === n.nodeId);
      return [n.nodeId, { components: structuredClone(unit?.components ?? []), measures: structuredClone(unit?.measures ?? []) }];
    })),
    ipAnchorOf: null,
    ...over,
  };
}

function publish(schedule: RateSchedule): void {
  getRepos().contributors.publishSchedule({
    scheduleHash: schedule.scheduleHash,
    version: schedule.version,
    segmentsJson: canonicalize(schedule.segments),
    notes: schedule.notes ?? null,
    publishedBy: "0x00000000000000000000000000000000009a1a03",
    publishedAt: schedule.publishedAt,
  });
}

function sealed(segments: RateSchedule["segments"]): RateSchedule {
  const body = { version: 1, segments, publishedAt: "2026-06-01T00:00:00Z" };
  return { ...body, scheduleHash: computeScheduleHash(body) };
}

function pinnedTo(schedule: RateSchedule): EconomicAgreement {
  const agreement = economics.exampleSparePrinter();
  agreement.licenses[0]!.requires.payments[0]!.rule = { kind: "percent_by_schedule", scheduleHash: schedule.scheduleHash, of: "gross", min: null, max: null };
  const royalty = agreement.clauses.find((c) => c.clauseId === "kit-royalty")!;
  if (royalty.rule.kind !== "percent" || royalty.rule.rateSource === null) throw new Error("fixture");
  royalty.rule.rateSource.scheduleHash = schedule.scheduleHash;
  return agreement;
}

/** The same consume protocol exercised by the accept seam's existing economics tests. */
class ReservationStoreStandIn {
  private rows = new Map<string, ReservationRecord & { sealedDigest?: string }>();
  consumeCalls = 0;
  consumedCount = 0;
  issue(reservation: ReservationRecord): void {
    this.rows.set(reservation.reservationId, { ...reservation });
  }
  load = (id: string): ReservationRecord | null => {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  };
  sealed(id: string): string | undefined {
    return this.rows.get(id)?.sealedDigest;
  }
  consume(id: string, principal: string, plan: CompiledAcceptedPlan, now: number): { ok: true } | { ok: false; reason: string } {
    this.consumeCalls += 1;
    const row = this.rows.get(id);
    if (!row) return { ok: false, reason: "not-found" };
    if (row.principal !== principal) return { ok: false, reason: "wrong-principal" };
    if (row.state !== "issued") return { ok: false, reason: "not-issued" };
    if (row.expiresAt <= now) return { ok: false, reason: "expired" };
    if (plan.planId !== planIdForReservation(id) || plan.reservationId !== id || plan.requestId !== row.requestId || plan.currency !== row.currency) return { ok: false, reason: "wrong-binding" };
    if (plan.jobs.some((j) => j.payer.toLowerCase() !== row.payer.toLowerCase())) return { ok: false, reason: "wrong-payer" };
    const total = plan.jobs.reduce((sum, job) => sum + job.units.reduce((s, unit) => s + unit.g, 0n), 0n);
    if (total !== plan.totalObligationBaseUnits || total > row.maxAmountBaseUnits) return { ok: false, reason: "wrong-obligation" };
    const { acceptedDealDigest: digest, ...rest } = plan;
    if (acceptedDealDigest(rest) !== digest) return { ok: false, reason: "digest-mismatch" };
    row.state = "consumed";
    row.sealedDigest = digest;
    this.consumedCount += 1;
    return { ok: true };
  }
}

/** In-memory live capabilities and evidence requirements reused from the accept seam fixtures. */
function world(agreement: EconomicAgreement, store: ReservationStoreStandIn) {
  const assay = agreement.units.some((u) => u.unitRef === "assay");
  const items = assay
    ? [{ nodeId: "assay", capabilityId: "cap-assay", kernelId: "k-lab", type: "hplc-assay", operator: payTo(agreement, "lab"), price: "320.00" }]
    : [
      { nodeId: "a-print", capabilityId: "cap-print", kernelId: "k-print", type: "document-print-and-mail", operator: payTo(agreement, "printshop"), price: "12.00" },
      { nodeId: "b-mail", capabilityId: "cap-mail", kernelId: "k-mail", type: "mail.drop", operator: payTo(agreement, "courier"), price: "5.68" },
    ];
  const caps: LiveCapability[] = items.map((i) => ({ id: i.capabilityId, type: i.type, kernelId: i.kernelId, pricing: { currency: "USDC", baseCost: i.price, minimum: i.price }, assuranceTiers: [0], tenantId: null }));
  const kernels: LiveKernel[] = items.map((i) => ({ id: i.kernelId, operatorAddress: i.operator, status: "online" }));
  const evidence: EvidenceRequirement[] = [{ requirementId: "work.declared", evidenceTypeId: "decl.self_attested", tier: 0 }];
  const reservation: ReservationRecord = {
    reservationId: "resv-1", principal: CTX.principal, requestId: "req-42", currency: "USDC",
    maxAmountBaseUnits: 500_000_000n, expiresAt: NOW + 3600, state: "issued", payer: payTo(agreement, agreement.payer),
  };
  store.issue(reservation);
  const deps: Omit<SeamDeps, "economics"> = {
    revalidation: {
      loadCapabilities: (ids) => caps.filter((c) => ids.includes(c.id)),
      loadKernels: (ids) => kernels.filter((k) => ids.includes(k.id)),
      csdForType: (type) => type,
    },
    resolveProgram: () => null,
    assertProgramForTier: () => ({ ok: true }),
    evidenceFor: () => evidence,
    loadReservation: store.load,
    policy: { feeBps: 235, feeRecipient: TREASURY as Address, reclaimAfterSec: 7 * 24 * 3600 },
    now: () => NOW,
  };
  const submission: ExternalPlanSubmission = {
    requestId: reservation.requestId, reservationId: reservation.reservationId,
    nodes: items.map((i) => ({ nodeId: i.nodeId, capabilityId: i.capabilityId, kernelId: i.kernelId, operator: i.operator, price: i.price, currency: "USDC", tierKey: "tier0" })),
    edges: assay ? [] : [{ from: "a-print", to: "b-mail" }],
  };
  return { deps, submission, reservation, nodes: items.map(({ nodeId, capabilityId }) => ({ nodeId, capabilityId })) };
}

/** Route ordering: resolve, bind, compile, and only then consume a successful plan. */
function runExternalPlanAccept(
  agreement: EconomicAgreement,
  sources = honest(agreement),
  server: Parameters<typeof economicsBindingFor>[1] = ACCEPT_NOW,
) {
  const store = new ReservationStoreStandIn();
  const { deps, submission, reservation, nodes } = world(agreement, store);
  const bound = economicsBindingFor(submissionJson(agreement, nodes), server, sources);
  const result = bound.ok ? acceptExternalPlan(submission, CTX, { ...deps, economics: bound.binding }) : null;
  const consumeResult = result?.ok ? store.consume(reservation.reservationId, CTX.principal, result.plan, NOW) : null;
  return { bound, result, store, reservation, consumeResult };
}

function expectUnconsumed(outcome: ReturnType<typeof runExternalPlanAccept>): void {
  expect(outcome.consumeResult).toBeNull();
  expect(outcome.store.consumeCalls).toBe(0);
  expect(outcome.store.consumedCount).toBe(0);
  expect(outcome.store.load(outcome.reservation.reservationId)?.state).toBe("issued");
  expect(outcome.store.sealed(outcome.reservation.reservationId)).toBeUndefined();
}

function expectBindingRefused(outcome: ReturnType<typeof runExternalPlanAccept>, reason: string): void {
  expect(outcome.bound.ok).toBe(true);
  expect(outcome.result?.ok).toBe(false);
  if (!outcome.result || outcome.result.ok) throw new Error("expected the accept seam to refuse");
  expect(outcome.result.refusal).toEqual({ stage: "compile", violations: [{ code: "economics-refused", reason: `economics:${reason}` }] });
  expectUnconsumed(outcome);
}

let savedDbPath: string | undefined;
beforeEach(() => {
  savedDbPath = process.env.PCC_DB_PATH;
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: false });
});
afterEach(() => {
  vi.restoreAllMocks();
  closeStore();
  if (savedDbPath === undefined) delete process.env.PCC_DB_PATH;
  else process.env.PCC_DB_PATH = savedDbPath;
});

describe("production facts refuse unavailable sources by name", () => {
  it("supplies only environment configuration and sealed schedules", () => {
    const sources = productionEconomicsFactsSources();
    expect(sources.env).toBe(process.env);
    expect(sources.sealedSchedules).toBe(sealedSchedules);
    expect([sources.licenseRegistry, sources.partyRegistry, sources.intendedUse, sources.unitFacts, sources.ipAnchorOf]).toEqual([null, null, null, null, null]);
  });

  it("names every unavailable required source, without returning a binding", () => {
    const expected = ["LICENSE_REGISTRY_UNAVAILABLE", "PARTY_REGISTRY_UNAVAILABLE", "INTENDED_USE_UNAVAILABLE", "UNIT_FACTS_UNAVAILABLE"];
    const agreement = economics.examplePrintAndMail();
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, today()))).toEqual(expected);
    const outcome = runExternalPlanAccept(agreement, today());
    expect(codes(outcome.bound)).toEqual(expected);
    expect(outcome.bound).not.toHaveProperty("binding");
    expectUnconsumed(outcome);
  });

  it("does not replace an absent license registry with an empty list", () => {
    const agreement = economics.examplePrintAndMail();
    agreement.licenses = [];
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, today()))).toEqual(["LICENSE_REGISTRY_UNAVAILABLE", "PARTY_REGISTRY_UNAVAILABLE", "INTENDED_USE_UNAVAILABLE", "UNIT_FACTS_UNAVAILABLE"]);
  });

  it("has a closed refusal vocabulary", () => {
    expect(new Set(ECONOMICS_FACTS_REFUSAL_CODES).size).toBe(ECONOMICS_FACTS_REFUSAL_CODES.length);
    const result = serverEconomicsFacts("{}", { currency: "EURC", now: -1 }, today({}));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    for (const refusal of result.refusals) expect(ECONOMICS_FACTS_REFUSAL_CODES).toContain(refusal.code);
  });
});

describe("each fact comes from server wiring", () => {
  it("uses configured fee, server currency and clock, and independent registry and plan copies", () => {
    const agreement = economics.examplePrintAndMail();
    const sources = honest(agreement);
    agreement.fee.feeBps = 10;
    agreement.currency.decimals = 18;
    agreement.asOf = 0;
    const result = serverEconomicsFacts(submissionJson(agreement), SERVER, sources);
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect(result.facts).toMatchObject({ feeBps: 235, feeRecipient: TREASURY, currency: { code: "USDC", decimals: SETTLEMENT_TOKEN_DECIMALS.USDC }, now: NOW, schedules: [] });
    expect(result.facts.forbiddenRecipients).toEqual([TOKEN, FACTORY]);
    expect(result.facts.licenses.map((l) => `${l.licenseId}@${l.version}`)).toEqual(["lic-address-verify@1", "lic-laser-print-kit@1", "lic-letter-mail@3"]);
    expect(result.facts.parties.map((p) => p.partyId)).toEqual(["buyer", "courier", "inventor", "orbit", "printshop"]);
    expect(Object.keys(result.facts.unitFacts)).toEqual(["a-print", "b-mail"]);
    for (const key of ["maxAgreementAgeSeconds", "rateFacts", "authorityFloor", "ipAnchors"]) expect(result.facts).not.toHaveProperty(key);
  });

  it("uses the zero address for a configured zero fee", () => {
    const agreement = economics.examplePrintAndMail();
    const result = serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { env: { ...ENV, PCC_PROTOCOL_FEE_BPS: "0" } }));
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect([result.facts.feeBps, result.facts.feeRecipient]).toEqual([0, ZERO]);
  });

  it("refuses unsupported server currency and returns no binding", () => {
    const agreement = economics.examplePrintAndMail();
    for (const currency of ["EURC", "USDT", "usdc", "", "toString", "__proto__", "constructor"]) {
      const server = { ...ACCEPT_NOW, currency };
      expect(codes(serverEconomicsFacts(submissionJson(agreement), server, honest(agreement)))).toContain("CURRENCY_NOT_SUPPORTED");
      const result = economicsBindingFor(submissionJson(agreement), server, honest(agreement));
      expect(result.ok).toBe(false);
      expect(codes(result)).toContain("CURRENCY_NOT_SUPPORTED");
      expect(result).not.toHaveProperty("binding");
    }
  });

  it("refuses a clock that is not safe whole unix seconds", () => {
    const agreement = economics.examplePrintAndMail();
    for (const now of [1.5, -1, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1900000000", null]) {
      expect(codes(serverEconomicsFacts(submissionJson(agreement), { ...SERVER, now: now as number }, honest(agreement)))).toEqual(["CLOCK_INVALID"]);
    }
  });

  it("refuses each absent registry independently", () => {
    const agreement = economics.examplePrintAndMail();
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { licenseRegistry: null })))).toEqual(["LICENSE_REGISTRY_UNAVAILABLE"]);
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { partyRegistry: null })))).toEqual(["PARTY_REGISTRY_UNAVAILABLE"]);
  });

  it("refuses license and party records the registry does not hold", () => {
    const agreement = economics.examplePrintAndMail();
    expectBindingRefused(runExternalPlanAccept(agreement, honest(agreement, { licenseRegistry: () => null })), "LICENSE_NOT_REGISTERED:lic-laser-print-kit@1");
    expectBindingRefused(runExternalPlanAccept(agreement, honest(agreement, { partyRegistry: () => null })), "PARTY_NOT_REGISTERED:courier");
  });

  it("refuses an unavailable intended use or unit facts instead of substituting defaults", () => {
    const agreement = economics.examplePrintAndMail();
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { intendedUse: () => null })))).toEqual(["INTENDED_USE_UNAVAILABLE"]);
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { unitFacts: () => null })))).toEqual(["UNIT_FACTS_UNAVAILABLE"]);
  });

  it("looks up license distribution parties from the registry's copy", () => {
    const agreement = economics.examplePrintAndMail();
    const sources = honest(agreement);
    const asked: string[] = [];
    const registry = sources.partyRegistry!;
    const license = agreement.licenses.find((l) => l.licenseId === "lic-address-verify")!;
    license.requires.payments[0]!.payee = { distribution: [{ party: "unregistered-injection", weight: 1, role: null, subject: null }] };
    const result = serverEconomicsFacts(submissionJson(agreement), SERVER, { ...sources, partyRegistry: (id) => (asked.push(id), registry(id)) });
    expect(result.ok).toBe(true);
    expect(asked).not.toContain("unregistered-injection");
  });
});

describe("binding refusals happen before any reservation consume", () => {
  it("refuses a payout address swapped away from the party registry", () => {
    const agreement = economics.examplePrintAndMail();
    const sources = honest(agreement);
    agreement.parties.find((p) => p.partyId === "inventor")!.payTo = payTo(agreement, "orbit");
    expectBindingRefused(runExternalPlanAccept(agreement, sources), "PARTY_MISMATCH:inventor");
  });

  it("loads a newer anchored license and refuses the stale cited version", () => {
    const agreement = economics.examplePrintAndMail();
    const sources = honest(agreement);
    const registry = sources.licenseRegistry!;
    const old = agreement.licenses.find((l) => l.licenseId === "lic-address-verify")!;
    const current = { ...structuredClone(old), version: 2 };
    const anchor: IpAnchor = {
      subject: old.subject, licenseId: current.licenseId, version: current.version,
      termsHash: economics.licenseTermsHash(current),
      nft: { chainId: 84532, contract: payTo(agreement, "printshop"), tokenId: "7" },
      payTo: payTo(agreement, "inventor"),
    };
    const licenseRegistry = vi.fn((id: string, version: number) => id === current.licenseId && version === current.version ? structuredClone(current) : registry(id, version));
    const resolved = { ...sources, licenseRegistry, ipAnchorOf: (subject: string) => subject === old.subject ? anchor : null };
    const facts = serverEconomicsFacts(submissionJson(agreement), SERVER, resolved);
    if (!facts.ok) throw new Error(JSON.stringify(facts.refusals));
    expect(facts.facts.ipAnchors).toEqual([anchor]);
    expect(facts.facts.licenses).toContainEqual(current);
    expect(licenseRegistry).toHaveBeenCalledWith(current.licenseId, current.version);
    expectBindingRefused(runExternalPlanAccept(agreement, resolved), "LICENSE_NOT_CURRENT:lic-address-verify@1");
  });

  it("keeps a registry-anchored license refused without an anchor source", () => {
    const agreement = economics.examplePrintAndMail();
    agreement.licenses.find((l) => l.licenseId === "lic-address-verify")!.authority = "registry-anchored";
    expectBindingRefused(runExternalPlanAccept(agreement, honest(agreement, { ipAnchorOf: null })), "LICENSE_UNANCHORED:lic-address-verify@1");
  });

  it("resolves a free grant, binds it, and adds no contributor payment to the exact operator split", () => {
    const agreement = economics.examplePrintAndMail();
    expect(agreement.licenses.find((l) => l.licenseId === "lic-laser-print-kit")!.requires.payments).toEqual([]);
    const outcome = runExternalPlanAccept(agreement);
    if (!outcome.result?.ok) throw new Error("expected the print-and-mail agreement to bind");
    const plan = outcome.result.plan;
    const printBinding = plan.nodeToUnit.find((b) => b.nodeId === "a-print")!;
    const print = plan.jobs[printBinding.jobIndex]!.units[printBinding.milestoneIndex]!;
    expect({ g: print.g, f: print.f, n: print.n }).toEqual({ g: 14_000_000n, f: 329_000n, n: 13_671_000n });
    expect(print.payouts).toEqual([
      { recipient: payTo(agreement, "orbit"), amount: 1_671_000n },
      { recipient: payTo(agreement, "printshop"), amount: 12_000_000n },
    ]);
    expect(outcome.consumeResult).toEqual({ ok: true });
    expect(outcome.store.consumeCalls).toBe(1);
    expect(outcome.store.sealed(outcome.reservation.reservationId)).toBe(plan.acceptedDealDigest);
  });

  it("pays nested lab-assay contributors exactly in integer base units", () => {
    const agreement = economics.exampleLabAssay();
    const outcome = runExternalPlanAccept(agreement);
    if (!outcome.result?.ok) throw new Error("expected the assay agreement to bind");
    const unit = outcome.result.plan.jobs[0]!.units[0]!;
    expect({ g: unit.g, f: unit.f, n: unit.n }).toEqual({ g: 400_000_000n, f: 9_400_000n, n: 390_600_000n });
    expect(unit.payouts).toHaveLength(6);
    expect(unit.payouts).toEqual(expect.arrayContaining([
      { recipient: payTo(agreement, "model-author"), amount: 10_500_000n },
      { recipient: payTo(agreement, "dataset-a"), amount: 2_700_000n },
      { recipient: payTo(agreement, "dataset-b"), amount: 1_800_000n },
      { recipient: payTo(agreement, "lab"), amount: 320_000_000n },
      { recipient: payTo(agreement, "lab"), amount: 53_647_000n },
      { recipient: payTo(agreement, "protocol-author"), amount: 1_953_000n },
    ]));
    expect(unit.payouts.reduce((sum, payout) => sum + payout.amount, 0n)).toBe(unit.n);
    expect(outcome.consumeResult).toEqual({ ok: true });
    expect(outcome.store.consumeCalls).toBe(1);
  });

  it("refuses a nested contributor's swapped payout address", () => {
    const agreement = economics.exampleLabAssay();
    const sources = honest(agreement);
    agreement.parties.find((p) => p.partyId === "dataset-b")!.payTo = payTo(agreement, "lab");
    expectBindingRefused(runExternalPlanAccept(agreement, sources), "PARTY_MISMATCH:dataset-b");
  });

  it("refuses fee drift between configuration and the agreement", () => {
    const agreement = economics.examplePrintAndMail();
    expectBindingRefused(runExternalPlanAccept(agreement, honest(agreement, { env: { ...ENV, PCC_PROTOCOL_FEE_BPS: "100" } })), "FEE_MISMATCH");
  });

  it("captures a single owned agreement for lookup and binding", () => {
    const agreement = economics.examplePrintAndMail();
    const bound = economicsBindingFor(submissionJson(agreement), ACCEPT_NOW, honest(agreement));
    if (!bound.ok) throw new Error(JSON.stringify(bound.refusals));
    agreement.units[0]!.gross = "99000000";
    agreement.parties.find((p) => p.partyId === "inventor")!.payTo = ZERO;
    expect(bound.binding.unitGross()).toEqual({ ok: true, gross: { "a-print": 14_000_000n, "b-mail": 8_000_000n } });
    const store = new ReservationStoreStandIn();
    const { deps, submission } = world(economics.examplePrintAndMail(), store);
    expect(acceptExternalPlan(submission, CTX, { ...deps, economics: bound.binding }).ok).toBe(true);
  });

  it("keeps source answers and returned facts from changing an existing binding", () => {
    const agreement = economics.examplePrintAndMail();
    const licenses = structuredClone(agreement.licenses);
    const intendedUse = structuredClone(agreement.use);
    const unitFacts = Object.fromEntries(agreement.units.map((unit) => [unit.unitRef, { components: structuredClone(unit.components), measures: structuredClone(unit.measures) }]));
    const sources = honest(agreement, {
      licenseRegistry: (id, version) => licenses.find((l) => l.licenseId === id && l.version === version) ?? null,
      intendedUse: () => intendedUse,
      unitFacts: () => unitFacts,
    });
    const bound = economicsBindingFor(submissionJson(agreement), ACCEPT_NOW, sources);
    if (!bound.ok) throw new Error(JSON.stringify(bound.refusals));
    licenses[0]!.authority = "self-asserted";
    intendedUse.resell = false;
    unitFacts["a-print"]!.components = [];
    expect(bound.facts.licenses[1]!.authority).toBe("counterparty-accepted");
    expect(bound.facts.intendedUse.resell).toBe(true);
    expect(bound.facts.unitFacts["a-print"]!.components).toHaveLength(1);
    bound.facts.feeBps = 100;
    (bound.facts.parties[0] as { payTo: string }).payTo = ZERO;
    const store = new ReservationStoreStandIn();
    const { deps, submission } = world(agreement, store);
    expect(acceptExternalPlan(submission, CTX, { ...deps, economics: bound.binding }).ok).toBe(true);
  });

  it("preserves exact integer amounts above Number.MAX_SAFE_INTEGER", () => {
    const agreement = economics.examplePrintAndMail();
    const gross = 9_007_199_254_740_993n;
    agreement.units[0]!.gross = gross.toString();
    const bound = economicsBindingFor(submissionJson(agreement), ACCEPT_NOW, honest(agreement));
    if (!bound.ok) throw new Error(JSON.stringify(bound.refusals));
    const units = agreement.units.map((unit) => {
      const print = unit.unitRef === "a-print";
      const g = BigInt(unit.gross);
      const f = g * 235n / 10_000n;
      const operator = payTo(agreement, print ? "printshop" : "courier");
      return { nodeId: unit.unitRef, operator, payoutAddress: operator, quote: print ? 12_000_000n : 5_680_000n, g, f, n: g - f };
    });
    expect(bound.binding.unitGross()).toEqual({ ok: true, gross: { "a-print": gross, "b-mail": 8_000_000n } });
    const result = bound.binding.splitNet(units);
    if (!result.ok) throw new Error(result.code);
    const print = result.units.find((unit) => unit.unitRef === "a-print")!;
    expect(print.gross).toBe(gross.toString());
    expect(print.fee).toBe((gross * 235n / 10_000n).toString());
    expect(print.payouts).toEqual([
      { recipient: payTo(agreement, "orbit"), amount: (gross - gross * 235n / 10_000n - 12_000_000n).toString() },
      { recipient: payTo(agreement, "printshop"), amount: "12000000" },
    ]);
  });
});

describe("submission admission and trusted acceptance", () => {
  const agreement = economics.examplePrintAndMail();
  const unreadable = ["AGREEMENT_UNREADABLE", "PLAN_INVALID"];
  const admission = (input: unknown) => [
    serverEconomicsFacts(input, SERVER, honest(agreement)),
    economicsBindingFor(input, ACCEPT_NOW, honest(agreement)),
  ];

  it("refuses extra top-level keys, including server-looking authority fields", () => {
    for (const extra of [{ currency: "USDC" }, { now: NOW }, { accepted: null }, { acceptance: { kind: "payer-accepts-now" } }, { extra: 1 }]) {
      for (const result of admission(JSON.stringify({ agreement, nodes: NODES, ...extra }))) expect(codes(result)).toEqual(unreadable);
    }
  });

  it("refuses all non-string values unread, without getters, coercion or proxy traps", () => {
    const reads = vi.fn(() => { throw new Error("must stay unread"); });
    const proxy = new Proxy({}, { ownKeys: reads, get: reads, getPrototypeOf: reads });
    const boxed = new String(submissionJson(agreement));
    Object.defineProperty(boxed, "toString", { get: reads });
    const getter = Object.defineProperty({}, "agreement", { get: reads });
    for (const input of [proxy, boxed, getter, { agreement, nodes: NODES }, [], null, undefined, 42, true, 1n, Symbol("input"), () => "{}"])
      for (const result of admission(input)) expect(codes(result)).toEqual(unreadable);
    expect(reads).not.toHaveBeenCalled();
  });

  it("refuses invalid JSON and top-level values other than objects", () => {
    for (const input of ["", "{", '{"agreement":}', "undefined", "null", "[]", "42", '"agreement"'])
      for (const result of admission(input)) expect(codes(result)).toEqual(unreadable);
  });

  it("enforces the 1 MiB UTF-8 limit before parsing and accepts its exact boundary", () => {
    const cap = 1_048_576;
    const json = submissionJson(agreement);
    const exact = json + " ".repeat(cap - Buffer.byteLength(json));
    expect(serverEconomicsFacts(exact, SERVER, honest(agreement)).ok).toBe(true);
    const parse = vi.spyOn(JSON, "parse");
    for (const input of [exact + " ", "é".repeat(cap / 2 + 1)])
      for (const result of admission(input)) expect(codes(result)).toEqual(unreadable);
    expect(parse).not.toHaveBeenCalled();
  });

  it("parses JSON text with no reviver", () => {
    const parse = vi.spyOn(JSON, "parse");
    expect(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement)).ok).toBe(true);
    expect(parse).toHaveBeenCalled();
    for (const args of parse.mock.calls) expect(args).toHaveLength(1);
  });

  it("refuses invalid plans without consulting plan sources", () => {
    const asked = vi.fn(() => null);
    const sources = honest(agreement, { intendedUse: asked, unitFacts: asked });
    const tooMany = Array.from({ length: 1025 }, (_, i) => ({ nodeId: `n${i}`, capabilityId: "cap" }));
    for (const nodes of ["a-print", [NODES[0], NODES[0]], [{ nodeId: "a-print" }], [{ ...NODES[0], extra: 1 }], [{ nodeId: "has space", capabilityId: "cap" }], tooMany])
      expect(codes(serverEconomicsFacts(submissionJson(agreement, nodes), SERVER, sources))).toEqual(["PLAN_INVALID"]);
    expect(asked).not.toHaveBeenCalled();
  });

  it("only the explicit payer-accepts-now tag permits a new acceptance", () => {
    for (const acceptance of [undefined, null, {}, { kind: "other" }, { kind: "accepted" }, { kind: "payer-accepts-now", extra: true }]) {
      const server = { ...SERVER, ...(acceptance === undefined ? {} : { acceptance }) } as Parameters<typeof economicsBindingFor>[1];
      expectBindingRefused(runExternalPlanAccept(agreement, honest(agreement), server), "AGREEMENT_HASH_MISMATCH:SCHEMA_INVALID");
    }
    expect(runExternalPlanAccept(agreement).result?.ok).toBe(true);
  });

  it("binds strict accepted hashes and refuses a malformed accepted tag", () => {
    const compiled = economics.compileEconomics(agreement);
    if (!compiled.ok) throw new Error("fixture must compile");
    const acceptance = { kind: "accepted" as const, agreementHash: compiled.agreementHash, economicTermsHash: compiled.economicTermsHash, rightsTermsHash: compiled.rightsTermsHash };
    expect(runExternalPlanAccept(agreement, honest(agreement), { ...SERVER, acceptance }).result?.ok).toBe(true);
    for (const invalid of [{ ...acceptance, extra: true }, { ...acceptance, agreementHash: 12 }, { kind: "accepted", hashes: acceptance }])
      expectBindingRefused(runExternalPlanAccept(agreement, honest(agreement), { ...SERVER, acceptance: invalid } as never), "AGREEMENT_HASH_MISMATCH:SCHEMA_INVALID");
  });
});

describe("configuration does not substitute defaults", () => {
  const agreement = economics.examplePrintAndMail();
  const run = (env: NodeJS.ProcessEnv) => serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { env }));

  it("refuses unset or malformed fees", () => {
    const { PCC_PROTOCOL_FEE_BPS: _bps, ...noFee } = ENV;
    for (const env of [noFee, ...["", "2.35", "-1", "1001", "not-a-fee"].map((value) => ({ ...ENV, PCC_PROTOCOL_FEE_BPS: value })), { ...ENV, PCC_PROTOCOL_FEE_RECIPIENT: "" }, { ...ENV, PCC_PROTOCOL_FEE_RECIPIENT: "not-an-address" }, { ...ENV, PCC_PROTOCOL_FEE_RECIPIENT: ZERO }])
      expect(codes(run(env))).toEqual(["FEE_NOT_CONFIGURED"]);
  });

  it("keeps the shared preview fee parser's existing behavior", () => {
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "235", PCC_PROTOCOL_FEE_RECIPIENT: TREASURY })).toEqual({ feeBps: 235, feeRecipient: TREASURY });
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "0" })).toEqual({ feeBps: 0, feeRecipient: null });
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "235", PCC_PROTOCOL_FEE_RECIPIENT: ZERO })).toEqual({ feeBps: 235, feeRecipient: ZERO });
    for (const value of ["0x64", "1e2", "100"])
      expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: value, PCC_PROTOCOL_FEE_RECIPIENT: TREASURY })).toEqual({ feeBps: 100, feeRecipient: TREASURY });
  });

  it("refuses unset, empty or malformed forbidden recipients", () => {
    const { PCC_FORBIDDEN_RECIPIENTS: _forbidden, ...noForbidden } = ENV;
    expect(codes(run(noForbidden))).toEqual(["FORBIDDEN_RECIPIENTS_NOT_CONFIGURED"]);
    expect(codes(run({ ...ENV, PCC_FORBIDDEN_RECIPIENTS: " , " }))).toEqual(["FORBIDDEN_RECIPIENTS_NOT_CONFIGURED"]);
    expect(codes(run({ ...ENV, PCC_FORBIDDEN_RECIPIENTS: `${TOKEN},not-an-address` }))).toEqual(["FORBIDDEN_RECIPIENTS_INVALID"]);
    const result = run({ ...ENV, PCC_FORBIDDEN_RECIPIENTS: `${TOKEN},${TOKEN},` });
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect(result.facts.forbiddenRecipients).toEqual([TOKEN]);
  });

  it("never falls back to process.env for an injected source missing configuration", () => {
    const { env: _env, ...sources } = honest(agreement);
    expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, sources as EconomicsFactsSources))).toEqual(["FEE_NOT_CONFIGURED", "FORBIDDEN_RECIPIENTS_NOT_CONFIGURED"]);
  });
});

describe("sealed schedules come from the contributors repository", () => {
  it("returns only stored, hash-verified schedule bodies", () => {
    const agreement = economics.exampleSparePrinter();
    const before = serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement));
    if (!before.ok) throw new Error(JSON.stringify(before.refusals));
    expect(before.facts.schedules).toEqual([]);
    publish(economics.PRINTER_KIT_SCHEDULE);
    const after = serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement));
    if (!after.ok) throw new Error(JSON.stringify(after.refusals));
    expect(after.facts.schedules).toEqual([economics.PRINTER_KIT_SCHEDULE]);
  });

  it("leaves corrupt bodies out so their pins stay unverified", () => {
    const schedule = economics.PRINTER_KIT_SCHEDULE;
    publish({ ...schedule, segments: [{ kind: "constant", startTime: 0, endTime: null, bps: 400 }] });
    const agreement = economics.exampleSparePrinter();
    const result = serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement));
    if (!result.ok) throw new Error(JSON.stringify(result.refusals));
    expect(result.facts.schedules).toEqual([]);
  });

  it("refuses an unavailable schedule registry only when a schedule is named", () => {
    closeStore();
    const pinned = economics.exampleSparePrinter();
    expect(codes(serverEconomicsFacts(submissionJson(pinned), SERVER, honest(pinned)))).toEqual(["SCHEDULE_REGISTRY_UNAVAILABLE"]);
    const plain = economics.examplePrintAndMail();
    expect(serverEconomicsFacts(submissionJson(plain), SERVER, honest(plain)).ok).toBe(true);
  });

  it("refuses rates depending on missing capture-class or adoption facts", () => {
    const byClass = sealed([{ kind: "capture-class-indexed", startTime: 0, endTime: null, byClass: { CC3: 120 }, default: 40 }]);
    const byAdoption = sealed([{ kind: "adoption-indexed", startTime: 0, endTime: null, scale: 400, floorBps: 10, capBps: 100 }]);
    const constant = sealed([{ kind: "constant", startTime: 0, endTime: null, bps: 40 }]);
    for (const schedule of [byClass, byAdoption, constant]) publish(schedule);
    for (const schedule of [byClass, byAdoption]) {
      const agreement = pinnedTo(schedule);
      expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement)))).toEqual(["RATE_FACTS_UNAVAILABLE"]);
    }
    const agreement = pinnedTo(constant);
    expect(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement)).ok).toBe(true);
  });
});

describe("malformed source data and bounded copying", () => {
  it("refuses malformed license rows without reading further or throwing", () => {
    const agreement = economics.examplePrintAndMail();
    for (const value of [{ licenseId: "lic-laser-print-kit", version: 1 }, { requires: null }, "row", 7]) {
      expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { licenseRegistry: () => value as never })))).toEqual(["SERVER_FACTS_INVALID"]);
    }
  });

  it("refuses malformed sealed-schedule answers and proxy answers without traps", () => {
    const agreement = economics.exampleSparePrinter();
    const trap = vi.fn(() => { throw new Error("must stay unread"); });
    const proxy = new Proxy({}, { ownKeys: trap, get: trap, getPrototypeOf: trap });
    for (const value of [null, { available: true, schedules: null }, { available: true, schedules: [null] }, { available: true, schedules: [{ segments: null }] }, proxy]) {
      expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { sealedSchedules: () => value as never })))).toEqual(["SERVER_FACTS_INVALID"]);
    }
    expect(trap).not.toHaveBeenCalled();
  });

  it("refuses an anchor for another subject or malformed anchor", () => {
    const agreement = economics.examplePrintAndMail();
    for (const value of [{ subject: "wrong" }, "anchor", 7])
      expect(codes(serverEconomicsFacts(submissionJson(agreement), SERVER, honest(agreement, { ipAnchorOf: () => value as never })))).toEqual(["SERVER_FACTS_INVALID"]);
  });

  it("copies ordinary JSON while refusing accessors, cycles, proxies and excessive depth", () => {
    const trap = vi.fn(() => { throw new Error("must stay unread"); });
    const getter = Object.defineProperty({}, "value", { enumerable: true, get: trap });
    const proxy = new Proxy({}, { ownKeys: trap, getPrototypeOf: trap });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let deep: unknown = 0;
    for (let i = 0; i < 65; i++) deep = [deep];
    for (const value of [getter, proxy, cyclic, deep, new Date(0), 1n, undefined]) expect(ownedJson(value)).toEqual({ ok: false });
    expect(trap).not.toHaveBeenCalled();
    const agreement = economics.examplePrintAndMail();
    const copied = ownedJson(agreement);
    expect(copied).toEqual({ ok: true, value: agreement });
    if (!copied.ok) throw new Error("fixture must copy");
    expect(copied.value).not.toBe(agreement);
  });

  it("propagates a trusted source failure as a server fault", () => {
    const agreement = economics.examplePrintAndMail();
    const sources = honest(agreement, { partyRegistry: () => { throw new Error("registry is down"); } });
    expect(() => serverEconomicsFacts(submissionJson(agreement), SERVER, sources)).toThrow("registry is down");
    expect(() => economicsBindingFor(submissionJson(agreement), ACCEPT_NOW, sources)).toThrow("registry is down");
  });
});
