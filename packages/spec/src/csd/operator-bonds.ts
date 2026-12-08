import type { Address } from "../types/common.js";
import type { AcceptedPlanEdge, CompiledJob, NodeUnitBinding } from "./accepted-plan-compiler.js";

export type OperatorBondTable = Readonly<Record<0 | 1 | 2 | 3, Readonly<{ lead: bigint; unit: bigint }>>>;

/** Settlement-token base units. Changing these amounts is a separate operator decision. */
export const OPERATOR_BOND_TABLE: OperatorBondTable = Object.freeze({
  0: Object.freeze({ lead: 0n, unit: 0n }),
  1: Object.freeze({ lead: 0n, unit: 0n }),
  2: Object.freeze({ lead: 0n, unit: 0n }),
  3: Object.freeze({ lead: 0n, unit: 0n }),
});

export const MAX_BOND_COVERED = 64;

export interface OperatorBondEntry {
  nodeId: string;
  jobId: string;
  operator: Address;
  kind: "lead" | "unit";
  amountBaseUnits: bigint;
  covered: string[];
}

export interface OperatorBondTerms {
  fundingOrder: string[];
  entries: OperatorBondEntry[];
}

export type OperatorBondViolation =
  | { code: "bond-funding-cycle"; leads: string[] }
  | { code: "bond-covered-limit"; nodeId: string; count: number };

/** Pure naming and ordering over a validated DAG. Amounts come only from the supplied table. */
export function compileOperatorBonds(
  p: { order: readonly string[]; edges: readonly AcceptedPlanEdge[]; jobs: readonly CompiledJob[]; nodeToUnit: readonly NodeUnitBinding[] },
  table: OperatorBondTable,
): { ok: true; bonds?: OperatorBondTerms } | { ok: false; violations: OperatorBondViolation[] } {
  const bindings = new Map(p.nodeToUnit.map((b) => [b.nodeId, b]));
  const parents = new Map(p.order.map((id) => [id, [] as string[]]));
  const nonSinks = new Set(p.edges.map((e) => e.from));
  for (const e of p.edges) parents.get(e.to)!.push(e.from);
  const entries: OperatorBondEntry[] = [];
  const violations: OperatorBondViolation[] = [];
  for (const nodeId of p.order) {
    const b = bindings.get(nodeId)!;
    const amounts = table[b.tier as 0 | 1 | 2 | 3];
    const kind = !nonSinks.has(nodeId) && amounts.lead > 0n ? "lead" : "unit";
    const amountBaseUnits = amounts[kind];
    if (amountBaseUnits <= 0n) continue;
    const ancestors = new Set<string>();
    if (kind === "lead") {
      const pending = [...parents.get(nodeId)!];
      while (pending.length) {
        const id = pending.pop()!;
        if (ancestors.has(id)) continue;
        ancestors.add(id);
        pending.push(...parents.get(id)!);
      }
    }
    const covered = p.order.filter((id) => ancestors.has(id));
    if (covered.length > MAX_BOND_COVERED) violations.push({ code: "bond-covered-limit", nodeId, count: covered.length });
    entries.push({ nodeId, jobId: b.jobId, operator: p.jobs[b.jobIndex]!.operator, kind, amountBaseUnits, covered });
  }
  if (!entries.length) return { ok: true };

  const predecessors = p.jobs.map(() => new Set<number>());
  for (const e of entries) {
    if (e.kind !== "lead") continue;
    const main = bindings.get(e.nodeId)!.jobIndex;
    for (const id of e.covered) {
      const upstream = bindings.get(id)!.jobIndex;
      if (upstream !== main) predecessors[main]!.add(upstream);
    }
  }
  // Scan in job-index order on each step: a newly ready smaller job wins the next tie.
  const unordered = new Set(p.jobs.map((_, i) => i));
  const fundingOrder: string[] = [];
  while (unordered.size) {
    const ready = [...unordered].find((i) => [...predecessors[i]!].every((j) => !unordered.has(j)));
    if (ready === undefined) break;
    unordered.delete(ready);
    fundingOrder.push(p.jobs[ready]!.jobId);
  }
  if (unordered.size) {
    const path: number[] = [];
    let at = Math.min(...unordered);
    while (!path.includes(at)) {
      path.push(at);
      at = Math.min(...[...predecessors[at]!].filter((i) => unordered.has(i)));
    }
    const leads = path.slice(path.indexOf(at)).map((i) => p.jobs[i]!.operator.toLowerCase()).sort();
    violations.push({ code: "bond-funding-cycle", leads });
  }
  return violations.length ? { ok: false, violations } : { ok: true, bonds: { fundingOrder, entries } };
}
