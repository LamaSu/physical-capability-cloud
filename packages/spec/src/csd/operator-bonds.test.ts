import { describe, it, expect } from "vitest";
import { compileAcceptedPlan, acceptedDealPreimage, type AcceptedPlanInput } from "./accepted-plan-compiler.js";
import { OPERATOR_BOND_TABLE, MAX_BOND_COVERED } from "./operator-bonds.js";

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

describe("B3 shipped zero amounts", () => {
  it("B3 freezes the table and all eight zero amounts", () => {
    expect(MAX_BOND_COVERED).toBe(64);
    expect(Object.isFrozen(OPERATOR_BOND_TABLE)).toBe(true);
    expect(Object.keys(OPERATOR_BOND_TABLE)).toEqual(["0", "1", "2", "3"]);
    for (const entry of Object.values(OPERATOR_BOND_TABLE)) {
      expect(entry).toEqual({ lead: 0n, unit: 0n });
      expect(Object.isFrozen(entry)).toBe(true);
    }
  });
  it.each([
    ["chain", chainPlan], ["diamond with own upstream unit", diamond], ["one node", () => input([["a", 1]])],
    ["two sinks", twoSinks], ["two-lead cycle", twoCycle], ["three-lead cycle", threeCycle],
    ["64 ancestors", () => wide(64)], ["65 ancestors", () => wide(65)],
    ["funding order ties", () => input([["a", 4], ["b", 1], ["c", 2], ["z", 3]], [["a", "b"], ["a", "c"]])],
    ["competing cycles and a tail", () => input([["tail", 1], ["a1", 2], ["a2", 2], ["b1", 3], ["b2", 3], ["x1", 4], ["x2", 4], ["y1", 5], ["y2", 5]],
      [["a1", "b2"], ["b1", "a2"], ["a1", "tail"], ["x1", "y2"], ["y1", "x2"]])],
  ] as const)("B3 omits bonds and accepts %s", (_, make) => {
    const p = make();
    const result = success(p);
    expect(Object.hasOwn(result, "bonds")).toBe(false);
    expect(Object.hasOwn(JSON.parse(acceptedDealPreimage(result)), "bonds")).toBe(false);
    expect(success(shuffled(p))).toEqual(result);
  });
});
