import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";
import { eq, schema } from "@pcc/store";
import { ESCROW_CHAIN_CLASSES, type EscrowChainClass, type EscrowChainView } from "@pcc/spec";
import * as chain from "../../readmodels/escrow-chain.js";
import { CHAIN_CLASSES } from "../../readmodels/recorded-deployment.js";
import { buildEscrowHeld, type HomeEscrowRow } from "../../readmodels/product-home.js";
import {
  buildJobExecutionDTO, buildSettlementAxis, loadJobExecutionSources, withEscrowChain,
  type JobRow, type SettlementSource,
} from "../../readmodels/job-execution.js";
import {
  buildOperatorIncomeDTO, buildOperatorWorkDTO, kernelJobPay, loadOperatorWorkSources, offerPay,
  type KernelJobSource, type OperatorWorkSources,
} from "../../readmodels/operator-work.js";
import type { JobOffer } from "../../services/job-offers-store.js";
import { getRepos } from "../../db.js";
import { productHomeRoutes } from "../../routes/product-home.js";
import { prepareBuyerFunding } from "../../services/buyer-funding-prepare.js";
import { markBuyerFunded } from "../../services/buyer-funding-verifier.js";
import { SqliteFundingRecordStore } from "../../services/sqlite-funding-record-store.js";
import type { FundingVerificationRecord } from "../../services/funding-record-port.js";
import { configure, seedPrepare, prepareReads, C } from "../helpers/buyer-funding-prepare-fixture.js";
import { setUpFixture, tearDownFixture, db, KERNEL, ADMIN, type Fixture } from "../helpers/paid-scope-fixture.js";

const A = "0x00000000000000000000000000000000000000ab";
const B = "0x0000000000000000000000000000000000000002";
const AS_OF = "2026-10-08T12:00:00.000Z";
const escrow = { cwmId: "cwm-a", version: "vnext-buyer", contractAddress: A };
const evidence = (chainId = 8453): chain.EscrowChainEvidence => ({
  sessions: [{ cwmId: escrow.cwmId, jobId: "job-a" }],
  prepares: [{ jobId: "job-a", chainId, escrow: A }],
  finalized: [{ chainId, escrow: A }],
});
const resolve = (e = escrow, data = evidence()) => chain.resolveEscrowChain(e, chain.buildEscrowChainIndex(data));
const view = (chainId: number, chainClass: EscrowChainClass, basis: EscrowChainView["basis"] = "funding_record"): EscrowChainView => ({ chainId, chainClass, basis });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("rule", () => {
  it("R1 legacy and missing versions are unknown despite mainnet evidence", () => {
    for (const version of ["v2", "v3", null, undefined]) expect(resolve({ ...escrow, version } as any)).toEqual(chain.UNKNOWN_CHAIN);
    const { version: _, ...absent } = escrow;
    expect(resolve(absent as any)).toEqual(chain.UNKNOWN_CHAIN);
  });
  it("R2 uses the chain id classifier and finalized basis", () => {
    for (const [id, cls] of [[8453, "mainnet"], [84532, "testnet"], [31337, "local"], [1, "unknown"]] as const) {
      expect(resolve(escrow, evidence(id))).toEqual(view(id, cls));
    }
  });
  it("R3 an absent finalized record or another address leaves prepare basis", () => {
    for (const finalized of [[], [{ chainId: 8453, escrow: B }]]) {
      expect(resolve(escrow, { ...evidence(), finalized })).toEqual(view(8453, "mainnet", "prepare_row"));
    }
  });
  it("R4 another chain's finalized record does not change class or basis", () => {
    for (const [id, other, cls] of [[84532, 8453, "testnet"], [8453, 84532, "mainnet"]] as const) {
      expect(resolve(escrow, { ...evidence(id), finalized: [{ chainId: other, escrow: A }] })).toEqual(view(id, cls, "prepare_row"));
    }
  });
  it("R5 no cwm, blank cwm, missing sessions and empty jobs fail closed", () => {
    expect(resolve({ ...escrow, cwmId: null } as any)).toEqual(chain.UNKNOWN_CHAIN);
    expect(resolve({ ...escrow, cwmId: " " }, { ...evidence(), sessions: [{ cwmId: " ", jobId: "job-a" }] })).toEqual(chain.UNKNOWN_CHAIN);
    expect(resolve(escrow, { ...evidence(), sessions: [] })).toEqual(chain.UNKNOWN_CHAIN);
    expect(resolve(escrow, { ...evidence(), sessions: [{ cwmId: "other", jobId: "job-a" }] })).toEqual(chain.UNKNOWN_CHAIN);
    for (const jobId of [null, "", " "]) {
      expect(resolve(escrow, { ...evidence(), sessions: [{ cwmId: escrow.cwmId, jobId }], prepares: [{ jobId: jobId ?? "job-a", chainId: 8453, escrow: A }] })).toEqual(chain.UNKNOWN_CHAIN);
    }
  });
  it("R5f another job's prepare at the same address cannot fill a missing prepare", () => {
    expect(resolve(escrow, { ...evidence(), sessions: [{ cwmId: escrow.cwmId, jobId: "no-prepare" }] })).toEqual(chain.UNKNOWN_CHAIN);
  });
  it("R6 counts all prepare rows and distinct jobs, not sessions", () => {
    for (const id of [8453, 84532]) {
      expect(resolve(escrow, { ...evidence(), prepares: [...evidence().prepares, { jobId: "job-a", chainId: id, escrow: A }] })).toEqual(chain.UNKNOWN_CHAIN);
    }
    expect(resolve(escrow, { ...evidence(), sessions: [...evidence().sessions, { cwmId: escrow.cwmId, jobId: "job-b" }], prepares: [...evidence().prepares, { jobId: "job-b", chainId: 8453, escrow: A }] })).toEqual(chain.UNKNOWN_CHAIN);
    // The first session has no prepare; the second is the only funding link.
    expect(resolve(escrow, { ...evidence(), sessions: [{ cwmId: escrow.cwmId, jobId: "no-prepare" }, ...evidence().sessions] })).toEqual(view(8453, "mainnet"));
    expect(resolve(escrow, { ...evidence(), sessions: [...evidence().sessions, ...evidence().sessions] })).toEqual(view(8453, "mainnet"));
  });
  it("R7 requires the escrow's own nonblank matching address", () => {
    for (const contractAddress of [B, null, "", " "]) expect(resolve({ ...escrow, contractAddress } as any)).toEqual(chain.UNKNOWN_CHAIN);
  });
  it("R8 folds both addresses but compares cwm and job ids exactly", () => {
    expect(resolve({ ...escrow, contractAddress: getAddress(A) })).toEqual(view(8453, "mainnet"));
    expect(resolve(escrow, { ...evidence(), finalized: [{ chainId: 8453, escrow: A.toUpperCase() }] })).toEqual(view(8453, "mainnet"));
    expect(resolve(escrow, { ...evidence(), prepares: [{ jobId: "job-a", chainId: 8453, escrow: A.toUpperCase() }] })).toEqual(view(8453, "mainnet"));
    expect(resolve({ ...escrow, cwmId: "CWM-a" })).toEqual(chain.UNKNOWN_CHAIN);
    expect(resolve(escrow, { ...evidence(), sessions: [{ cwmId: escrow.cwmId, jobId: "JOB-a" }] })).toEqual(chain.UNKNOWN_CHAIN);
  });
  it("R9 gateway mainnet configuration never upgrades evidence or legacy rows", () => {
    vi.stubEnv("PCC_NETWORK", "base");
    expect(resolve(escrow, evidence(84532))).toEqual(view(84532, "testnet"));
    expect(resolve({ ...escrow, version: "v2" })).toEqual(chain.UNKNOWN_CHAIN);
  });
  it("R10 unknown is frozen and spec classes equal the canonical classifier vocabulary", () => {
    expect(Object.isFrozen(chain.UNKNOWN_CHAIN)).toBe(true);
    expect(chain.UNKNOWN_CHAIN).toEqual({ chainId: null, chainClass: "unknown", basis: "none" });
    expect(ESCROW_CHAIN_CLASSES).toEqual(CHAIN_CLASSES);
  });
});

function homeRow(chainClass?: EscrowChainClass | null, id = "e"): HomeEscrowRow {
  return { id, chainClass, contractAddress: A, currency: "USDC", status: "funded" };
}
const heldMs = (escrowId = "e", status = "funded", amount = "2") => ({ escrowId, status, amount });
describe("home", () => {
  for (const [cell, status, key] of [["H1", "funded", "byCurrency"], ["H2", "RELEASE_ALLOCATED", "releaseDecided"]] as const) {
    it(`${cell} only mainnet contributes money; every other class is counted apart`, () => {
      for (const cls of ["mainnet", "testnet", "local", "unknown", null, undefined] as const) {
        const h = buildEscrowHeld({ escrows: [homeRow(cls)], milestones: [heldMs("e", status)] });
        const amounts = key === "byCurrency" ? h.byCurrency : h.releaseDecided.byCurrency;
        expect(amounts).toEqual(cls === "mainnet" ? [{ currency: "USDC", decimals: 6, amountBaseUnits: "2000000", milestones: 1 }] : []);
        expect(h.notMoney).toEqual(cls === "mainnet" ? [] : [{ chainClass: cls ?? "unknown", escrows: 1, milestones: 1 }]);
        expect(key === "byCurrency" ? h.releaseDecided.byCurrency : h.byCurrency).toEqual([]);
      }
      const absent = homeRow(); delete absent.chainClass;
      expect(buildEscrowHeld({ escrows: [absent], milestones: [heldMs("e", status)] }).notMoney).toEqual([{ chainClass: "unknown", escrows: 1, milestones: 1 }]);
    });
  }
  it("H3 counts distinct escrows and milestones in fixed class order without empty entries", () => {
    const h = buildEscrowHeld({ escrows: [homeRow("unknown", "u"), homeRow("local", "l"), homeRow("testnet", "t1"), homeRow("testnet", "t2")],
      milestones: [heldMs("u"), heldMs("t1"), heldMs("t1", "RELEASE_ALLOCATED"), heldMs("t2"), heldMs("l")] });
    expect(h.notMoney).toEqual([{ chainClass: "testnet", escrows: 2, milestones: 3 }, { chainClass: "local", escrows: 1, milestones: 1 }, { chainClass: "unknown", escrows: 1, milestones: 1 }]);
    expect(buildEscrowHeld({ escrows: [homeRow("local")], milestones: [heldMs()] }).notMoney).toEqual([{ chainClass: "local", escrows: 1, milestones: 1 }]);
    expect(buildEscrowHeld({ escrows: [homeRow("mainnet")], milestones: [heldMs()] }).notMoney).toEqual([]);
  });
  it("H4 simulation, status, holding and amount checks precede the split", () => {
    const h = buildEscrowHeld({ escrows: [homeRow("testnet"), { ...homeRow("testnet", "sim"), contractAddress: "mock-escrow-test" }, { ...homeRow("testnet", "unfunded"), status: "created" }],
      milestones: [heldMs("sim"), heldMs("e", "unrecognized"), heldMs("e", "funded", "bad"), heldMs("unfunded"), heldMs("missing"), heldMs("e", "released")] });
    expect(h).toMatchObject({ byCurrency: [], notMoney: [], uncountedMilestones: 2, unclassifiedMilestones: 2, excludedSimulatedEscrows: 1 });
  });
});

const job = (id = "job-a"): JobRow => ({ id, cwmId: "cwm-a", stepId: "step-a", capabilityId: "cap-a", kernelId: "kernel-a", status: "queued", startedAt: null, completedAt: null, progress: 0 });
function linked(chainView: EscrowChainView | undefined = view(8453, "mainnet"), over: { simulated?: boolean; amount?: string; missing?: boolean; status?: string } = {}): SettlementSource {
  return { link: "linked", basis: "job_cwm", matches: ["job_cwm"], stepClaimants: 1, chain: chainView,
    escrow: { ...escrow, id: "e", contractAddress: over.simulated ? "mock-escrow-test" : A, totalAmount: "2", currency: "USDC", status: "funded", createdAt: AS_OF, deadline: AS_OF },
    milestones: over.missing ? [] : [{ id: "m", stepId: "step-a", amount: over.amount ?? "2", status: over.status ?? "funded" }] };
}
const axis = (source: SettlementSource) => buildSettlementAxis(job(), { ok: true, value: source });
const contest = { jobDisputed: false, disputes: { ok: true as const, value: [] } };
const kj = (source: SettlementSource, id = "job-a"): KernelJobSource => ({ job: job(id), settlement: axis(source), disputes: contest.disputes });
function sources(rows: KernelJobSource[]): OperatorWorkSources {
  return { kernels: [{ id: "kernel-a" }], capabilities: { ok: true, value: [] }, kernelJobs: { ok: true, value: rows }, approvals: { ok: true, value: [] }, claimedOffers: { ok: true, value: [] }, openOffers: { ok: true, value: [] } };
}
const income = (rows: KernelJobSource[]) => buildOperatorIncomeDTO(sources(rows), AS_OF);
describe("income and pay", () => {
  it("I1 mainnet alone is summed; absent chain is unknown", () => {
    for (const [id, cls] of [[8453, "mainnet"], [84532, "testnet"], [31337, "local"], [1, "unknown"]] as const) {
      const dto = income([kj(linked(view(id, cls)))]);
      expect(dto.rows[0]!.chainClass).toBe(cls);
      expect(dto.totalsByStatus).toEqual(cls === "mainnet" ? [{ status: "not_paid", currency: "USDC", decimals: 6, amountBaseUnits: "2000000", rows: 1 }] : []);
      expect(dto.notMoneyTotals).toEqual(cls === "mainnet" ? [] : [{ reason: cls, status: "not_paid", rows: 1 }]);
    }
    const source = linked(); if (source.link === "linked") delete source.chain;
    expect(income([kj(source)] )).toMatchObject({ totalsByStatus: [], notMoneyTotals: [{ reason: "unknown", status: "not_paid", rows: 1 }] });
    const noClass = kj(linked()); noClass.settlement.record!.chain = undefined;
    expect(income([noClass]).notMoneyTotals).toEqual([{ reason: "unknown", status: "not_paid", rows: 1 }]);
  });
  it("I2 simulated income is counted without amounts and never summed", () => {
    const dto = income([kj(linked(view(8453, "mainnet"), { simulated: true }))]);
    expect(dto.notMoneyTotals).toEqual([{ reason: "simulated", status: "simulated", rows: 1 }]);
    expect(dto.totalsByStatus).toEqual([]);
  });
  it("I3 unknown amounts precede simulation and chain exclusions", () => {
    const dto = income([kj(linked(view(84532, "testnet"), { amount: "bad" }), "a"), kj(linked(view(8453, "mainnet"), { simulated: true, amount: "bad" }), "b")]);
    expect(dto).toMatchObject({ uncountedRows: 2, notMoneyTotals: [], totalsByStatus: [] });
  });
  it("I4 row classes equal pay and paging hashes only row identities", () => {
    const base = [kj(linked(), "a"), kj(linked(undefined, { simulated: true }), "b"), kj({ link: "ambiguous", basis: "job_cwm", candidates: 2 }, "c"), kj({ link: "not_linked" }, "d")];
    const src = sources(base);
    const dto = buildOperatorIncomeDTO(src, AS_OF, { limit: 1, offset: 0 });
    const all = income(base);
    for (const row of all.rows) {
      const item = base.find((r) => r.job.id === row.jobId)!;
      expect(row.chainClass).toBe(kernelJobPay(item.settlement, contest).chainClass);
    }
    expect(all.rows.map((r) => r.chainClass)).toEqual(["mainnet", null, null]);
    const testnet = sources([kj(linked(view(84532, "testnet")), "a"), ...base.slice(1)]);
    const other = buildOperatorIncomeDTO(testnet, AS_OF, { limit: 1, offset: 0 });
    expect([dto.total, dto.snapshot, dto.nextOffset]).toEqual([other.total, other.snapshot, other.nextOffset]);
    const workA = buildOperatorWorkDTO(src, AS_OF, { limit: 1, nowMs: Date.parse(AS_OF) });
    const workB = buildOperatorWorkDTO(testnet, AS_OF, { limit: 1, nowMs: Date.parse(AS_OF) });
    expect([workA.total, workA.snapshot, workA.nextOffset]).toEqual([workB.total, workB.snapshot, workB.nextOffset]);
  });
  it("I5 count-only totals sort by reason and then status across every page", () => {
    const rows: KernelJobSource[] = [];
    for (const [id, cls] of [[1, "unknown"], [31337, "local"], [84532, "testnet"], [8453, "mainnet"]] as const) {
      for (const status of ["released", "funded"]) rows.push(kj(linked(view(id, cls), { status, simulated: cls === "mainnet" }), `${cls}-${status}`));
    }
    // A second row shares a reason/status, so counts must accumulate.
    rows.push(kj(linked(view(84532, "testnet")), "extra"));
    const dto = buildOperatorIncomeDTO(sources(rows), AS_OF, { limit: 1, offset: 0 });
    expect(dto.notMoneyTotals).toEqual([
      { reason: "simulated", status: "simulated", rows: 2 },
      { reason: "testnet", status: "not_paid", rows: 2 }, { reason: "testnet", status: "reported_released", rows: 1 },
      { reason: "local", status: "not_paid", rows: 1 }, { reason: "local", status: "reported_released", rows: 1 },
      { reason: "unknown", status: "not_paid", rows: 1 }, { reason: "unknown", status: "reported_released", rows: 1 },
    ]);
    expect(dto.totalsByStatus).toEqual([]);
  });
  it("W1 kernel pay copies classes and preserves funding words; offers and no-pay are null", () => {
    for (const [id, cls] of [[8453, "mainnet"], [84532, "testnet"], [31337, "local"], [1, "unknown"]] as const) {
      expect(kernelJobPay(axis(linked(view(id, cls))), contest)).toMatchObject({ chainClass: cls, funding: "escrowed" });
    }
    expect(kernelJobPay(axis(linked(undefined, { simulated: true })), contest)).toMatchObject({ chainClass: null, funding: "simulated" });
    expect(kernelJobPay(axis(linked(undefined, { missing: true })), contest)).toMatchObject({ chainClass: null, funding: "unknown" });
    expect(kernelJobPay(axis({ link: "not_linked" }), contest)).toMatchObject({ chainClass: null, funding: "unknown" });
    expect(offerPay({ pricing: { model: "fixed", amount: 2, currency: "USDC" } } as JobOffer)).toMatchObject({ chainClass: null, funding: "declared_unfunded" });
  });
  it("X1 settlement views always copy chain or fill the frozen unknown value", () => {
    const v = view(84532, "testnet", "prepare_row");
    expect(axis(linked(v)).record!.chain).toEqual(v);
    const source = linked(); if (source.link === "linked") delete source.chain;
    expect(axis(source).record!.chain).toBe(chain.UNKNOWN_CHAIN);
    for (const source of [{ link: "not_linked" }, { link: "ambiguous", basis: "job_cwm", candidates: 2 }, { link: "conflicting", reason: "conflict" }] as SettlementSource[]) {
      expect(withEscrowChain(source, { select: () => { throw new Error("must not read"); } })).toBe(source);
    }
  });
});

/** The funding store's unchecked plant models an unfinalized observation. */
class ObservationStore extends SqliteFundingRecordStore {
  plant(record: FundingVerificationRecord, finality: "latest"): void {
    const { escrowAddress, ...rest } = record;
    db().insert(schema.escrowFunding).values({ ...rest, escrow: escrowAddress.toLowerCase(), finality }).run();
  }
}
const verification = (scopeId: string, escrowAddress: string, chainId = 84532): FundingVerificationRecord => ({
  scopeId, escrowAddress, chainId, buyer: "0x0000000000000000000000000000000000000001", operator: B,
  blockNumber: "101", blockHash: "0x" + "11".repeat(32), fundingBlockNumber: "100", fundingBlockHash: "0x" + "22".repeat(32),
  fundedAt: Number(C), verifiedAt: AS_OF, verifierVersion: "chain-evidence-test/1", finality: "finalized",
});

describe("real-store loaders", () => {
  let fixture: Fixture;
  let seeded: ReturnType<typeof seedPrepare>;
  let prepared: typeof schema.fundingPrepares.$inferSelect;
  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", ":memory:");
    vi.stubEnv("TENANT_ENFORCE", "false");
    fixture = await setUpFixture();
    configure();
    vi.setSystemTime(Number(C) * 1000);
    seeded = seedPrepare();
    const answer = await prepareBuyerFunding(seeded.scopeId, prepareReads().deps);
    expect(answer.kind).toBe("answer");
    if (answer.kind !== "answer") throw new Error(answer.code);
    prepared = answer.row;
    const route = await fixture.app.inject({ method: "GET", url: `/api/operator/scopes/${seeded.scopeId}/funding-prepare`, headers: { "x-admin-key": ADMIN } });
    expect(route.statusCode, route.body).toBe(200);
  });
  afterEach(async () => { await tearDownFixture(fixture); });
  const row = () => getRepos().escrows.findByCwm(seeded.cwmId)!;
  const funding = new ObservationStore();
  const finalize = (scope = seeded.scopeId, address = prepared.escrow, id = 84532) => db().transaction((tx) => funding.insert(tx, verification(scope, address, id)));
  function copyMainnet(suffix = "main", jobId = `job-${suffix}`) {
    const cwmId = `cwm-${suffix}`;
    const address = suffix === "chunk" ? "0x0000000000000000000000000000000000000004" : B;
    db().insert(schema.fundingPrepares).values({ ...prepared, id: `prepare-${suffix}`, scopeId: `scope-${suffix}`, jobId, chainId: 8453, escrow: address }).run();
    const session = db().select().from(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, seeded.sessionId)).get()!;
    db().insert(schema.negotiationSessions).values({ ...session, id: `session-${suffix}`, cwmId, jobId, escrowAddress: address }).run();
    const original = row();
    const copied = getRepos().escrows.insert({ ...original, id: `escrow-${suffix}`, cwmId, contractAddress: address, status: "created", version: "vnext-buyer" })!;
    const ms = getRepos().escrows.findMilestonesByEscrow(original.id)[0]!;
    getRepos().escrows.insertMilestone({ ...ms, id: `milestone-${suffix}`, escrowId: copied.id, status: "pending" });
    return copied;
  }
  async function home() {
    const app = Fastify({ logger: false });
    await app.register(productHomeRoutes);
    try { return (await app.inject({ method: "GET", url: "/api/product/home" })).json(); }
    finally { await app.close(); }
  }
  const work = () => loadOperatorWorkSources([{ id: KERNEL }], getRepos(), db(), null);
  const execution = () => loadJobExecutionSources(getRepos().jobs.findById(seeded.jobId)! as JobRow, getRepos(), db());
  it("L1 reads every session and prepare but finalized funding only", () => {
    finalize();
    funding.plant(verification("latest-only", B, 8453), "latest");
    const all = chain.readAllEscrowChainEvidence(db());
    expect(all.sessions).toContainEqual({ cwmId: seeded.cwmId, jobId: seeded.jobId });
    expect(all.prepares).toContainEqual({ jobId: seeded.jobId, chainId: 84532, escrow: prepared.escrow });
    expect(all.finalized).toEqual([{ chainId: 84532, escrow: prepared.escrow }]);
  });
  it("L2 per-escrow evidence agrees with whole-table reads and legacy performs no reads", () => {
    const main = copyMainnet();
    funding.plant(verification(seeded.scopeId, prepared.escrow), "latest");
    finalize("other-chain", prepared.escrow, 8453);
    finalize("main-final", main.contractAddress, 8453);
    for (const escrow of [row(), main]) {
      const partial = chain.readEscrowChainEvidenceFor(db(), escrow);
      expect(chain.resolveEscrowChain(escrow, chain.buildEscrowChainIndex(partial))).toEqual(chain.resolveEscrowChain(escrow, chain.buildEscrowChainIndex(chain.readAllEscrowChainEvidence(db()))));
    }
    expect(chain.resolveEscrowChain(row(), chain.buildEscrowChainIndex(chain.readEscrowChainEvidenceFor(db(), row())))).toEqual(view(84532, "testnet", "prepare_row"));
    const excluded = [{ ...row(), version: "v2" }, { ...row(), cwmId: null }, { ...row(), cwmId: " " }];
    const select = vi.spyOn(db(), "select");
    for (const escrow of excluded) {
      expect(chain.readEscrowChainEvidenceFor(db(), escrow)).toEqual({ sessions: [], prepares: [], finalized: [] });
    }
    expect(select).not.toHaveBeenCalled();
  });
  it("L2b reads the last prepare among 501 jobs in bounded chunks", () => {
    const copied = copyMainnet("chunk", "job-500");
    const session = db().select().from(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, "session-chunk")).get()!;
    db().delete(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, session.id)).run();
    for (let i = 0; i <= 500; i++) {
      db().insert(schema.negotiationSessions).values({ ...session, id: `chunk-session-${i}`, jobId: `job-${String(i).padStart(3, "0")}` }).run();
    }
    const all = chain.resolveEscrowChain(copied, chain.buildEscrowChainIndex(chain.readAllEscrowChainEvidence(db())));
    const partial = chain.readEscrowChainEvidenceFor(db(), copied);
    expect(partial.sessions).toHaveLength(501);
    expect(partial.prepares).toEqual([{ jobId: "job-500", chainId: 8453, escrow: copied.contractAddress }]);
    expect(all).toEqual(view(8453, "mainnet", "prepare_row"));
    expect(chain.resolveEscrowChain(copied, chain.buildEscrowChainIndex(partial))).toEqual(all);
  });
  it("L2c reads the last job id of a full chunk", () => {
    const copied = copyMainnet("chunk-last", "job-499");
    const session = db().select().from(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, "session-chunk-last")).get()!;
    db().delete(schema.negotiationSessions).where(eq(schema.negotiationSessions.id, session.id)).run();
    for (let i = 0; i <= 500; i++) {
      db().insert(schema.negotiationSessions).values({ ...session, id: `chunk-last-session-${i}`, jobId: `job-${String(i).padStart(3, "0")}` }).run();
    }
    const all = chain.resolveEscrowChain(copied, chain.buildEscrowChainIndex(chain.readAllEscrowChainEvidence(db())));
    const partial = chain.readEscrowChainEvidenceFor(db(), copied);
    expect(partial.sessions).toHaveLength(501);
    expect(partial.prepares).toEqual([{ jobId: "job-499", chainId: 8453, escrow: copied.contractAddress }]);
    expect(all).toEqual(view(8453, "mainnet", "prepare_row"));
    expect(chain.resolveEscrowChain(copied, chain.buildEscrowChainIndex(partial))).toEqual(all);
  });
  it("H5 funded route testnet is counted apart while its mainnet copy is summed", async () => {
    vi.stubEnv("PCC_NETWORK", "base");
    const testnet = row();
    db().transaction((tx) => markBuyerFunded(tx, testnet.id, 1));
    let dto = await home();
    expect(dto.escrowHeld.byCurrency).toEqual([]);
    expect(dto.escrowHeld.notMoney).toEqual([{ chainClass: "testnet", escrows: 1, milestones: 1 }]);
    const main = copyMainnet();
    db().transaction((tx) => markBuyerFunded(tx, main.id, 1));
    dto = await home();
    expect(dto.escrowHeld.byCurrency).toHaveLength(1);
    expect(dto.escrowHeld.byCurrency[0]).toMatchObject({ currency: "USDC", milestones: 1 });
    expect(dto.escrowHeld.notMoney).toEqual([{ chainClass: "testnet", escrows: 1, milestones: 1 }]);
  });
  it("H7 an all-evidence read failure makes escrowHeld unavailable with a reason", async () => {
    const read = vi.spyOn(chain, "readAllEscrowChainEvidence").mockImplementation(() => { throw new Error("evidence unavailable"); });
    const dto = await home();
    expect(read).toHaveBeenCalledOnce();
    expect(dto.escrowHeld).toEqual({ state: "unavailable", reason: expect.stringMatching(/could not be read/) });
  });
  it.each(["negotiationSessions", "fundingPrepares", "escrowFunding"] as const)("H7b a real all-evidence %s read failure makes escrowHeld unavailable with a reason", async (tableName) => {
    const error = new Error("evidence unavailable");
    const originalRead = chain.readAllEscrowChainEvidence;
    let reading = false;
    const store = db();
    const select = store.select.bind(store);
    vi.spyOn(store, "select").mockImplementation((fields) => {
      const query = select(fields);
      const from = query.from.bind(query);
      vi.spyOn(query, "from").mockImplementation((table) => {
        if (reading && table === schema[tableName]) throw error;
        return from(table);
      });
      return query;
    });
    const read = vi.spyOn(chain, "readAllEscrowChainEvidence").mockImplementation((...args) => {
      reading = true;
      try { return originalRead(...args); }
      finally { reading = false; }
    });
    const dto = await home();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.results).toContainEqual({ type: "throw", value: error });
    expect(dto.escrowHeld).toEqual({ state: "unavailable", reason: expect.stringMatching(/could not be read/) });
  });
  it("H8 tenant enforcement withholds escrow without reading chain evidence", async () => {
    vi.stubEnv("TENANT_ENFORCE", "true");
    const read = vi.spyOn(chain, "readAllEscrowChainEvidence");
    const dto = await home();
    expect(dto.escrowHeld).toEqual({ state: "unavailable", reason: expect.stringMatching(/no tenant/) });
    expect(read).not.toHaveBeenCalled();
  });
  it("W2 a per-escrow evidence failure makes settlement unreadable for income", () => {
    vi.spyOn(chain, "readEscrowChainEvidenceFor").mockImplementation(() => { throw new Error("evidence unavailable"); });
    const src = work();
    expect(src.kernelJobs.ok).toBe(true);
    if (!src.kernelJobs.ok) throw new Error("jobs unavailable");
    expect(src.kernelJobs.value.find((r) => r.job.id === seeded.jobId)!.settlement).toMatchObject({ link: "unavailable", record: null });
    const dto = buildOperatorIncomeDTO(src, AS_OF);
    expect(dto.sources.settlement.unreadableJobs).toBeGreaterThanOrEqual(1);
    expect(dto.rows.find((r) => r.jobId === seeded.jobId)!.chainClass).toBeNull();
  });
  it("W3 the work loader attaches testnet to the route job's pay and income row", () => {
    const src = work();
    const dto = buildOperatorWorkDTO(src, AS_OF, { limit: 200, nowMs: Number(C) * 1000 });
    expect(dto.items.find((r) => r.id === `kernel_job:${seeded.jobId}`)!.pay).toMatchObject({ chainClass: "testnet", model: "escrow_milestone", funding: "not_held" });
    expect(buildOperatorIncomeDTO(src, AS_OF).rows.find((r) => r.jobId === seeded.jobId)!.chainClass).toBe("testnet");
  });
  it("X2 execution loader distinguishes prepare, finalized and legacy chain evidence", () => {
    expect(buildJobExecutionDTO(execution(), AS_OF).settlement.record!.chain).toEqual(view(84532, "testnet", "prepare_row"));
    finalize();
    expect(buildJobExecutionDTO(execution(), AS_OF).settlement.record!.chain).toEqual(view(84532, "testnet"));
    const main = copyMainnet();
    db().update(schema.escrows).set({ version: "v2" }).where(eq(schema.escrows.id, main.id)).run();
    const legacyJob = { ...getRepos().jobs.findById(seeded.jobId)!, id: "job-main", cwmId: main.cwmId! } as JobRow;
    getRepos().jobs.insert(legacyJob as any);
    const legacy = loadJobExecutionSources(legacyJob, getRepos(), db());
    expect(buildJobExecutionDTO(legacy, AS_OF).settlement.record!.chain).toEqual(chain.UNKNOWN_CHAIN);
  });
  it("X3 execution evidence read errors remain failed reads with a reason", () => {
    const onReadError = vi.fn();
    vi.spyOn(chain, "readEscrowChainEvidenceFor").mockImplementation(() => { throw new Error("evidence unavailable"); });
    const src = loadJobExecutionSources(getRepos().jobs.findById(seeded.jobId)! as JobRow, getRepos(), db(), { onReadError });
    expect(src.settlement).toEqual({ ok: false });
    expect(onReadError).toHaveBeenCalledWith("settlement", expect.objectContaining({ message: "evidence unavailable" }));
    expect(buildJobExecutionDTO(src, AS_OF).settlement).toMatchObject({ link: "unavailable", record: null, error: { code: "source_read_failed", message: expect.stringMatching(/settlement store could not be read/) } });
  });
  it.each(["negotiationSessions", "fundingPrepares", "escrowFunding"] as const)("X3b a real execution evidence %s read failure remains a failed read with a reason", (tableName) => {
    const onReadError = vi.fn();
    const error = new Error("evidence unavailable");
    const originalRead = chain.readEscrowChainEvidenceFor;
    let reading = false;
    const store = db();
    const select = store.select.bind(store);
    vi.spyOn(store, "select").mockImplementation((fields) => {
      const query = select(fields);
      const from = query.from.bind(query);
      vi.spyOn(query, "from").mockImplementation((table) => {
        if (reading && table === schema[tableName]) throw error;
        return from(table);
      });
      return query;
    });
    const read = vi.spyOn(chain, "readEscrowChainEvidenceFor").mockImplementation((...args) => {
      reading = true;
      try { return originalRead(...args); }
      finally { reading = false; }
    });
    const src = loadJobExecutionSources(getRepos().jobs.findById(seeded.jobId)! as JobRow, getRepos(), db(), { onReadError });
    expect(read).toHaveBeenCalled();
    expect(read.mock.results).toContainEqual({ type: "throw", value: error });
    expect(src.settlement).toEqual({ ok: false });
    expect(onReadError).toHaveBeenCalledWith("settlement", error);
    expect(buildJobExecutionDTO(src, AS_OF).settlement).toMatchObject({ link: "unavailable", record: null, error: { code: "source_read_failed", message: expect.stringMatching(/settlement store could not be read/) } });
  });
});
