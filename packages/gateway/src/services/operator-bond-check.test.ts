import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, schema, sql } from "@pcc/store";
import {
  OPERATOR_BOND_TABLE,
  compileAcceptedPlan,
  type AcceptedPlanEdge,
  type AcceptedPlanInput,
  type CompiledAcceptedPlan,
  type OperatorBondTable,
} from "@pcc/spec";
import { closeStore, getStore, initStore } from "../db.js";
import { resolveChainConfig } from "../contracts/escrow-client.js";
import { PAYOUT_CONSENT_SHA256, PAYOUT_CONSENT_VERSION } from "./payout/consent.js";
import { bindPayoutWallet } from "./payout/repository.js";
import { checkOperatorBonds, loadBondRecords, type BindingFacts, type NodeRecord } from "./operator-bond-check.js";

// The real table is frozen at zero. As packages/spec/src/csd/operator-bonds-amounts.test.ts does,
// swap in a mutable copy at its source module so the compiler and @pcc/spec both see test amounts.
// TEST-ONLY: the positive amounts written into this mock below are test values, not decided bonds;
// this mock is the only place a positive table exists, and checkOperatorBonds takes no other table.
vi.mock("../../../spec/src/csd/operator-bonds.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../spec/src/csd/operator-bonds.js")>(),
  OPERATOR_BOND_TABLE: { 0: { lead: 0n, unit: 0n }, 1: { lead: 0n, unit: 0n }, 2: { lead: 0n, unit: 0n }, 3: { lead: 0n, unit: 0n } },
}));
function amounts(lead: bigint, unit: bigint) {
  for (const t of [0, 1, 2, 3] as const) Object.assign(OPERATOR_BOND_TABLE[t], { lead, unit });
}
/** Labelled test value for a lead bond, not a decided amount. The real table stays zero. */
const TEST_ONLY_LEAD_BASE_UNITS = 100n;
/** Labelled test value for a unit bond, not a decided amount. The real table stays zero. */
const TEST_ONLY_UNIT_BASE_UNITS = 10n;
/** Labelled test value that matches neither test amount above, used to make an amount differ. */
const TEST_ONLY_WRONG_BASE_UNITS = TEST_ONLY_UNIT_BASE_UNITS + 1n;
beforeEach(() => amounts(TEST_ONLY_LEAD_BASE_UNITS, TEST_ONLY_UNIT_BASE_UNITS));

const addr = (i: number) => `0x${i.toString(16).padStart(40, "0")}` as `0x${string}`;
/** Each operator's payout wallet differs from the operator, as a separately recorded payout wallet would. */
const payoutOf = (op: number) => addr(op + 0x80);
const digest = `0x${"01".repeat(32)}`;
type N = [id: string, operator: number, payTo?: `0x${string}`];

function input(nodes: N[], edges: [string, string][] = []): AcceptedPlanInput {
  return {
    planId: "bond-plan", requestId: "bond-request", payer: addr(255), currency: "USDC",
    feeBps: 0, feeRecipient: addr(0), reclaimAt: 1_900_000_000n,
    reservation: { reservationId: "reservation", requestId: "bond-request", currency: "USDC", maxAmountBaseUnits: 1_000_000_000n },
    nodes: nodes.map(([nodeId, op, payTo]) => ({
      nodeId, capabilityId: `cap-${nodeId}`, capabilityType: "document-printing", csd: "document-print-and-mail",
      tierKey: "tier0", operator: addr(op), payoutAddress: payTo ?? payoutOf(op), grossBaseUnits: 1_000_000n,
      matchedCapabilityDigest: digest, committedProgramHash: null, evidenceRequirements: [],
    })),
    edges: edges.map(([from, to]) => ({ from, to })),
  };
}
function compile(p: AcceptedPlanInput): { plan: CompiledAcceptedPlan; edges: AcceptedPlanEdge[] } {
  const r = compileAcceptedPlan(p, { assertProgramForTier: () => ({ ok: true }) });
  if (!r.ok) throw new Error(JSON.stringify(r.violations));
  return { plan: r.plan, edges: p.edges };
}
const CHAIN_NODES: N[] = [["a", 1], ["b", 2], ["c", 3]];
const chain = () => compile(input(CHAIN_NODES, [["a", "b"], ["b", "c"]]));

/** A binding proven by wallet `op`, paying to that operator's separately recorded payout wallet. */
const proven = (op: number): BindingFacts => ({ status: "bound", boundByWallet: addr(op), payoutAddress: payoutOf(op) });
const unbound = (status: "none" | "revoked" | "owner_changed"): BindingFacts => ({ status });
const rec = (id: string, owner: string | null, binding: BindingFacts): NodeRecord => ({ kernelId: `k-${id}`, owner, binding });
function provenRecords(nodes: N[] = CHAIN_NODES): Map<string, NodeRecord> {
  return new Map(nodes.map(([id, op]) => [id, rec(id, addr(op), proven(op))]));
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}
function codes(r: ReturnType<typeof checkOperatorBonds>): string[] {
  if (r.ok) return [];
  return [...new Set(r.refusals.map((x) => x.code))];
}

describe("checkOperatorBonds: terms match server records", () => {
  it("accepts a chain a->b->c with three operators, all proven, without mutating the plan", () => {
    const { plan, edges } = chain();
    const before = structuredClone(plan);
    deepFreeze(plan);
    deepFreeze(edges);
    const r = checkOperatorBonds({ plan, edges, records: provenRecords() });
    expect(r).toEqual({ ok: true, entries: 3, status: "bond-terms-match-server-records" });
    expect(plan).toEqual(before);
    expect(JSON.stringify(r)).not.toMatch(/posted|funded|locked/i);
  });

  it("calls a records reader once the terms match, and a reader's throw propagates", () => {
    const { plan, edges } = chain();
    const reader = vi.fn(() => provenRecords());
    expect(checkOperatorBonds({ plan, edges, records: reader }).ok).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(() => checkOperatorBonds({ plan, edges, records: () => { throw new Error("store down"); } })).toThrow("store down");
  });
});

describe("checkOperatorBonds: zero table", () => {
  it("the real OPERATOR_BOND_TABLE is frozen at zero", async () => {
    const actual = await vi.importActual<typeof import("../../../spec/src/csd/operator-bonds.js")>("../../../spec/src/csd/operator-bonds.js");
    const realTable: OperatorBondTable = actual.OPERATOR_BOND_TABLE;
    expect(Object.isFrozen(realTable)).toBe(true);
    for (const t of [0, 1, 2, 3] as const) {
      expect(realTable[t]).toEqual({ lead: 0n, unit: 0n });
      expect(Object.isFrozen(realTable[t])).toBe(true);
    }
  });

  it("the zero table on a->b->c: no-bond-required, three units at 0n, records never read, digest unchanged", () => {
    amounts(0n, 0n);
    const { plan, edges } = chain();
    expect(Object.hasOwn(plan, "bonds")).toBe(false);
    const copy = structuredClone(plan);
    const digestBefore = plan.acceptedDealDigest;
    deepFreeze(plan);
    const records = vi.fn((): Map<string, NodeRecord> => { throw new Error("must not read records"); });
    const job = (op: number) => `bond-plan:${addr(op)}`;
    const want = {
      ok: true,
      status: "no-bond-required",
      units: [
        { nodeId: "a", jobId: job(1), kind: "unit", amountBaseUnits: 0n },
        { nodeId: "b", jobId: job(2), kind: "unit", amountBaseUnits: 0n },
        { nodeId: "c", jobId: job(3), kind: "unit", amountBaseUnits: 0n },
      ],
    };
    const r = checkOperatorBonds({ plan, edges, records });
    expect(r).toEqual(want);
    expect(JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v))).not.toMatch(/posted|funded|locked/i);
    expect(records).not.toHaveBeenCalled();
    expect(plan).toEqual(copy);
    expect(plan.acceptedDealDigest).toBe(digestBefore);
  });

  it("a plan with bonds checked against the zero table: bond-entry-extra", () => {
    const { plan, edges } = chain();
    amounts(0n, 0n);
    const records = vi.fn(() => provenRecords());
    const r = checkOperatorBonds({ plan, edges, records });
    expect(codes(r)).toEqual(["bond-entry-extra"]);
    expect(r.ok ? [] : r.refusals.map((x) => (x as { nodeId?: string }).nodeId)).toEqual(["a", "b", "c"]);
    expect(records).not.toHaveBeenCalled();
  });

  it("today's table is the only authority: a caller-supplied table is ignored", () => {
    // The plan carries positive bonds; a table matching them is passed alongside today's zero table.
    // The passed table is a copy of the mocked module's test-only amounts, taken before it is zeroed.
    const { plan, edges } = chain();
    const TEST_ONLY_POSITIVE_TABLE: OperatorBondTable = structuredClone(OPERATOR_BOND_TABLE);
    expect(TEST_ONLY_POSITIVE_TABLE[0]).toEqual({ lead: TEST_ONLY_LEAD_BASE_UNITS, unit: TEST_ONLY_UNIT_BASE_UNITS });
    amounts(0n, 0n);
    const records = vi.fn(() => provenRecords());
    const without = checkOperatorBonds({ plan, edges, records });
    const withTable = checkOperatorBonds({ plan, edges, records, table: TEST_ONLY_POSITIVE_TABLE } as unknown as Parameters<typeof checkOperatorBonds>[0]);
    expect(codes(without)).toEqual(["bond-entry-extra"]);
    expect(withTable).toEqual(without);
    expect(records).not.toHaveBeenCalled();
  });
});

describe("checkOperatorBonds: term refusals", () => {
  type Edit = (p: CompiledAcceptedPlan) => void;
  const cases: [string, string, Edit, Record<string, string | number>][] = [
    ["bond-entry-missing", "entry removed", (p) => { p.bonds!.entries.splice(1, 1); }, { nodeId: "b" }],
    ["bond-entry-extra", "unknown node entry", (p) => { p.bonds!.entries.push({ ...p.bonds!.entries[0]!, nodeId: "zz" }); }, { nodeId: "zz" }],
    ["bond-entry-duplicate", "entry repeated", (p) => { p.bonds!.entries.push({ ...p.bonds!.entries[0]! }); }, { nodeId: "a" }],
    ["bond-kind-differs", "kind edited", (p) => { p.bonds!.entries[0]!.kind = "lead"; }, { nodeId: "a" }],
    ["bond-amount-differs", "amount edited", (p) => { p.bonds!.entries[0]!.amountBaseUnits = TEST_ONLY_WRONG_BASE_UNITS; }, { nodeId: "a" }],
    ["bond-job-differs", "job edited", (p) => { p.bonds!.entries[0]!.jobId = p.jobs[1]!.jobId; }, { nodeId: "a" }],
    ["bond-covered-differs", "covered reordered", (p) => { p.bonds!.entries[2]!.covered = ["b", "a"]; }, { nodeId: "c" }],
    ["bond-operator-differs", "operator edited", (p) => { p.bonds!.entries[0]!.operator = addr(9); }, { nodeId: "a" }],
    ["bond-funding-order-differs", "order reversed", (p) => { p.bonds!.fundingOrder.reverse(); }, { jobId: `bond-plan:${addr(1)}` }],
    ["bond-covered-inconsistent", "covered has a duplicate", (p) => { p.bonds!.entries[2]!.covered = ["a", "a", "b"]; }, { nodeId: "c" }],
    ["bond-covered-inconsistent", "covered names an unknown node", (p) => { p.bonds!.entries[2]!.covered = ["a", "b", "zz"]; }, { nodeId: "c" }],
    ["bond-covered-inconsistent", "covered names its own node", (p) => { p.bonds!.entries[2]!.covered = ["a", "b", "c"]; }, { nodeId: "c" }],
    ["bond-covered-inconsistent", "covered holds a non-string", (p) => { (p.bonds!.entries[2] as { covered: unknown }).covered = ["a", 7]; }, { nodeId: "c" }],
    ["bond-covered-inconsistent", "covered is not an array", (p) => { (p.bonds!.entries[2] as { covered: unknown }).covered = "a,b"; }, { nodeId: "c" }],
    ["bond-funding-order-differs", "order repeats a job", (p) => { p.bonds!.fundingOrder.push(p.bonds!.fundingOrder[0]!); },
      { jobId: `bond-plan:${addr(1)}`, index: 3 }],
    ["bond-funding-order-differs", "order names an unknown job", (p) => { p.bonds!.fundingOrder[1] = "bond-plan:unknown"; },
      { jobId: "bond-plan:unknown", index: 1 }],
  ];
  it.each(cases)("%s (%s)", (code, _, edit, names) => {
    const { plan, edges } = chain();
    const copy = structuredClone(plan);
    edit(copy);
    const frozen = structuredClone(copy);
    const records = vi.fn(() => provenRecords());
    const r = checkOperatorBonds({ plan: copy, edges, records });
    expect(codes(r)).toEqual([code]);
    expect(r.ok ? null : r.refusals[0]).toMatchObject({ code, ...names });
    expect(records).not.toHaveBeenCalled();
    expect(copy).toEqual(frozen);
  });

  it("bond-entry-missing when the plan carries no bonds object but the table expects one", () => {
    const { plan, edges } = chain();
    const copy = structuredClone(plan);
    delete copy.bonds;
    expect(codes(checkOperatorBonds({ plan: copy, edges, records: provenRecords() }))).toEqual(["bond-entry-missing"]);
  });

  it("refuses with the compile violation when the expected terms cannot be compiled", () => {
    // Two operators whose sinks cover each other's units: unit-only bonds compile, leads cycle.
    amounts(0n, TEST_ONLY_UNIT_BASE_UNITS);
    const { plan, edges } = compile(input([["a1", 1], ["b1", 2], ["a2", 1], ["b2", 2]], [["a1", "b2"], ["b1", "a2"]]));
    amounts(TEST_ONLY_LEAD_BASE_UNITS, TEST_ONLY_UNIT_BASE_UNITS);
    const r = checkOperatorBonds({ plan, edges, records: provenRecords() });
    expect(r).toEqual({ ok: false, refusals: [{ code: "bond-funding-cycle", leads: [addr(1), addr(2)] }] });
  });

  it("sorts refusals deterministically", () => {
    const { plan, edges } = chain();
    const copy = structuredClone(plan);
    copy.bonds!.entries[2]!.amountBaseUnits = TEST_ONLY_WRONG_BASE_UNITS;
    copy.bonds!.entries[0]!.kind = "lead";
    copy.bonds!.entries[1]!.amountBaseUnits = TEST_ONLY_WRONG_BASE_UNITS;
    const r = checkOperatorBonds({ plan: copy, edges, records: provenRecords() });
    expect(r.ok ? [] : r.refusals).toEqual([
      { code: "bond-amount-differs", nodeId: "b" },
      { code: "bond-amount-differs", nodeId: "c" },
      { code: "bond-kind-differs", nodeId: "a" },
    ]);
  });
});

describe("checkOperatorBonds: record refusals", () => {
  type Edit = (r: Map<string, NodeRecord>) => void;
  const set = (id: string, patch: Partial<Exclude<NodeRecord, "unreadable">>): Edit => (r) => {
    r.set(id, { ...(r.get(id) as Exclude<NodeRecord, "unreadable">), ...patch });
  };
  const cases: [string, string, Edit][] = [
    ["bond-record-unreadable", "unreadable", (r) => { r.set("b", "unreadable"); }],
    ["bond-record-unreadable", "absent", (r) => { r.delete("b"); }],
    ["bond-operator-no-owner", "empty operator_address", set("b", { owner: "" })],
    ["bond-operator-no-owner", "zero operator_address", set("b", { owner: addr(0) })],
    ["bond-operator-no-owner", "no owner sampled", set("b", { owner: null })],
    ["bond-operator-unproven", "no binding", set("b", { binding: unbound("none") })],
    ["bond-operator-unproven", "revoked binding", set("b", { binding: unbound("revoked") })],
    ["bond-operator-changed", "owner_changed", set("b", { binding: unbound("owner_changed") })],
    ["bond-operator-changed", "recorded owner differs", set("b", { owner: addr(7), binding: proven(7) })],
    ["bond-operator-changed", "binding proven by someone other than the owner", set("b", { binding: proven(7) })],
  ];
  it.each(cases)("%s (%s)", (code, _, edit) => {
    const { plan, edges } = chain();
    const records = provenRecords();
    edit(records);
    const r = checkOperatorBonds({ plan, edges, records });
    expect(codes(r)).toEqual([code]);
    expect(r.ok ? null : r.refusals).toEqual([{ code, nodeId: "b", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("compares the recorded owner case-insensitively", () => {
    const { plan, edges } = chain();
    const records = provenRecords();
    const b = records.get("b") as Exclude<NodeRecord, "unreadable">;
    records.set("b", { ...b, owner: `  ${addr(2).toUpperCase().replace("0X", "0x")} ` });
    expect(checkOperatorBonds({ plan, edges, records }).ok).toBe(true);
  });

  it("owner A with a binding proven by B never passes a plan naming A", () => {
    // b's sampled owner is A (0x..02), the plan names A, but the binding was proven by B (0x..07).
    const { plan, edges } = chain();
    const records = provenRecords();
    records.set("b", rec("b", addr(2), { status: "bound", boundByWallet: addr(7), payoutAddress: addr(7) }));
    const r = checkOperatorBonds({ plan, edges, records });
    expect(r.ok).toBe(false);
    expect(r).not.toMatchObject({ status: "bond-terms-match-server-records" });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-changed", nodeId: "b", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("bond-operator-is-payout-wallet when the job operator is the node's payTo, not the owner", () => {
    // The plan names wallet 0x..82 both as b's operator and its payout; the kernel's owner is 0x..05.
    const nodes: N[] = [["a", 1], ["b", 0x82, addr(0x82)], ["c", 3]];
    const { plan, edges } = compile(input(nodes, [["a", "b"], ["b", "c"]]));
    const records = provenRecords();
    records.set("b", rec("b", addr(5), proven(5)));
    const r = checkOperatorBonds({ plan, edges, records });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-is-payout-wallet", nodeId: "b", jobId: `bond-plan:${addr(0x82)}` }]);
  });

  it("bond-operator-is-payout-wallet when the job operator is the bound payout address, not the owner", () => {
    // The plan names the kernel's recorded payout wallet (0x..82) as b's operator; the owner is 0x..02.
    const { plan, edges } = compile(input([["a", 1], ["b", 0x82], ["c", 3]], [["a", "b"], ["b", "c"]]));
    const records = provenRecords();
    records.set("b", rec("b", addr(2), proven(2)));
    const r = checkOperatorBonds({ plan, edges, records });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-is-payout-wallet", nodeId: "b", jobId: `bond-plan:${addr(0x82)}` }]);
  });

  it("bond-mixed-operators-in-job when one job's nodes have different recorded owners", () => {
    const nodes: N[] = [["a", 1], ["b", 2], ["c", 2]];
    const { plan, edges } = compile(input(nodes, [["a", "b"], ["b", "c"]]));
    const records = provenRecords(nodes);
    records.set("c", rec("c", addr(6), proven(6)));
    const r = checkOperatorBonds({ plan, edges, records });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-mixed-operators-in-job", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("bond-operator-is-buyer when a job's operator equals the payer in a hand-edited compiled plan", () => {
    // The compiler refuses operator == payer, so the payer is edited after compiling: b's operator.
    const { plan, edges } = chain();
    const copy = structuredClone(plan);
    for (const job of copy.jobs) job.payer = addr(2).toUpperCase().replace("0X", "0x") as `0x${string}`;
    const r = checkOperatorBonds({ plan: copy, edges, records: provenRecords() });
    expect(codes(r)).toEqual(["bond-operator-is-buyer"]);
    // The job names the payer as operator, and b's recorded owner (the same wallet) is the payer too.
    expect(r.ok ? null : r.refusals).toEqual([
      { code: "bond-operator-is-buyer", jobId: `bond-plan:${addr(2)}` },
      { code: "bond-operator-is-buyer", jobId: `bond-plan:${addr(2)}`, nodeId: "b" },
    ]);
  });

  it("bond-operator-is-buyer when a node's recorded owner equals the payer", () => {
    const { plan, edges } = chain();
    const records = provenRecords();
    records.set("b", rec("b", addr(255), proven(255)));
    const r = checkOperatorBonds({ plan, edges, records });
    expect(codes(r)).toEqual(["bond-operator-is-buyer"]);
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-is-buyer", nodeId: "b", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("the buyer check runs with the record checks: a term refusal comes first and records stay unread", () => {
    const { plan, edges } = chain();
    const copy = structuredClone(plan);
    for (const job of copy.jobs) job.payer = addr(2);
    copy.bonds!.entries[0]!.kind = "lead";
    const records = vi.fn(() => provenRecords());
    expect(codes(checkOperatorBonds({ plan: copy, edges, records }))).toEqual(["bond-kind-differs"]);
    expect(records).not.toHaveBeenCalled();
  });

  it("a due bond with no proven wallet keeps bond-operator-unproven", () => {
    const { plan, edges } = chain();
    const records = provenRecords();
    for (const id of ["a", "b", "c"]) {
      records.set(id, { ...(records.get(id) as Exclude<NodeRecord, "unreadable">), binding: unbound("none") });
    }
    expect(codes(checkOperatorBonds({ plan, edges, records }))).toEqual(["bond-operator-unproven"]);
  });

  it("collects refusals across nodes and jobs", () => {
    const { plan, edges } = chain();
    const records = provenRecords();
    records.set("c", "unreadable");
    records.set("a", { ...(records.get("a") as Exclude<NodeRecord, "unreadable">), binding: unbound("none") });
    const r = checkOperatorBonds({ plan, edges, records });
    expect(r.ok ? null : r.refusals).toEqual([
      { code: "bond-operator-unproven", nodeId: "a", jobId: `bond-plan:${addr(1)}` },
      { code: "bond-record-unreadable", nodeId: "c", jobId: `bond-plan:${addr(3)}` },
    ]);
  });
});

const CHAIN_ID = () => resolveChainConfig().chain.id;
/** A fresh store at `dbPath` holding one kernel and one capability per chain node. */
function seedStore(dbPath: string) {
  vi.stubEnv("DATABASE_URL", dbPath);
  vi.stubEnv("PCC_DB_PATH", dbPath);
  closeStore();
  initStore({ seed: false });
  const now = new Date().toISOString();
  const { db } = getStore();
  for (const [id, op] of CHAIN_NODES) {
    db.insert(schema.shopKernels).values({
      id: `k-${id}`, name: `Bond check ${id}`, operatorAddress: addr(op),
      location: { lat: 0, lng: 0 }, physicalAddress: "test", maxAssuranceTier: 0,
      publicKey: "test-public-key", status: "online", registeredAt: now, lastHeartbeat: now, version: "1",
    }).run();
    db.insert(schema.capabilities).values({
      id: `cap-${id}`, kernelId: `k-${id}`, type: "document-printing", name: `Cap ${id}`, materials: [],
      assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "1", minimum: "1" }, availability: {},
      location: { lat: 0, lng: 0 },
    }).run();
  }
}
const bindAll = (except: string[] = []) => {
  for (const [id, op] of CHAIN_NODES) {
    if (!except.includes(id)) bindPayoutWallet({ kernelId: `k-${id}`, chainId: CHAIN_ID(), wallet: addr(op), carrier: "key" });
  }
};

describe("loadBondRecords against an in-memory store", () => {
  beforeEach(() => seedStore(":memory:"));
  afterEach(() => {
    closeStore();
    vi.unstubAllEnvs();
  });

  it("a bound owner gives a proven record and the check passes", () => {
    bindAll();
    const { plan, edges } = chain();
    const records = loadBondRecords(plan);
    expect(records.get("a")).toEqual({
      kernelId: "k-a", owner: addr(1), binding: { status: "bound", boundByWallet: addr(1), payoutAddress: addr(1) },
    });
    expect(checkOperatorBonds({ plan, edges, records: () => loadBondRecords(plan) }))
      .toEqual({ ok: true, entries: 3, status: "bond-terms-match-server-records" });
  });

  it("no binding gives bond-operator-unproven", () => {
    bindAll(["b"]);
    const { plan, edges } = chain();
    expect(loadBondRecords(plan).get("b")).toEqual({ kernelId: "k-b", owner: addr(2), binding: { status: "none" } });
    const r = checkOperatorBonds({ plan, edges, records: () => loadBondRecords(plan) });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-unproven", nodeId: "b", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("a changed operator_address gives bond-operator-changed", () => {
    bindAll();
    getStore().db.run(sql`UPDATE shop_kernels SET operator_address = ${addr(7)} WHERE id = 'k-b'`);
    const { plan, edges } = chain();
    expect(loadBondRecords(plan).get("b")).toEqual({ kernelId: "k-b", owner: addr(7), binding: { status: "owner_changed" } });
    const r = checkOperatorBonds({ plan, edges, records: () => loadBondRecords(plan) });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-changed", nodeId: "b", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("a missing kernel gives bond-record-unreadable", () => {
    bindAll(["b"]);
    const { db } = getStore();
    db.run(sql`PRAGMA foreign_keys = OFF`);
    db.run(sql`DELETE FROM shop_kernels WHERE id = 'k-b'`);
    const { plan, edges } = chain();
    expect(loadBondRecords(plan).get("b")).toBe("unreadable");
    const r = checkOperatorBonds({ plan, edges, records: () => loadBondRecords(plan) });
    expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-record-unreadable", nodeId: "b", jobId: `bond-plan:${addr(2)}` }]);
  });

  it("a store error propagates", () => {
    const { plan, edges } = chain();
    closeStore();
    expect(() => checkOperatorBonds({ plan, edges, records: () => loadBondRecords(plan) })).toThrow(/Store not initialised/);
  });
});

describe("loadBondRecords: owner and proof come from one snapshot", () => {
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bond-check-"));
    dbPath = join(dir, "pcc.sqlite");
    seedStore(dbPath);
  });
  afterEach(() => {
    closeStore();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a second connection that rebinds b to a new owner mid-read never pairs owner A with B's proof", () => {
    // Kernel k-b is owned by A (0x..02), who proved its binding. A second connection to the same file
    // moves k-b to B (0x..07) and records B's proven binding, firing just as the loader prepares its
    // first binding query: after it has begun reading owners, before it reads b's binding.
    bindAll();
    const A = addr(2);
    const B = addr(7);
    const chainId = CHAIN_ID();
    const second = createDatabase(dbPath).sqlite;
    try {
      const rebindToB = second.transaction(() => {
        const now = new Date().toISOString();
        second.prepare("UPDATE shop_kernels SET operator_address = ? WHERE id = 'k-b'").run(B);
        second.prepare(`UPDATE kernel_payout_bindings SET revoked_at = ?, revoked_by = 'owner', revoke_reason = 'rebound'
          WHERE kernel_id = 'k-b' AND chain_id = ? AND revoked_at IS NULL`).run(now, chainId);
        second.prepare(`INSERT INTO kernel_payout_bindings (id, kernel_id, chain_id, payout_address, bound_by_wallet,
          proof_via, proof_carrier, consent_version, consent_sha256, created_at)
          VALUES ('b-rebound', 'k-b', ?, ?, ?, 'siwe-session', 'key', ?, ?, ?)`)
          .run(chainId, B, B, PAYOUT_CONSENT_VERSION, PAYOUT_CONSENT_SHA256, now);
      });
      const client = getStore().db.$client;
      const prepare = client.prepare.bind(client);
      let writes = 0;
      vi.spyOn(client, "prepare").mockImplementation(((source: string) => {
        if (writes === 0 && source.includes("kernel_payout_bindings")) {
          writes++;
          rebindToB();
        }
        return prepare(source);
      }) as typeof client.prepare);

      const { plan, edges } = chain();
      const records = loadBondRecords(plan);
      vi.restoreAllMocks();

      // The write really landed, from the other connection, during the load.
      expect(writes).toBe(1);
      expect(second.prepare("SELECT operator_address FROM shop_kernels WHERE id = 'k-b'").get()).toEqual({ operator_address: B });

      // The loader saw one snapshot: A with A's own proof. Never A paired with B's binding.
      // Whatever its shape, b's record must not mention both A and B: one snapshot names one of them.
      const b = records.get("b") as Exclude<NodeRecord, "unreadable">;
      expect(JSON.stringify(b)).toContain(A);
      expect(JSON.stringify(b)).not.toContain(B);
      expect(b).toEqual({ kernelId: "k-b", owner: A, binding: { status: "bound", boundByWallet: A, payoutAddress: A } });
      expect(checkOperatorBonds({ plan, edges, records })).toEqual({ ok: true, entries: 3, status: "bond-terms-match-server-records" });

      // Read again after the write: B owns k-b with B's proof, so the plan naming A does not pass on it.
      const after = loadBondRecords(plan);
      expect(after.get("b")).toEqual({ kernelId: "k-b", owner: B, binding: { status: "bound", boundByWallet: B, payoutAddress: B } });
      const r = checkOperatorBonds({ plan, edges, records: after });
      expect(r.ok ? null : r.refusals).toEqual([{ code: "bond-operator-changed", nodeId: "b", jobId: `bond-plan:${A}` }]);
    } finally {
      second.close();
    }
  });
});
