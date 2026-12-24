/**
 * Operator bond terms check, run before a plan is accepted. Nothing calls it yet.
 *
 * Read-only: it compares the bond terms sealed in a compiled plan with the terms the server derives
 * from the same plan and today's bond table, then checks every job's operator against the server's
 * own kernel and payout records. It moves no tokens, writes nothing, changes no amount, and never
 * says anything about the state of a bond on chain: success only means the terms match the records.
 *
 * When today's table gives no bond entries the answer is `no-bond-required`, listing every unit with
 * an amount of zero; records are not read. When bonds are due the record checks also refuse a job
 * whose operator, or any of whose machines' recorded owners, is the plan's payer.
 *
 * Today's `OPERATOR_BOND_TABLE` from @pcc/spec is the only bond table; a caller cannot supply another.
 *
 * `checkOperatorBonds` is pure over its arguments; the one effect it may cause is calling the
 * `records` function, and only once the terms match. `loadBondRecords` is the store-backed reader:
 * it samples every node's owner and payout binding inside one read transaction, so the owner and the
 * proof it reports always come from the same snapshot.
 */
import {
  OPERATOR_BOND_TABLE,
  canonicalTopologicalOrder,
  compileOperatorBonds,
  type AcceptedPlanEdge,
  type CompiledAcceptedPlan,
  type OperatorBondEntry,
  type OperatorBondViolation,
} from "@pcc/spec";
import { sql } from "@pcc/store";
import { ownerOf } from "../auth/kernel-authority.js";
import { resolveChainConfig } from "../contracts/escrow-client.js";
import { getStore } from "../db.js";

/**
 * The kernel's payout binding on the configured chain, judged against the owner sampled with it, by
 * the same rule as `resolvePayoutBinding`: an active row whose `bound_by_wallet` is not that owner is
 * `owner_changed`; with no active row, any row at all means `revoked`, otherwise `none`.
 */
export type BindingFacts =
  | { status: "bound"; boundByWallet: string; payoutAddress: string }
  | { status: "owner_changed" | "revoked" | "none" };

export type NodeRecord =
  | {
      kernelId: string;
      /** `ownerOf(operator_address)` as sampled with `binding`; null when it names no owner. */
      owner: string | null;
      binding: BindingFacts;
    }
  | "unreadable";

/**
 * Refusal codes. Term codes compare the plan's sealed bond terms with the recomputed ones:
 *  - bond-entry-missing / -extra / -duplicate  an entry the server expects is absent, unexpected, or repeated
 *  - bond-kind-differs, bond-amount-differs, bond-job-differs, bond-operator-differs  one field differs
 *  - bond-covered-inconsistent  the covered list contradicts itself: not an array of strings, repeats a
 *                               node, names a node not in the plan, or names the entry's own node
 *  - bond-covered-differs       a consistent covered list that differs from the recomputed one
 *  - bond-funding-order-differs the order differs, repeats a job, or names a job not in the plan
 * Record codes compare every job's nodes with the server's kernel and payout records:
 *  - bond-record-unreadable     no readable record for the node
 *  - bond-operator-no-owner     the kernel's recorded operator_address names no owner
 *  - bond-operator-unproven     a bond is required and its proof is missing or revoked
 *  - bond-operator-changed      the recorded owner is not the job's operator, the binding was proven
 *                               by someone other than the recorded owner, or ownership changed
 *  - bond-operator-is-payout-wallet  the job's operator is the node's payout wallet, not its owner
 *  - bond-operator-is-buyer     the job's operator, or a machine's recorded owner, is the plan's payer
 *  - bond-mixed-operators-in-job  one job's nodes have different recorded owners
 */
export type BondRefusal =
  | {
      code:
        | "bond-entry-missing"
        | "bond-entry-extra"
        | "bond-entry-duplicate"
        | "bond-kind-differs"
        | "bond-amount-differs"
        | "bond-job-differs"
        | "bond-covered-inconsistent"
        | "bond-covered-differs"
        | "bond-operator-differs"
        | "bond-record-unreadable"
        | "bond-operator-no-owner"
        | "bond-operator-unproven"
        | "bond-operator-changed"
        | "bond-operator-is-payout-wallet";
      nodeId?: string;
      jobId?: string;
    }
  | { code: "bond-funding-order-differs"; jobId: string | null; index: number }
  | { code: "bond-mixed-operators-in-job"; jobId: string }
  /** Names the job; `nodeId` is present when a machine's recorded owner is the payer. */
  | { code: "bond-operator-is-buyer"; jobId: string; nodeId?: string }
  | { code: "bond-plan-malformed"; detail: string }
  | OperatorBondViolation;

/** One unit of a plan that owes no bond: what the bond compiler would name for it, at zero. */
export interface UnbondedUnit {
  nodeId: string;
  jobId: string;
  kind: "lead" | "unit";
  amountBaseUnits: bigint;
}

export type OperatorBondCheckResult =
  /** Today's table gives no bond entries. `units` is every unit in canonical order, each at zero. */
  | { ok: true; status: "no-bond-required"; units: UnbondedUnit[] }
  | { ok: true; entries: number; status: "bond-terms-match-server-records" }
  | { ok: false; refusals: BondRefusal[] };

export interface OperatorBondCheckInput {
  plan: CompiledAcceptedPlan;
  edges: AcceptedPlanEdge[];
  /** Server records by nodeId, or a reader for them. A reader's throw propagates. */
  records: Map<string, NodeRecord> | (() => Map<string, NodeRecord>);
}

const lower = (v: unknown): string | null => (typeof v === "string" ? v.toLowerCase() : null);

function sortRefusals(refusals: BondRefusal[]): BondRefusal[] {
  const key = (r: BondRefusal) => {
    const o = r as { code: string; jobId?: string | null; nodeId?: string };
    return [o.code, o.jobId ?? "", o.nodeId ?? "", JSON.stringify(r)];
  };
  return [...refusals].sort((x, y) => {
    const a = key(x);
    const b = key(y);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
    return 0;
  });
}

const refuse = (refusals: BondRefusal[]): OperatorBondCheckResult => ({ ok: false, refusals: sortRefusals(refusals) });

/** The structure the bond compiler indexes into without checks. Null when it is sound. */
function malformed(plan: CompiledAcceptedPlan, edges: readonly AcceptedPlanEdge[]): string | null {
  if (!Array.isArray(plan.nodeToUnit) || !Array.isArray(plan.jobs) || !Array.isArray(edges)) return "plan arrays";
  for (const j of plan.jobs as unknown[]) {
    const job = j as { jobId?: unknown; operator?: unknown; payer?: unknown } | null;
    if (!job || typeof job !== "object" || typeof job.jobId !== "string") return "job shape";
    if (typeof job.operator !== "string" || typeof job.payer !== "string") return `job operator or payer for ${job.jobId}`;
  }
  const ids = new Set<string>();
  for (const b of plan.nodeToUnit) {
    if (typeof b?.nodeId !== "string" || ids.has(b.nodeId)) return "nodeToUnit nodeId";
    ids.add(b.nodeId);
    const job = Number.isInteger(b.jobIndex) ? plan.jobs[b.jobIndex] : undefined;
    if (!job || job.jobId !== b.jobId || typeof job.operator !== "string") return `nodeToUnit job for ${b.nodeId}`;
    if (![0, 1, 2, 3].includes(b.tier)) return `nodeToUnit tier for ${b.nodeId}`;
  }
  for (const e of edges) if (!ids.has(e?.from) || !ids.has(e?.to)) return "edge names an unknown node";
  const bonds = plan.bonds as unknown;
  if (Object.hasOwn(plan, "bonds")) {
    const b = bonds as { entries?: unknown; fundingOrder?: unknown } | null;
    if (!b || typeof b !== "object" || !Array.isArray(b.entries) || !Array.isArray(b.fundingOrder)) return "bonds shape";
    for (const e of b.entries as unknown[]) {
      if (!e || typeof e !== "object" || typeof (e as { nodeId?: unknown }).nodeId !== "string") return "bonds entry shape";
    }
  }
  return null;
}

function sameStrings(a: unknown, b: readonly string[]): boolean {
  return Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
}

/** A covered list no plan could produce, whatever the recomputed list is. */
function coveredInconsistent(covered: unknown, own: string, planNodes: ReadonlySet<string>): boolean {
  if (!Array.isArray(covered) || !covered.every((x) => typeof x === "string")) return true;
  if (new Set(covered).size !== covered.length) return true;
  // A bond covers its node's ancestors; a node is never its own ancestor in a DAG.
  return covered.some((id: string) => id === own || !planNodes.has(id));
}

/** Entry-by-entry comparison of the plan's sealed terms with the server's. */
function compareTerms(
  plan: CompiledAcceptedPlan,
  expected: { fundingOrder: string[]; entries: OperatorBondEntry[] },
): BondRefusal[] {
  const out: BondRefusal[] = [];
  const actual = plan.bonds!;
  const byNode = new Map<string, OperatorBondEntry[]>();
  for (const e of actual.entries) byNode.set(e.nodeId, [...(byNode.get(e.nodeId) ?? []), e]);
  const expectedIds = new Set(expected.entries.map((e) => e.nodeId));
  for (const [nodeId, list] of byNode) {
    if (!expectedIds.has(nodeId)) out.push({ code: "bond-entry-extra", nodeId });
    else if (list.length > 1) out.push({ code: "bond-entry-duplicate", nodeId });
  }
  const jobOperator = new Map(plan.jobs.map((j) => [j.jobId, lower(j.operator)]));
  const planNodes = new Set(plan.nodeToUnit.map((b) => b.nodeId));
  for (const want of expected.entries) {
    const got = byNode.get(want.nodeId)?.[0];
    const nodeId = want.nodeId;
    if (!got) {
      out.push({ code: "bond-entry-missing", nodeId, jobId: want.jobId });
      continue;
    }
    if (got.kind !== want.kind) out.push({ code: "bond-kind-differs", nodeId });
    if (typeof got.amountBaseUnits !== "bigint" || got.amountBaseUnits !== want.amountBaseUnits) {
      out.push({ code: "bond-amount-differs", nodeId });
    }
    if (got.jobId !== want.jobId) out.push({ code: "bond-job-differs", nodeId, jobId: want.jobId });
    if (coveredInconsistent(got.covered, nodeId, planNodes)) out.push({ code: "bond-covered-inconsistent", nodeId });
    else if (!sameStrings(got.covered, want.covered)) out.push({ code: "bond-covered-differs", nodeId });
    // The entry's operator must be its job's operator: the job the server binds the node to.
    const operator = lower(got.operator);
    if (operator === null || operator !== jobOperator.get(want.jobId)) {
      out.push({ code: "bond-operator-differs", nodeId, jobId: want.jobId });
    }
  }
  const got = actual.fundingOrder as unknown[];
  const planJobs = new Set(plan.jobs.map((j) => j.jobId));
  const seen = new Set<unknown>();
  // An order that repeats a job or names one the plan lacks cannot work; name its first such slot.
  const unworkable = got.findIndex((j) => {
    const bad = typeof j !== "string" || !planJobs.has(j) || seen.has(j);
    seen.add(j);
    return bad;
  });
  if (unworkable >= 0) {
    const at = got[unworkable];
    out.push({ code: "bond-funding-order-differs", jobId: typeof at === "string" ? at : null, index: unworkable });
  } else if (!sameStrings(got, expected.fundingOrder)) {
    let index = 0;
    while (index < got.length && index < expected.fundingOrder.length && got[index] === expected.fundingOrder[index]) index++;
    const at = expected.fundingOrder[index] ?? got[index];
    out.push({ code: "bond-funding-order-differs", jobId: typeof at === "string" ? at : null, index });
  }
  return out;
}

/** Every job's nodes against the server's records. A value from the plan never fills a gap. */
function checkRecords(plan: CompiledAcceptedPlan, records: Map<string, NodeRecord>): BondRefusal[] {
  const out: BondRefusal[] = [];
  const payers = new Set(plan.jobs.map((j) => lower(j.payer)!.trim()));
  plan.jobs.forEach((job, jobIndex) => {
    const jobId = job.jobId;
    const jobOp = lower(job.operator)!.trim();
    // The buyer cannot be the operator. This refusal stands in for the job's operator comparisons.
    const jobIsBuyer = payers.has(jobOp);
    if (jobIsBuyer) out.push({ code: "bond-operator-is-buyer", jobId });
    const nodes = plan.nodeToUnit.filter((b) => b.jobIndex === jobIndex);
    const owned: { nodeId: string; owner: string; payTo: string | null; binding: BindingFacts; changed: boolean }[] = [];
    for (const b of nodes) {
      const nodeId = b.nodeId;
      const record = records.get(nodeId);
      if (record === undefined || record === "unreadable" || typeof record !== "object" || !record.binding) {
        out.push({ code: "bond-record-unreadable", nodeId, jobId });
        continue;
      }
      const owner = ownerOf(record.owner);
      if (owner === null) {
        out.push({ code: "bond-operator-no-owner", nodeId, jobId });
        continue;
      }
      if (payers.has(owner)) {
        out.push({ code: "bond-operator-is-buyer", nodeId, jobId });
        continue;
      }
      const binding = record.binding;
      // A proof counts only when it names the owner sampled with it. A binding proven by anyone else,
      // or an owner change, is a change; anything else that is not a usable proof is unproven.
      const boundBy = binding.status === "bound" ? lower(binding.boundByWallet)?.trim() ?? null : null;
      const changed = binding.status === "owner_changed" || (boundBy !== null && boundBy !== owner);
      if (!changed && boundBy === null) out.push({ code: "bond-operator-unproven", nodeId, jobId });
      owned.push({ nodeId, owner, payTo: lower(b.canonicalPlan?.payTo), binding, changed });
    }
    if (new Set(owned.map((o) => o.owner)).size > 1) {
      // The job's nodes disagree on who operates them; that refusal names the job and stands
      // in for the per-node operator comparisons, which have no single owner to compare against.
      out.push({ code: "bond-mixed-operators-in-job", jobId });
      return;
    }
    if (jobIsBuyer) return;
    for (const { nodeId, owner, payTo, binding, changed } of owned) {
      // Proven: bound, by the sampled owner, who is also the job's operator. An unproven binding was
      // refused above; it is not also a change unless the owner differs from the job's operator.
      if (!changed && owner === jobOp) continue;
      const boundPayout = binding.status === "bound" ? lower(binding.payoutAddress) : null;
      const isPayoutWallet = jobOp !== owner && (jobOp === payTo || jobOp === boundPayout);
      out.push({ code: isPayoutWallet ? "bond-operator-is-payout-wallet" : "bond-operator-changed", nodeId, jobId });
    }
  });
  return out;
}

export function checkOperatorBonds(input: OperatorBondCheckInput): OperatorBondCheckResult {
  const { plan, edges, records } = input;
  const table = OPERATOR_BOND_TABLE;
  const bad = malformed(plan, edges);
  if (bad) return refuse([{ code: "bond-plan-malformed", detail: bad }]);
  const nodeIds = plan.nodeToUnit.map((b) => b.nodeId);
  const order = canonicalTopologicalOrder(nodeIds, edges);
  if (!order) return refuse([{ code: "bond-plan-malformed", detail: "edges contain a cycle" }]);

  const compiled = compileOperatorBonds({ order, edges, jobs: plan.jobs, nodeToUnit: plan.nodeToUnit }, table);
  if (!compiled.ok) return refuse(compiled.violations);
  const expected = compiled.bonds;
  const present = Object.hasOwn(plan, "bonds");

  if (!expected) {
    if (!present) return { ok: true, status: "no-bond-required", units: unbondedUnits(plan, order, edges, table) };
    const extra: BondRefusal[] = plan.bonds!.entries.map((e) => ({ code: "bond-entry-extra" as const, nodeId: e.nodeId }));
    return refuse(extra.length ? extra : [{ code: "bond-entry-extra" }]);
  }
  if (!present) {
    return refuse(expected.entries.map((e) => ({ code: "bond-entry-missing" as const, nodeId: e.nodeId, jobId: e.jobId })));
  }

  const termRefusals = compareTerms(plan, expected);
  if (termRefusals.length) return refuse(termRefusals);

  const recordRefusals = checkRecords(plan, typeof records === "function" ? records() : records);
  if (recordRefusals.length) return refuse(recordRefusals);
  return { ok: true, entries: expected.entries.length, status: "bond-terms-match-server-records" };
}

/** Every unit in canonical order with the kind the bond compiler would give it, at zero. */
function unbondedUnits(
  plan: CompiledAcceptedPlan,
  order: readonly string[],
  edges: readonly AcceptedPlanEdge[],
  table: typeof OPERATOR_BOND_TABLE,
): UnbondedUnit[] {
  const bindings = new Map(plan.nodeToUnit.map((b) => [b.nodeId, b]));
  const nonSinks = new Set(edges.map((e) => e.from));
  return order.map((nodeId) => {
    const b = bindings.get(nodeId)!;
    const kind = !nonSinks.has(nodeId) && table[b.tier as 0 | 1 | 2 | 3].lead > 0n ? "lead" : "unit";
    return { nodeId, jobId: b.jobId, kind, amountBaseUnits: 0n };
  });
}

/**
 * The server's records for every node of a plan: capability row -> kernel row -> payout binding on
 * the configured chain. Every read happens inside one read transaction, so each node's owner and its
 * binding come from the same snapshot. A store error propagates; a missing row makes that node
 * "unreadable".
 */
export function loadBondRecords(plan: CompiledAcceptedPlan): Map<string, NodeRecord> {
  const { db } = getStore();
  const chainId = resolveChainConfig().chain.id;
  return db.transaction((tx) => {
    const out = new Map<string, NodeRecord>();
    for (const b of plan.nodeToUnit) {
      const capabilityId = b.canonicalPlan.capability.id;
      const capability = tx.get<{ kernel_id: string } | undefined>(sql`SELECT kernel_id FROM capabilities WHERE id = ${capabilityId}`);
      const kernel = capability
        ? tx.get<{ id: string; operator_address: string } | undefined>(sql`SELECT id, operator_address FROM shop_kernels
          WHERE id = ${capability.kernel_id}`)
        : undefined;
      if (!kernel) {
        out.set(b.nodeId, "unreadable");
        continue;
      }
      const owner = ownerOf(kernel.operator_address);
      const active = tx.get<{ bound_by_wallet: string; payout_address: string } | undefined>(sql`SELECT bound_by_wallet,
        payout_address FROM kernel_payout_bindings WHERE kernel_id = ${kernel.id} AND chain_id = ${chainId} AND revoked_at IS NULL`);
      let binding: BindingFacts;
      if (active && active.bound_by_wallet === owner) {
        binding = { status: "bound", boundByWallet: active.bound_by_wallet, payoutAddress: active.payout_address };
      } else if (active) {
        binding = { status: "owner_changed" };
      } else {
        const any = tx.get<{ id: string } | undefined>(sql`SELECT id FROM kernel_payout_bindings
          WHERE kernel_id = ${kernel.id} AND chain_id = ${chainId} LIMIT 1`);
        binding = { status: any ? "revoked" : "none" };
      }
      out.set(b.nodeId, { kernelId: kernel.id, owner, binding });
    }
    return out;
  });
}
