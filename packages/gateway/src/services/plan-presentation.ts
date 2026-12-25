/**
 * PlanPresentation (product pack section 5, item 1): the typed read model a UI or an agent renders for
 * a caller-authored plan. It is built ONLY from server truth: the submission as proposed, R10's
 * verdicts, the seam's refusal or compiled deal, and the reservation store's seal record. It is
 * separate from the settlement encoding — nothing here is hashed, signed or funded — and it offers no
 * way to accept a plan (item 7): acceptance is the seam plus the reservation consume, server-side.
 *
 * Authority is assigned HERE, by the server, never taken from content (product invariant 2 and the
 * five-layer rule). `layer` is "B" (accepted deal) only when ALL of these hold; otherwise it is "C":
 *  - the outcome belongs to THIS submission: its `submissionDigest` equals the digest of the submission
 *    being displayed (so a genuine sealed outcome cannot be paired with a different submission);
 *  - the compiled plan is intact: `acceptedDealDigest` is re-derived from an owned copy of the plan and
 *    must equal the one it carries, and the plan is bound to the submission's request, reservation
 *    and plan id, and to exactly its node set;
 *  - each node's execution contract is the one its planHash names, and agrees with its binding (step,
 *    operator, tier, program) and its unit (amount, currency, decimals);
 *  - R10's verdicts are exactly one per submitted node, and a refusal's nested verdicts are exactly the
 *    top-level ones that are not current;
 *  - the acceptance-time live terms shown beside a deal are the deal's own (price in exact base units,
 *    currency, operator, tier, capability identity);
 *  - the seal record names this reservation and exactly this deal digest.
 *
 * Every input is read ONCE into owned, validated data (the review pattern of #351/#355/#356). A
 * malformed input never throws: the presentation is `state: "invalid"` with a reason, Layer C, and
 * shows no nodes, money or deal — it never mixes data from inputs that do not agree.
 *
 * Node identity is the caller's node id, carried unchanged through every state (item 2):
 * proposed -> current | stale (diffs + the live re-quote) | refused -> compiled -> sealed, and into
 * the execution unit (job, milestone, stepId).
 */

import {
  acceptedDealDigest,
  copyPlanJson,
  planHashOf,
  type CanonicalPlan,
  type CompiledAcceptedPlan,
  type CompiledJob,
  type NodeUnitBinding,
  type PayoutEntry,
  type PlanJsonObject,
  type UnitConfigInput,
} from "@pcc/spec";
import { planIdForReservation, snapshotSubmission, submissionDigest, type ExternalPlanSubmission, type SeamResult, type SubmissionSnapshot } from "./external-plan-seam.js";
import type { SnapshotField } from "./plan-snapshot-revalidation.js";

export type PlanState = "proposed" | "needs-requote" | "refused" | "compiled" | "sealed" | "invalid";

export type PlanNodeState =
  | "proposed"
  | "current"
  | "stale"
  | "missing"
  | "unavailable"
  | "unpriceable"
  | "incompatible"
  | "invalid-claim"
  | "compiled"
  | "sealed";

export type InvalidReason =
  | "malformed-input"
  | "malformed-submission"
  | "submission-mismatch"
  | "malformed-outcome"
  | "plan-integrity"
  | "plan-binding";

/** Money as exact base units, rendered as strings (never a float) with the token's decimals. */
export interface Money {
  baseUnits: string;
  currency: string;
  decimals: number;
}

/** The server's live terms for a node, as displayed. */
export interface LiveView {
  capabilityType: string;
  kernelId: string;
  kernelStatus: string;
  csd: string;
  operator: string;
  priceDecimal: string;
  currency: string;
  assuranceTiers: number[];
  matchedCapabilityDigest: string;
}

export interface DiffView {
  field: SnapshotField;
  claimed: string;
  live: string;
}

export interface PlanNodePresentation {
  nodeId: string;
  capabilityId: string;
  state: PlanNodeState;
  /** What the caller proposed (Layer C, the caller's belief). */
  proposed: { price: string; currency: string; tierKey: string; kernelId: string; operator: string };
  /** The server's live terms, when R10 re-read them. */
  live?: LiveView;
  /** What changed between the proposal and the live row (item 5). */
  diffs?: DiffView[];
  /** Why the node cannot be accepted, for missing/unavailable/unpriceable/incompatible/invalid-claim. */
  reason?: string;
  /** The execution unit this node became, once compiled (item 2's last step). */
  unit?: { jobId: string; milestoneIndex: number; stepId: string; stepIdBytes32: string; tier: number; committedProgramHash: string | null };
  /** The unit's money, once compiled. */
  money?: { gross: Money; fee: Money; net: Money; payouts: Array<{ recipient: string; amount: Money }> };
  /**
   * What the unit runs ON, once compiled (N25): the node's execution inputs and constraints as the deal
   * seals them, and the planHash VCR recomputes. From the intact, bound plan, never the proposal. The
   * inputs are still the CALLER's content: sealed as what was agreed, not facts PCC verified. Render
   * them as data.
   */
  execution?: { planHash: string; inputs: PlanJsonObject; constraints: PlanJsonObject };
  /**
   * Evidence strength actually committed for this node (item 6): tier, program hash, and the evidence
   * required at that tier. Taken ONLY from the intact, bound plan's `canonicalPlan.assurance` — never
   * the proposal — so a caller cannot claim strength it did not earn. Evidence entries keep the
   * canonicalPlan's order; `requirementId` is not copied, since it is a non-semantic label.
   */
  assurance?: { tier: number; program: string | null; evidence: Array<{ evidenceTypeId: string; tier: number }> };
}

export interface PlanPresentation {
  schema: "pcc.plan-presentation.v1";
  /** "B" only for an intact plan, bound to this submission, whose digest the store sealed; else "C". */
  layer: "B" | "C";
  state: PlanState;
  /** Present only when `state` is "invalid": nothing else is shown then. */
  invalid?: { reason: InvalidReason };
  requestId: string | null;
  reservationId: string | null;
  planId?: string;
  /** Server time of the evaluation: the quote timestamp for every `live` block (item 4). */
  asOf: string;
  nodes: PlanNodePresentation[];
  edges: Array<{ from: string; to: string }>;
  /**
   * Preview facts PCC has no trusted source for (item 6): named honestly so a UI renders "unknown" and
   * never invents one. Always present, in every state. Today that is exactly `["time-estimate"]`.
   */
  unknowns: string[];
  /** Totals and obligations of the compiled deal (item 6); absent before compilation. */
  preview?: {
    gross: Money;
    fee: Money;
    net: Money;
    payoutsByRecipient: Array<{ recipient: string; amount: Money }>;
    tierByNode: Array<{ nodeId: string; tier: number }>;
    reclaimAt: string;
  };
  /**
   * The reservation's expiry (item 6), shown only when the caller supplied a `reservation` naming
   * THIS submission's reservation (see `PresentPlanArgs.reservation`). Absent when no reservation was
   * supplied.
   */
  expiry?: {
    /** ISO 8601 of the reservation's `expiresAt`. */
    reservationExpiresAt: string;
    /** The compiled deal's reclaim time — the same string as `preview.reclaimAt`. Present only once compiled. */
    reclaimAt?: string;
  };
  /** The compiled deal's commitments (item 8): immutable once sealed. */
  deal?: {
    acceptedDealDigest: string;
    compositionRoot: string;
    capabilityContractRoot: string;
    agreementHash: string | null;
    economicTermsHash: string | null;
    rightsTermsHash: string | null;
    sealed: boolean;
  };
  /** Why the seam refused, normalized (never the caller's own structure). */
  refusal?: { stage: string; reason?: string; nodeId?: string; codes?: string[] };
}

/** What the reservation store holds after the atomic consume (R13). */
export interface SealRecord {
  reservationId: string;
  acceptedDealDigest: string;
}

/**
 * The reservation store's expiry preview (item 6): a minimal, server-truth projection — deliberately
 * NOT the full store record (no principal, payer, state — the seam already enforces those).
 */
export interface ReservationWindow {
  reservationId: string;
  /** Unix seconds. */
  expiresAt: number;
}

export interface PresentPlanArgs {
  submission: ExternalPlanSubmission;
  /** The seam's answer for THIS submission, once evaluated. */
  outcome?: SeamResult;
  /** The store's seal record for the submission's reservation, if the consume has happened (R13). */
  sealed?: SealRecord | null;
  /**
   * The reservation store's live expiry for the submission's reservation, if supplied (item 6). Must
   * name the SAME reservation as the submission; a mismatch or malformed window makes the whole
   * presentation `invalid` (never mixed in, like the deal's own binding).
   */
  reservation?: ReservationWindow | null;
  /** Server time of the evaluation, ISO 8601. */
  asOf: string;
}

// ── Read-once validation. Any failure below throws inside `presentPlan`'s single catch, which does
//    not inspect what was thrown and returns an "invalid" presentation. ──────────────────────────

function fail(): never {
  throw new Error("invalid");
}
function need(ok: boolean): void {
  if (!ok) fail();
}
function obj(x: unknown): Record<string, unknown> {
  need(typeof x === "object" && x !== null);
  return x as Record<string, unknown>;
}
function isStr(x: unknown): x is string {
  return typeof x === "string";
}
function isBig(x: unknown): x is bigint {
  return typeof x === "bigint";
}
function isInt(x: unknown, lo: number, hi: number): x is number {
  return typeof x === "number" && Number.isInteger(x) && x >= lo && x <= hi;
}
function str(x: unknown): string {
  need(isStr(x));
  return x as string;
}
function strOrNull(x: unknown): string | null {
  need(x === null || isStr(x));
  return x as string | null;
}
/** A list's items, its length read once and bounded, each item read once. */
function listOf<T>(x: unknown, max: number, item: (v: unknown) => T): T[] {
  need(Array.isArray(x));
  const n: unknown = (x as unknown[]).length;
  need(isInt(n, 0, max));
  const out: T[] = [];
  for (let i = 0; i < (n as number); i++) out.push(item((x as unknown[])[i]));
  return out;
}

/**
 * `{ reservationId, expiresAt }` if well-formed (non-empty id; expiresAt a non-negative safe integer,
 * unix seconds); else null. Never throws — unlike the shape-readers above, a malformed `reservation`
 * arg is a MISMATCH-style refusal ("plan-binding"), not a generic parse failure, because it is checked
 * against another already-trusted input (the submission's own reservationId), exactly like the plan's
 * own binding check.
 */
/** The largest unix time (seconds) an ECMAScript Date can hold: 8.64e15 ms. */
const MAX_RENDERABLE_UNIX_SECONDS = 8_640_000_000_000;

function readReservationWindow(x: unknown): ReservationWindow | null {
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  const reservationId = o.reservationId;
  const expiresAt = o.expiresAt;
  if (typeof reservationId !== "string" || reservationId.length === 0) return null;
  // Bounded by what a Date can render (8.64e15 ms), so a window that validates here can always be shown.
  if (!isInt(expiresAt, 0, MAX_RENDERABLE_UNIX_SECONDS)) return null;
  return { reservationId, expiresAt };
}

const VERDICT_STATUSES = new Set(["current", "stale", "missing", "unavailable", "unpriceable", "incompatible", "invalid-claim"]);
const DIFF_FIELDS = new Set(["capabilityType", "csd", "currency", "kernelId", "kitDigest", "matchedCapabilityDigest", "operator", "price", "tier"]);
const REFUSAL_STAGES = new Set(["submission", "reservation", "revalidation", "currency", "tier", "program", "evidence", "compile", "economics"]);

function readLive(x: unknown): LiveView {
  const o = obj(x);
  return {
    capabilityType: str(o.capabilityType),
    kernelId: str(o.kernelId),
    kernelStatus: str(o.kernelStatus),
    csd: str(o.csd),
    operator: str(o.operator),
    priceDecimal: str(o.priceDecimal),
    currency: str(o.currency),
    assuranceTiers: listOf(o.assuranceTiers, 4, (t) => {
      need(isInt(t, 0, 3));
      return t as number;
    }),
    matchedCapabilityDigest: str(o.matchedCapabilityDigest),
  };
}

type VerdictView =
  /** `tier` and `gross` are R10's exact resolved terms (not displayed): what an accepted deal is checked against. */
  | { nodeId: string; status: "current"; live: LiveView; tier: number; gross: bigint }
  | { nodeId: string; status: "stale"; live: LiveView; diffs: DiffView[] }
  | { nodeId: string; status: Exclude<PlanNodeState, "proposed" | "current" | "stale" | "compiled" | "sealed">; reason: string };

function readVerdict(x: unknown): VerdictView {
  const o = obj(x);
  const nodeId = str(o.nodeId);
  const status = str(o.status);
  need(VERDICT_STATUSES.has(status)); // a forged status such as "sealed" is refused
  if (status === "current") {
    const resolved = o.resolved;
    const live = readLive(resolved);
    const exact = obj(resolved);
    const tier = exact.tier;
    const gross = exact.grossBaseUnits;
    need(isInt(tier, 0, 3) && isBig(gross) && gross >= 0n);
    return { nodeId, status, live, tier: tier as number, gross: gross as bigint };
  }
  if (status === "stale") {
    return {
      nodeId,
      status,
      live: readLive(o.live),
      diffs: listOf(o.diffs, 16, (d) => {
        const r = obj(d);
        const field = str(r.field);
        need(DIFF_FIELDS.has(field));
        return { field: field as SnapshotField, claimed: str(r.claimed), live: str(r.live) };
      }),
    };
  }
  return { nodeId, status: status as Exclude<VerdictView["status"], "current" | "stale">, reason: str(o.reason) };
}

function readPayout(x: unknown): PayoutEntry {
  const o = obj(x);
  const recipient = str(o.recipient);
  const amount = o.amount;
  need(isBig(amount));
  return { recipient: recipient as PayoutEntry["recipient"], amount: amount as bigint };
}

function readUnit(x: unknown): UnitConfigInput {
  const o = obj(x);
  const u = {
    milestoneIndex: o.milestoneIndex,
    stepId: o.stepId,
    requiredTier: o.requiredTier,
    requestedTier: o.requestedTier,
    g: o.g,
    f: o.f,
    n: o.n,
    feeBps: o.feeBps,
    feeRecipient: o.feeRecipient,
    reclaimAt: o.reclaimAt,
    compositionSchemaVersion: o.compositionSchemaVersion,
    compositionRoot: o.compositionRoot,
    payouts: listOf(o.payouts, 16, readPayout),
  };
  need(
    isBig(u.milestoneIndex) && isStr(u.stepId) && isInt(u.requiredTier, 0, 3) && isInt(u.requestedTier, 0, 3) &&
      isBig(u.g) && isBig(u.f) && isBig(u.n) && isInt(u.feeBps, 0, 10_000) && isStr(u.feeRecipient) &&
      isBig(u.reclaimAt) && isInt(u.compositionSchemaVersion, 0, 65_535) && isStr(u.compositionRoot),
  );
  return u as UnitConfigInput;
}

function readJob(x: unknown): CompiledJob {
  const o = obj(x);
  const job = {
    jobId: str(o.jobId),
    operator: str(o.operator),
    payer: str(o.payer),
    units: listOf(o.units, 16, readUnit),
    nodeIds: listOf(o.nodeIds, 16, str),
  };
  need(job.units.length === job.nodeIds.length && job.units.length > 0);
  return job as CompiledJob;
}

/** Execution JSON (N25), copied once as bounded plain JSON; anything else is invalid. */
function planJson(x: unknown): PlanJsonObject {
  const c = copyPlanJson(x);
  need(c.ok);
  return (c as { ok: true; value: PlanJsonObject }).value;
}

/** An owned copy of a node's canonicalPlan, field by field (its hash is re-derived in the digest). */
function readCanonicalPlan(x: unknown): CanonicalPlan {
  const o = obj(x);
  const cap = obj(o.capability);
  const amount = obj(o.amount);
  const job = obj(o.job);
  const assurance = obj(o.assurance);
  const cp = {
    schema: str(o.schema),
    planId: str(o.planId),
    planNodeId: str(o.planNodeId),
    capability: { type: str(cap.type), id: str(cap.id), csd: str(cap.csd), matchedCapabilityDigest: str(cap.matchedCapabilityDigest) },
    operator: str(o.operator),
    payTo: str(o.payTo),
    amount: { baseUnits: str(amount.baseUnits), currency: str(amount.currency), decimals: amount.decimals },
    job: { jobId: str(job.jobId), milestoneIndex: job.milestoneIndex, stepId: str(job.stepId) },
    assurance: {
      tier: assurance.tier,
      tierKey: str(assurance.tierKey),
      committedProgramHash: strOrNull(assurance.committedProgramHash),
      evidence: listOf(assurance.evidence, 64, (r) => {
        const e = obj(r);
        const out = { requirementId: str(e.requirementId), evidenceTypeId: str(e.evidenceTypeId), tier: e.tier };
        need(isInt(out.tier, 0, 3));
        return out;
      }),
    },
    inputs: planJson(o.inputs),
    constraints: planJson(o.constraints),
  };
  need(isInt(cp.amount.decimals, 0, 18) && isInt(cp.job.milestoneIndex, 0, 15) && isInt(cp.assurance.tier, 0, 3));
  return cp as CanonicalPlan;
}

function readBinding(x: unknown): NodeUnitBinding {
  const o = obj(x);
  const b = {
    nodeId: str(o.nodeId),
    jobIndex: o.jobIndex,
    jobId: str(o.jobId),
    operator: str(o.operator),
    milestoneIndex: o.milestoneIndex,
    stepId: str(o.stepId),
    stepIdBytes32: str(o.stepIdBytes32),
    tier: o.tier,
    committedProgramHash: strOrNull(o.committedProgramHash),
    canonicalPlan: readCanonicalPlan(o.canonicalPlan),
    planHash: str(o.planHash),
  };
  need(isInt(b.jobIndex, 0, 1023) && isInt(b.milestoneIndex, 0, 15) && isInt(b.tier, 0, 3));
  return b as NodeUnitBinding;
}

function readBondEntry(x: unknown) {
  const o = obj(x);
  need(!Array.isArray(x) && Reflect.ownKeys(o).every((key) =>
    ["nodeId", "jobId", "operator", "kind", "amountBaseUnits", "covered"].includes(key as string)));
  const kind = o.kind;
  const amountBaseUnits = o.amountBaseUnits;
  need(kind === "lead" || kind === "unit");
  need(isBig(amountBaseUnits));
  return {
    nodeId: str(o.nodeId), jobId: str(o.jobId), operator: str(o.operator),
    kind: kind as "lead" | "unit", amountBaseUnits: amountBaseUnits as bigint,
    covered: listOf(o.covered, 64, str),
  };
}

function readBonds(x: unknown) {
  const o = obj(x);
  need(!Array.isArray(x) && Reflect.ownKeys(o).every((key) =>
    ["fundingOrder", "entries"].includes(key as string)));
  return { fundingOrder: listOf(o.fundingOrder, 1024, str), entries: listOf(o.entries, 1024, readBondEntry) };
}

/** An owned copy of the WHOLE compiled plan: every field the deal digest commits to. */
function readPlan(x: unknown): CompiledAcceptedPlan {
  const o = obj(x);
  const bonds = o.bonds;
  const p = {
    planId: str(o.planId),
    requestId: str(o.requestId),
    reservationId: str(o.reservationId),
    currency: str(o.currency),
    currencyDecimals: o.currencyDecimals,
    acceptedDealDigest: str(o.acceptedDealDigest),
    totalObligationBaseUnits: o.totalObligationBaseUnits,
    compositionRoot: str(o.compositionRoot),
    capabilityContractRoot: str(o.capabilityContractRoot),
    agreementHash: strOrNull(o.agreementHash),
    economicTermsHash: strOrNull(o.economicTermsHash),
    rightsTermsHash: strOrNull(o.rightsTermsHash),
    jobs: listOf(o.jobs, 1024, readJob),
    nodeToUnit: listOf(o.nodeToUnit, 1024, readBinding),
    ...(bonds === undefined ? {} : { bonds: readBonds(bonds) }),
  };
  need(isInt(p.currencyDecimals, 0, 18) && isBig(p.totalObligationBaseUnits) && p.jobs.length > 0);
  return p as CompiledAcceptedPlan;
}

type RefusalView = NonNullable<PlanPresentation["refusal"]> & { verdicts?: VerdictView[] };

function readRefusal(x: unknown): RefusalView {
  const o = obj(x);
  const stage = str(o.stage);
  need(REFUSAL_STAGES.has(stage));
  const out: RefusalView = { stage };
  if (stage === "revalidation") out.verdicts = listOf(o.verdicts, 1024, readVerdict);
  else if (stage === "compile") out.codes = listOf(o.violations, 4096, (v) => str(obj(v).code));
  else {
    out.reason = str(o.reason);
    if (o.nodeId !== undefined) out.nodeId = str(o.nodeId);
    // R15: economics' own refusal code, when the agreement itself was refused.
    if (stage === "economics" && o.code !== undefined) out.codes = [str(o.code)];
    // N25: each refused execution-JSON field, as "<field>:<reason>@<nodeId>".
    if (stage === "submission" && out.reason === "invalid-execution-json") {
      out.codes = listOf(o.fields, 2048, (f) => {
        const e = obj(f);
        return `${str(e.field)}:${str(e.reason)}@${str(e.nodeId)}`;
      });
    }
  }
  return out;
}

type OutcomeView =
  | { ok: true; plan: CompiledAcceptedPlan; verdicts: VerdictView[]; submissionDigest: string }
  | { ok: false; refusal: RefusalView; verdicts?: VerdictView[]; submissionDigest: string };

function readOutcome(x: unknown): OutcomeView {
  const o = obj(x);
  const ok = o.ok;
  need(ok === true || ok === false);
  const digest = str(o.submissionDigest);
  const verdictsRaw = o.verdicts;
  const verdicts = verdictsRaw === undefined ? undefined : listOf(verdictsRaw, 1024, readVerdict);
  if (ok === true) {
    const plan = readPlan(o.plan);
    need(verdicts !== undefined);
    return { ok: true, plan, verdicts: verdicts!, submissionDigest: digest };
  }
  return { ok: false, refusal: readRefusal(o.refusal), ...(verdicts ? { verdicts } : {}), submissionDigest: digest };
}

/** The plan must be intact and bound to this submission; each binding must name its own unit. */
function planIsIntact(plan: CompiledAcceptedPlan): boolean {
  const { acceptedDealDigest: carried, ...rest } = plan;
  return acceptedDealDigest(rest).toLowerCase() === carried.toLowerCase();
}

function planIsBound(plan: CompiledAcceptedPlan, snap: SubmissionSnapshot, nodeIds: string[]): boolean {
  if (plan.requestId !== snap.requestId || plan.reservationId !== snap.reservationId) return false;
  if (plan.planId !== planIdForReservation(snap.reservationId as string)) return false;
  const bound = plan.nodeToUnit.map((b) => b.nodeId);
  if (new Set(bound).size !== bound.length || bound.length !== nodeIds.length) return false;
  if (!nodeIds.every((id) => bound.includes(id))) return false;
  // Every binding names exactly the unit that carries its node, so identity and money cannot mix.
  return plan.nodeToUnit.every((b) => {
    const job = plan.jobs[b.jobIndex];
    const unit = job?.units[b.milestoneIndex];
    const cp = b.canonicalPlan;
    return (
      job !== undefined &&
      job.jobId === b.jobId &&
      job.nodeIds[b.milestoneIndex] === b.nodeId &&
      unit !== undefined &&
      // N25: the node's execution contract names this plan, this node and this unit.
      cp.planId === plan.planId &&
      cp.planNodeId === b.nodeId &&
      cp.job.jobId === b.jobId &&
      cp.job.milestoneIndex === b.milestoneIndex &&
      // The contract shown is the contract hashed, and it agrees with the binding and the unit shown
      // beside it. The digest commits the carried planHash and the recomputed one without requiring them
      // to be equal, so equality is checked here. Addresses and hashes compare lowercased (hex case
      // carries no meaning, and the compiler lowercases the contract); money compares as the exact
      // base-unit string of the unit's gross, never as a parsed number.
      b.planHash === planHashOf(cp) &&
      cp.job.stepId === b.stepId &&
      cp.operator === b.operator.toLowerCase() &&
      cp.assurance.tier === b.tier &&
      cp.assurance.committedProgramHash === (b.committedProgramHash === null ? null : b.committedProgramHash.toLowerCase()) &&
      cp.amount.baseUnits === unit.g.toString() &&
      cp.amount.currency === plan.currency &&
      cp.amount.decimals === plan.currencyDecimals
    );
  });
}

/**
 * The verdicts are an exact one-to-one cover of the submitted nodes: every submitted node id has a
 * verdict, and no id has more verdicts than nodes were submitted under it. R10 gives an id it could
 * read, submitted twice, ONE verdict, and an id it could not read one verdict per claim, so the bound
 * is the number of nodes submitted under that id, not 1. A verdict for an id nobody submitted counts
 * as more than the zero allowed.
 */
function coversNodes(verdicts: readonly VerdictView[], nodeIds: readonly string[]): boolean {
  const submitted = new Map<string, number>();
  for (const id of nodeIds) submitted.set(id, (submitted.get(id) ?? 0) + 1);
  const given = new Map<string, number>();
  for (const v of verdicts) given.set(v.nodeId, (given.get(v.nodeId) ?? 0) + 1);
  for (const [id, n] of given) if (n > (submitted.get(id) ?? 0)) return false;
  return [...submitted.keys()].every((id) => given.has(id));
}

/** Two verdict lists say the same thing: the same nodes with the same statuses, in any order. */
function sameVerdicts(a: readonly VerdictView[], b: readonly VerdictView[]): boolean {
  const key = (v: VerdictView) => JSON.stringify([v.nodeId, v.status]);
  const x = a.map(key).sort();
  const y = b.map(key).sort();
  return x.length === y.length && x.every((k, i) => k === y[i]);
}

/** A decimal price as exact base units at `decimals`, or null if it is not an exact amount at that precision. No float is involved. */
function baseUnitsOf(price: string, decimals: number): bigint | null {
  const m = /^(0|[1-9][0-9]{0,77})(?:\.([0-9]{1,78}))?$/.exec(price);
  if (m === null) return null;
  const fraction = m[2] ?? "";
  if (fraction.length > decimals) return null;
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/**
 * The acceptance-time terms R10 resolved for each accepted node are the terms the deal sealed, so the
 * live view shown beside a deal cannot contradict it (astra, #434). The shown price is exactly the
 * resolved amount in base units, and that amount is the unit's gross, or, when an economics agreement
 * grossed the unit up (royalties on top), no more than it: the seam refuses a gross below the quote,
 * and the plan does not record the quote. That bound only REFUSES a verdict that cannot be the accepted
 * one; it proves nothing about a lower quote, so a sealed agreement-backed deal never presents the quote. Currency, operator, tier (resolved, and among the tiers
 * shown as offered) and the capability's type, csd and matched digest equal the deal's contract.
 * Addresses and hashes compare lowercased: the compiler lowercases the contract, and hex case carries
 * no meaning. Every accepted node needs a current verdict; `verdictOf` is already an exact cover.
 */
function liveTermsMatchDeal(plan: CompiledAcceptedPlan, verdictOf: ReadonlyMap<string, VerdictView>): boolean {
  return plan.nodeToUnit.every((b) => {
    const v = verdictOf.get(b.nodeId);
    if (v === undefined || v.status !== "current") return false;
    const unit = plan.jobs[b.jobIndex]!.units[b.milestoneIndex]!; // `planIsBound` has checked that both exist
    const cp = b.canonicalPlan;
    const shown = baseUnitsOf(v.live.priceDecimal, plan.currencyDecimals);
    return (
      shown !== null &&
      shown === v.gross &&
      (plan.agreementHash === null ? v.gross === unit.g : v.gross <= unit.g) &&
      v.live.currency === plan.currency &&
      cp.operator === v.live.operator.toLowerCase() &&
      v.tier === b.tier &&
      v.live.assuranceTiers.includes(b.tier) &&
      cp.capability.type === v.live.capabilityType &&
      cp.capability.csd === v.live.csd &&
      cp.capability.matchedCapabilityDigest === v.live.matchedCapabilityDigest.toLowerCase()
    );
  });
}

function money(amount: bigint, plan: CompiledAcceptedPlan): Money {
  return { baseUnits: amount.toString(), currency: plan.currency, decimals: plan.currencyDecimals };
}

/** A display string for a proposal field (a primitive from the submission snapshot). */
function shown(x: unknown): string {
  return typeof x === "string" ? x : typeof x === "number" || typeof x === "boolean" || typeof x === "bigint" ? String(x) : `<${x === null ? "null" : typeof x}>`;
}

/** Build the read model. Pure and total: the same arguments always give the same presentation, and it never throws. */
export function presentPlan(args: PresentPlanArgs): PlanPresentation {
  let snap: SubmissionSnapshot | null = null;
  let asOf = "";
  try {
    const a = obj(args);
    const submissionRaw = a.submission;
    const outcomeRaw = a.outcome;
    const sealedRaw = a.sealed;
    const reservationRaw = a.reservation;
    asOf = str(a.asOf);
    snap = snapshotSubmission(submissionRaw);
    if (!snap || !isStr(snap.requestId) || !isStr(snap.reservationId)) return invalid("malformed-submission", asOf, snap);

    // The reservation preview (item 6): read once. A window naming another reservation, or malformed,
    // is a binding mismatch — mismatched server inputs never mix, exactly like the plan's own binding.
    let reservation: ReservationWindow | undefined;
    if (reservationRaw !== undefined && reservationRaw !== null) {
      const win = readReservationWindow(reservationRaw);
      if (!win || win.reservationId !== snap.reservationId) return invalid("plan-binding", asOf, snap);
      reservation = win;
    }

    const nodes = snap.nodes.filter((n): n is NonNullable<typeof n> => n !== null && isStr(n.nodeId));
    const nodeIds = nodes.map((n) => n.nodeId as string);
    const outcome = outcomeRaw === undefined ? undefined : readOutcome(outcomeRaw);
    if (outcome && outcome.submissionDigest !== submissionDigest(snap)) return invalid("submission-mismatch", asOf, snap);

    const plan = outcome?.ok ? outcome.plan : undefined;
    if (plan && !planIsIntact(plan)) return invalid("plan-integrity", asOf, snap);
    if (plan && !planIsBound(plan, snap, nodeIds)) return invalid("plan-binding", asOf, snap);
    // The top-level verdicts are R10's, one per submitted node (absent only when R10 never ran).
    const verdictList = outcome?.verdicts ?? [];
    if (outcome?.verdicts !== undefined && !coversNodes(outcome.verdicts, nodeIds)) return invalid("malformed-outcome", asOf, snap);
    // A refusal repeats the verdicts that are not current, as its nested list. The two lists must agree
    // exactly: the nested list is not a second source of node states, and an absent list is an empty one.
    if (outcome && !outcome.ok && !sameVerdicts(outcome.refusal.verdicts ?? [], verdictList.filter((v) => v.status !== "current"))) {
      return invalid("malformed-outcome", asOf, snap);
    }
    if (plan && !(verdictList.length === nodeIds.length && verdictList.every((v) => v.status === "current"))) {
      return invalid("malformed-outcome", asOf, snap);
    }
    const verdictOf = new Map(verdictList.map((v) => [v.nodeId, v]));
    // The live terms shown beside the deal are the deal's own (a mismatch is two server inputs that disagree).
    if (plan && !liveTermsMatchDeal(plan, verdictOf)) return invalid("plan-binding", asOf, snap);
    // All units of one compiled deal share one reclaim time; a plan where they differ is not intact.
    const reclaims = plan ? [...new Set(plan.jobs.flatMap((j) => j.units.map((u) => u.reclaimAt.toString())))] : [];
    if (plan && reclaims.length !== 1) return invalid("plan-integrity", asOf, snap);

    let sealed = false;
    if (plan && sealedRaw !== undefined && sealedRaw !== null) {
      const s = obj(sealedRaw);
      const sealedReservation = str(s.reservationId);
      const sealedDigest = str(s.acceptedDealDigest);
      sealed = sealedReservation === snap.reservationId && sealedDigest.toLowerCase() === plan.acceptedDealDigest.toLowerCase();
    }

    let state: PlanState;
    if (!outcome) state = "proposed";
    else if (outcome.ok) state = sealed ? "sealed" : "compiled";
    else if (outcome.refusal.stage === "revalidation" && (outcome.refusal.verdicts ?? []).length > 0 && outcome.refusal.verdicts!.every((v) => v.status === "stale")) {
      state = "needs-requote";
    } else state = "refused";

    const bindingOf = new Map((plan?.nodeToUnit ?? []).map((b) => [b.nodeId, b]));
    const presented: PlanNodePresentation[] = nodes
      .map((n) => {
        const id = n.nodeId as string;
        const out: PlanNodePresentation = {
          nodeId: id,
          capabilityId: shown(n.capabilityId),
          state: "proposed",
          proposed: { price: shown(n.price), currency: shown(n.currency), tierKey: shown(n.tierKey), kernelId: shown(n.kernelId), operator: shown(n.operator) },
        };
        const v = verdictOf.get(id);
        if (v) {
          out.state = v.status;
          // A sealed deal shows only terms it commits. An agreement-backed deal does not commit the operator's
          // quote (royalties go on top, and the plan keeps only the gross), so the live view, quote included,
          // is not shown beside one: nothing can check it against the deal (astra, #434 confirmation).
          if (v.status === "current") {
            if (!(sealed && plan?.agreementHash != null)) out.live = v.live;
          } else if (v.status === "stale") {
            out.live = v.live;
            out.diffs = v.diffs;
          } else out.reason = v.reason;
        }
        const b = bindingOf.get(id);
        if (plan && b) {
          const u = plan.jobs[b.jobIndex]!.units[b.milestoneIndex]!;
          out.state = sealed ? "sealed" : "compiled";
          out.unit = { jobId: b.jobId, milestoneIndex: b.milestoneIndex, stepId: b.stepId, stepIdBytes32: b.stepIdBytes32, tier: b.tier, committedProgramHash: b.committedProgramHash };
          out.money = {
            gross: money(u.g, plan),
            fee: money(u.f, plan),
            net: money(u.n, plan),
            payouts: u.payouts.map((p) => ({ recipient: p.recipient, amount: money(p.amount, plan) })),
          };
          out.execution = { planHash: b.planHash, inputs: b.canonicalPlan.inputs, constraints: b.canonicalPlan.constraints };
          out.assurance = {
            tier: b.canonicalPlan.assurance.tier,
            program: b.canonicalPlan.assurance.committedProgramHash,
            evidence: b.canonicalPlan.assurance.evidence.map((e) => ({ evidenceTypeId: e.evidenceTypeId, tier: e.tier })),
          };
        }
        return out;
      })
      .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));

    const presentation: PlanPresentation = {
      schema: "pcc.plan-presentation.v1",
      layer: sealed ? "B" : "C",
      state,
      requestId: snap.requestId,
      reservationId: snap.reservationId,
      asOf,
      nodes: presented,
      edges: snap.edges
        .filter((e): e is NonNullable<typeof e> => e !== null && isStr(e.from) && isStr(e.to))
        .map((e) => ({ from: e.from as string, to: e.to as string })),
      unknowns: ["time-estimate"],
    };
    if (outcome && !outcome.ok) {
      const { verdicts: _v, ...refusal } = outcome.refusal;
      presentation.refusal = refusal;
    }
    if (plan) {
      presentation.planId = plan.planId;
      let gross = 0n;
      let fee = 0n;
      let net = 0n;
      const byRecipient = new Map<string, bigint>();
      for (const j of plan.jobs) {
        for (const u of j.units) {
          gross += u.g;
          fee += u.f;
          net += u.n;
          for (const p of u.payouts) {
            const k = p.recipient.toLowerCase();
            byRecipient.set(k, (byRecipient.get(k) ?? 0n) + p.amount);
          }
        }
      }
      presentation.preview = {
        gross: money(gross, plan),
        fee: money(fee, plan),
        net: money(net, plan),
        payoutsByRecipient: [...byRecipient.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([recipient, amount]) => ({ recipient, amount: money(amount, plan) })),
        tierByNode: plan.nodeToUnit.map((b) => ({ nodeId: b.nodeId, tier: b.tier })).sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)),
        reclaimAt: reclaims[0]!,
      };
      presentation.deal = {
        acceptedDealDigest: plan.acceptedDealDigest,
        compositionRoot: plan.compositionRoot,
        capabilityContractRoot: plan.capabilityContractRoot,
        agreementHash: plan.agreementHash,
        economicTermsHash: plan.economicTermsHash,
        rightsTermsHash: plan.rightsTermsHash,
        sealed,
      };
    }
    if (reservation) {
      presentation.expiry = {
        reservationExpiresAt: new Date(reservation.expiresAt * 1000).toISOString(),
        ...(presentation.preview ? { reclaimAt: presentation.preview.reclaimAt } : {}),
      };
    }
    return presentation;
  } catch {
    return invalid(snap ? "malformed-outcome" : "malformed-input", asOf, snap);
  }
}

function invalid(reason: InvalidReason, asOf: string, snap: SubmissionSnapshot | null): PlanPresentation {
  return {
    schema: "pcc.plan-presentation.v1",
    layer: "C",
    state: "invalid",
    invalid: { reason },
    requestId: snap && isStr(snap.requestId) ? snap.requestId : null,
    reservationId: snap && isStr(snap.reservationId) ? snap.reservationId : null,
    asOf,
    nodes: [],
    edges: [],
    unknowns: ["time-estimate"],
  };
}
