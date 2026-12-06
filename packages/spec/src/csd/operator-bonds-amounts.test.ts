import { beforeEach, describe, it, expect, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha256";
import { compileAcceptedPlan, acceptedDealPreimage, type AcceptedPlanInput } from "./accepted-plan-compiler.js";
import { OPERATOR_BOND_TABLE, type OperatorBondTable } from "./operator-bonds.js";
vi.mock("./operator-bonds.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./operator-bonds.js")>(),
  OPERATOR_BOND_TABLE: { 0: { lead: 0n, unit: 0n }, 1: { lead: 0n, unit: 0n }, 2: { lead: 0n, unit: 0n }, 3: { lead: 0n, unit: 0n } },
}));
function amounts(lead: bigint, unit: bigint) {
  for (const t of [0, 1, 2, 3] as const) Object.assign(OPERATOR_BOND_TABLE[t], { lead, unit });
}
beforeEach(() => amounts(100n, 10n));

const addr = (i: number) => `0x${i.toString(16).padStart(40, "0")}` as `0x${string}`;
const digest = `0x${"01".repeat(32)}`;
type N = [id: string, operator: number, tier?: number];
function input(nodes: N[], edges: [string, string][] = []): AcceptedPlanInput {
  return {
    planId: "bond-plan", requestId: "bond-request", payer: addr(255), currency: "USDC",
    feeBps: 0, feeRecipient: addr(0), reclaimAt: 1_900_000_000n,
    reservation: { reservationId: "reservation", requestId: "bond-request", currency: "USDC", maxAmountBaseUnits: 1_000_000_000n },
    nodes: nodes.map(([nodeId, op, tier = 0]) => ({
      nodeId, capabilityId: `cap-${nodeId}`, capabilityType: "document-printing", csd: "document-print-and-mail",
      tierKey: `tier${tier}`, operator: addr(op), payoutAddress: addr(op), grossBaseUnits: 1_000_000n,
      matchedCapabilityDigest: digest, committedProgramHash: tier ? digest : null, evidenceRequirements: [],
    })),
    edges: edges.map(([from, to]) => ({ from, to })),
  };
}
const compile = (p: AcceptedPlanInput) => compileAcceptedPlan(p, { assertProgramForTier: () => ({ ok: true }) });
function success(p: AcceptedPlanInput) {
  const r = compile(p);
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.plan;
}
const chainPlan = () => input([["a", 1], ["b", 2], ["c", 3]], [["a", "b"], ["b", "c"]]);
const diamond = () => input([["a", 4], ["b", 2], ["c", 3], ["d", 4]], [["a", "b"], ["a", "c"], ["b", "d"], ["c", "d"]]);
const twoSinks = () => input([["a", 3], ["b", 1], ["c", 2]], [["a", "b"], ["a", "c"]]);
const twoCycle = () => input([["a1", 1], ["b1", 2], ["a2", 1], ["b2", 2]], [["a1", "b2"], ["b1", "a2"]]);
const threeCycle = () => input([["a1", 1], ["b1", 2], ["c1", 3], ["a2", 1], ["b2", 2], ["c2", 3]], [["b1", "a2"], ["c1", "b2"], ["a1", "c2"]]);
const wide = (n: number) => input(
  [...Array.from({ length: n }, (_, i): N => [`n${String(i).padStart(3, "0")}`, 2 + Math.floor(i / 16)]), ["sink", 1]],
  Array.from({ length: n }, (_, i) => [`n${String(i).padStart(3, "0")}`, "sink"]),
);
function shuffled(p: AcceptedPlanInput): AcceptedPlanInput {
  return { ...p, nodes: [...p.nodes].reverse(), edges: [...p.edges].reverse() };
}

function terms(p: AcceptedPlanInput) {
  const result = success(p);
  expect(result.bonds).toBeDefined();
  return result.bonds!;
}
describe("B1 main units and ancestor coverage", () => {
  it("B1 chain leads back sinks and non-sinks carry only unit bonds", () => {
    expect(terms(chainPlan()).entries).toEqual([
      { nodeId: "a", jobId: `bond-plan:${addr(1)}`, operator: addr(1), kind: "unit", amountBaseUnits: 10n, covered: [] },
      { nodeId: "b", jobId: `bond-plan:${addr(2)}`, operator: addr(2), kind: "unit", amountBaseUnits: 10n, covered: [] },
      { nodeId: "c", jobId: `bond-plan:${addr(3)}`, operator: addr(3), kind: "lead", amountBaseUnits: 100n, covered: ["a", "b"] },
    ]);
  });
  it("B1 diamond covers all ancestors including own upstream units in canonical order", () => {
    const p = diamond();
    const b = terms(p);
    expect(b.entries.map((e) => [e.nodeId, e.kind, e.covered])).toEqual([
      ["a", "unit", []], ["b", "unit", []], ["c", "unit", []], ["d", "lead", ["a", "b", "c"]],
    ]);
    expect(terms(shuffled(p))).toEqual(b);
  });
  it("B1 one node covers nothing and zero lead falls back to unit", () => {
    const p = input([["only", 1]]);
    expect(terms(p).entries).toEqual([{ nodeId: "only", jobId: `bond-plan:${addr(1)}`, operator: addr(1), kind: "lead", amountBaseUnits: 100n, covered: [] }]);
    amounts(0n, 10n);
    expect(terms(p).entries).toEqual([{ nodeId: "only", jobId: `bond-plan:${addr(1)}`, operator: addr(1), kind: "unit", amountBaseUnits: 10n, covered: [] }]);
  });
});
it("B2 two sinks carry separate leads covering their shared ancestor", () => {
  expect(terms(twoSinks()).entries.filter((e) => e.kind === "lead")).toEqual([
    { nodeId: "b", jobId: `bond-plan:${addr(1)}`, operator: addr(1), kind: "lead", amountBaseUnits: 100n, covered: ["a"] },
    { nodeId: "c", jobId: `bond-plan:${addr(2)}`, operator: addr(2), kind: "lead", amountBaseUnits: 100n, covered: ["a"] },
  ]);
});
it("B4 every tier and kind uses its table amount and seals decimal amounts and lowercase operators", () => {
  const p = input(Array.from({ length: 8 }, (_, i): N => [`n${i}`, i + 10, i % 4]), [["n0", "n4"], ["n1", "n5"], ["n2", "n6"], ["n3", "n7"]]);
  p.nodes.forEach((n) => { n.operator = n.operator.toUpperCase().replace("0X", "0x") as `0x${string}`; });
  amounts(0n, 0n);
  const zero = success(p);
  expect(Object.hasOwn(zero, "bonds")).toBe(false);
  const table: OperatorBondTable = { 0: { lead: 101n, unit: 11n }, 1: { lead: 202n, unit: 22n }, 2: { lead: 303n, unit: 33n }, 3: { lead: 404n, unit: 44n } };
  for (const t of [0, 1, 2, 3] as const) Object.assign(OPERATOR_BOND_TABLE[t], table[t]);
  const bonded = success(p);
  const entries = bonded.bonds!.entries;
  expect(entries).toHaveLength(8);
  entries.forEach((e, i) => {
    expect(e.nodeId).toBe(`n${i}`);
    expect(e.kind).toBe(i < 4 ? "unit" : "lead");
    expect(e.amountBaseUnits).toBe(table[(i % 4) as 0 | 1 | 2 | 3][i < 4 ? "unit" : "lead"]);
  });
  const preimage = acceptedDealPreimage(bonded);
  expect(JSON.parse(preimage).bonds).toEqual({
    fundingOrder: bonded.bonds!.fundingOrder,
    entries: entries.map((e) => ({ ...e, operator: e.operator.toLowerCase(), amountBaseUnits: String(e.amountBaseUnits) })),
  });
  expect(bonded.acceptedDealDigest).not.toBe(zero.acceptedDealDigest);
  expect(bonded.acceptedDealDigest).toBe(`0x${Array.from(sha256(new TextEncoder().encode(preimage)), (x) => x.toString(16).padStart(2, "0")).join("")}`);
  expect(bonded.totalObligationBaseUnits).toBe(zero.totalObligationBaseUnits);
});
it("B4 preimage preserves canonical covered order and funding order when both differ from sorted order", () => {
  const plan = success(input([["b", 2], ["a", 3], ["z", 1]], [["b", "a"], ["a", "z"]]));
  const bonds = plan.bonds!;
  const z = bonds.entries.find((e) => e.nodeId === "z")!;
  expect(z.covered).toEqual(["b", "a"]);
  expect(z.amountBaseUnits).toBe(100n);
  expect(bonds.entries.filter((e) => e.kind === "unit").map((e) => e.amountBaseUnits)).toEqual([10n, 10n]);
  expect(plan.jobs.map((j) => j.jobId)).toEqual([1, 2, 3].map((i) => `bond-plan:${addr(i)}`));
  expect(bonds.fundingOrder).toEqual([2, 3, 1].map((i) => `bond-plan:${addr(i)}`));
  const preimage = JSON.parse(acceptedDealPreimage(plan));
  expect(preimage.bonds.fundingOrder).toEqual(bonds.fundingOrder);
  expect(preimage.bonds.entries.find((e: { nodeId: string }) => e.nodeId === "z").covered).toEqual(z.covered);
});
it("B4 unit-only bonds impose no constraints even on the two-lead cycle", () => {
  amounts(0n, 19n);
  for (const p of [twoCycle(), twoSinks()]) {
    const result = success(p);
    expect(result.bonds!.entries.every((e) => e.kind === "unit" && e.amountBaseUnits === 19n && e.covered.length === 0)).toBe(true);
    expect(result.bonds!.fundingOrder).toEqual(result.jobs.map((j) => j.jobId));
  }
});
it("B5 covered jobs precede leads and ready ties follow job index", () => {
  const p = input([["a", 4], ["b", 1], ["c", 2], ["z", 3]], [["a", "b"], ["a", "c"]]);
  const result = success(p);
  expect(result.bonds!.fundingOrder).toEqual([3, 4, 1, 2].map((i) => `bond-plan:${addr(i)}`));
  expect(new Set(result.bonds!.fundingOrder).size).toBe(result.jobs.length);
  for (const e of result.bonds!.entries.filter((e) => e.kind === "lead")) for (const id of e.covered) {
    const upstream = result.nodeToUnit.find((u) => u.nodeId === id)!;
    if (upstream.jobId !== e.jobId) expect(result.bonds!.fundingOrder.indexOf(upstream.jobId)).toBeLessThan(result.bonds!.fundingOrder.indexOf(e.jobId));
  }
  expect(success(shuffled(p))).toEqual(result);
});
it.each([["two", twoCycle, [1, 2]], ["three", threeCycle, [1, 2, 3]]] as const)("B5 refuses a %s-lead cycle with stable sorted operators", (_, make, ops) => {
  const p = make();
  const mixed = (op: string) => `0x${"Ab".repeat(18)}${op.slice(-4)}` as `0x${string}`;
  p.nodes.forEach((n) => { n.operator = mixed(n.operator); });
  const refusal = { ok: false, violations: [{ code: "bond-funding-cycle", leads: ops.map((i) => mixed(addr(i)).toLowerCase()) }] };
  expect(compile(p)).toEqual(refusal);
  expect(compile(shuffled(p))).toEqual(refusal);
});
it("B5 chooses one cycle and excludes a downstream tail", () => {
  const p = input([["tail", 1], ["a1", 2], ["a2", 2], ["b1", 3], ["b2", 3], ["x1", 4], ["x2", 4], ["y1", 5], ["y2", 5]],
    [["a1", "b2"], ["b1", "a2"], ["a1", "tail"], ["x1", "y2"], ["y1", "x2"]]);
  expect(compile(p)).toEqual({ ok: false, violations: [{ code: "bond-funding-cycle", leads: [addr(2), addr(3)] }] });
  expect(compile(shuffled(p))).toEqual(compile(p));
});
it("B5 accepts 64 ancestors and refuses 65 with a stable count", () => {
  expect(terms(wide(64)).entries.find((e) => e.nodeId === "sink")!.covered).toHaveLength(64);
  const refusal = { ok: false, violations: [{ code: "bond-covered-limit", nodeId: "sink", count: 65 }] };
  expect(compile(wide(65))).toEqual(refusal);
  expect(compile(shuffled(wide(65)))).toEqual(refusal);
});
