/**
 * ProductHomeDTO (PX-7, for the shell's StatusBar and Command Center): the few
 * platform-wide facts a home page shows, each from a named gateway source, so the UI
 * never counts a partial page or sums the wrong records (shell #2007, product-steward #2170).
 *
 *   kernels         online / stale / other, using the kernel read model's own staleness
 *                   rule (a heartbeat window, with a grace for kernels that list a capability)
 *   capabilities    listed capabilities, and how many sit on a kernel that is online by
 *                   that same rule, per type. A listing is not a promise of capacity.
 *   jobs            counts by execution phase, and `active` (phases not finished and known)
 *   settlementNetwork  the network this gateway is CONFIGURED for, labelled as such: it is
 *                   not proof that any escrow lives there
 *   escrowHeld      sums of MILESTONE amounts in held states, per currency, mock escrows
 *                   excluded. Escrow totals are never summed: an active escrow can hold
 *                   released milestones. Challenge bonds are not milestone money and are
 *                   never read. A decided but unpaid release is reported apart, as an
 *                   upper bound (escrow #3356). Only escrows whose own funding records place them on
 *                   mainnet count; the rest are counted apart in notMoney, per chain class, never added.
 *                   A record, not a chain read.
 *
 * "Gateway reachable" is a client fact (this DTO arriving proves it), so it is not a field.
 * The served build commit is on GET /api/health (N5), which the StatusBar already reads.
 */
import type { EscrowChainClass, ExecutionPhase } from "./job-execution.js";

export const PRODUCT_HOME_SCHEMA_ID = "pcc.product-home/v1" as const;

/**
 * Milestone words (the gateway's escrow_milestones.status, the legacy MilestoneEscrow V2/V3
 * states and the V-next state names) whose FULL milestone amount is still HELD in escrow:
 * committed, not released and not refunded. Confirmed by escrow (#3356): V-next 1-5 and
 * REFUND_ALLOCATED (a single refund leg; nothing has moved); legacy V3 EVIDENCED and ATTESTED.
 * Anything else, including an unrecognized word, is not counted as held; unrecognized words
 * are counted apart (`unclassifiedMilestones`) rather than guessed.
 */
export const HELD_MILESTONE_STATUSES: readonly string[] = Object.freeze([
  "FUNDED",
  "LOCKED",
  "EVIDENCE_SUBMITTED",
  "EVIDENCED",
  "ATTESTED",
  "RELEASING",
  "DISPUTED",
  "FUNDED_ACTIVE",
  "PRIMARY_ASSERTED",
  "CHALLENGED",
  "BACKUP_PENDING",
  "BACKUP_ASSERTED",
  "REFUND_ALLOCATED",
]);

/**
 * Milestone words whose release is DECIDED but whose payout is outstanding. The unit still
 * holds only its remaining job liability, which can be LESS than the milestone amount: the
 * allocation pushes each payout leg and some can succeed before one fails (escrow #3356,
 * VNextSettlementEscrow.sol:1451-1476). So these amounts are an upper bound, reported apart
 * (`releaseDecided`) and never added to the held sum.
 */
export const RELEASE_DECIDED_MILESTONE_STATUSES: readonly string[] = Object.freeze(["RELEASE_ALLOCATED"]);

/**
 * Milestone words whose funds are known NOT to be held (never funded, paid out or returned).
 * PENDING is what the paid-job flow writes for the milestones of an escrow it did not fund.
 * SLASHED: resolveDispute transfers the amount back to the payer in the same transaction
 * (escrow #3356), so no "slashed but held" state exists.
 */
export const NOT_HELD_MILESTONE_STATUSES: readonly string[] = Object.freeze([
  "CREATED",
  "UNFUNDED",
  "PENDING",
  "RELEASED",
  "SETTLED_RELEASED",
  "REFUNDED",
  "SETTLED_REFUNDED",
  "SLASHED",
]);

/**
 * Escrow-record words (escrows.status) under which the escrow holds its funds, contested or not.
 * A milestone counts as held or release-decided only when its escrow record says one of these
 * too: the gateway's default V1/V2 path writes the escrow "created" and its milestones "pending",
 * then "evidence_submitted" on evidence, and no writer ever moves an escrow row to "funded", so a
 * milestone word alone would turn an unfunded record into held money; such a milestone is
 * unclassified (the PR steward's ruling #5983). The same words operator
 * work reads as holding or contested (ESCROW_HOLDS and ESCROW_CONTESTED in readmodels/operator-work.ts).
 */
export const HELD_ESCROW_STATUSES: readonly string[] = Object.freeze([
  "FUNDED",
  "ACTIVE",
  "COMPLETING",
  "LOCKED",
  "RELEASING",
  "MILESTONE_MET",
  "FUNDED_ACTIVE",
  "RELEASE_ALLOCATED",
  "PRIMARY_ASSERTED",
  "CHALLENGED",
  "BACKUP_PENDING",
  "BACKUP_ASSERTED",
  "DISPUTED",
]);

/** Chain ids of the network names the gateway can be configured with. */
export const NETWORK_CHAIN_IDS: Readonly<Record<string, number>> = Object.freeze({
  "base-sepolia": 84532,
  base: 8453,
  sepolia: 11155111,
  mainnet: 1,
});

export interface ProductHomeSectionError {
  state: "unavailable";
  reason: string;
}

export interface ProductHomeKernels {
  state: "read";
  total: number;
  /** status "online" and not stale by the kernel read model's rule. */
  online: number;
  /** status "online" but its heartbeat is older than the rule allows. */
  stale: number;
  /** Any other status (offline, maintenance, suspended, expired, ...). */
  other: number;
  rule: string;
  source: "gateway_kernel_rows";
}

export interface ProductHomeCapabilityType {
  /** The capability's type; null for a row with no type. */
  type: string | null;
  total: number;
  onOnlineKernels: number;
}

export interface ProductHomeCapabilities {
  state: "read";
  total: number;
  /** Capabilities whose kernel is online and not stale by the kernels section's rule. */
  onOnlineKernels: number;
  /** Sorted by type, the null type last. */
  byType: ProductHomeCapabilityType[];
  source: "gateway_capability_rows";
}

export interface ProductHomeJobs {
  state: "read";
  total: number;
  /** Jobs whose phase is known and not finished (pending through paused). */
  active: number;
  byPhase: Record<ExecutionPhase, number>;
  source: "gateway_job_rows";
}

export interface ProductHomeHeldAmount {
  currency: string;
  decimals: number;
  /** Integer string in the currency's base units. */
  amountBaseUnits: string;
  milestones: number;
}

export interface ProductHomeEscrowHeld {
  state: "read";
  byCurrency: ProductHomeHeldAmount[];
  notMoney: Array<{ chainClass: Exclude<EscrowChainClass, "mainnet">; escrows: number; milestones: number }>;
  /**
   * RELEASE_ALLOCATED milestones: the release is decided and the payout is outstanding. Each
   * amount is an UPPER BOUND on what the unit still holds (a partly paid allocation holds
   * less), so these are never added to `byCurrency`.
   */
  releaseDecided: { byCurrency: ProductHomeHeldAmount[]; bound: "at_most" };
  /** Held or release-decided milestones whose amount or currency could not be counted exactly. */
  uncountedMilestones: number;
  /**
   * Milestones counted apart, never added: a status word that is neither held, release-decided
   * nor known-not-held, or a held or release-decided word whose escrow record does not say the
   * escrow holds the funds (its status is not one of `heldEscrowStatuses`).
   */
  unclassifiedMilestones: number;
  /** Mock-settlement escrows left out entirely. */
  excludedSimulatedEscrows: number;
  heldStatuses: readonly string[];
  releaseDecidedStatuses: readonly string[];
  /** The escrow-record words under which a held or release-decided milestone counts. */
  heldEscrowStatuses: readonly string[];
  source: "gateway_escrow_record";
  /** No chain read confirms these sums. */
  confirmation: "record_only";
}

export interface ProductHomeDTO {
  schemaId: typeof PRODUCT_HOME_SCHEMA_ID;
  /** When the gateway read its records (ISO-8601). */
  asOf: string;
  kernels: ProductHomeKernels | ProductHomeSectionError;
  capabilities: ProductHomeCapabilities | ProductHomeSectionError;
  jobs: ProductHomeJobs | ProductHomeSectionError;
  settlementNetwork: {
    name: string | null;
    chainId: number | null;
    basis: "gateway_config";
  };
  escrowHeld: ProductHomeEscrowHeld | ProductHomeSectionError;
}
