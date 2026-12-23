import type { UnitConfig } from "@pcc/contracts/vnext";

export type BalanceBucket =
  | "reservedUnearned"
  | "challenged"
  | "earnedUnpaid"
  | "released"
  | "refundOwed"
  | "refunded"
  | "unconfirmed";

export type BalanceBuckets = Record<BalanceBucket, string>;
type RawBuckets = Record<BalanceBucket, bigint>;

export interface UnitBalanceUnit {
  readonly unitId: string;
  readonly state: number;
  readonly config: UnitConfig;
  readonly liability: bigint;
  readonly remainingClaimCount: bigint;
}

/** All reads within a source must have been pinned to its block by the caller. */
export interface UnitBalanceSource {
  readonly chainId: number;
  readonly escrow: string;
  readonly payer: string;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly finality: "finalized" | "safe" | "unsafe";
  readonly currency: {
    readonly token: string;
    readonly assetReality: "real" | "test" | "unknown";
  };
  readonly units: readonly UnitBalanceUnit[];
}

export interface UnitBalanceReportSource {
  source: string;
  chainId: number;
  escrow: string;
  payer: string;
  blockNumber: string;
  blockHash: string;
  finality: UnitBalanceSource["finality"];
  currency: UnitBalanceSource["currency"];
}

export interface UnitBalanceReportUnit {
  currency: string;
  source: string;
  unitId: string;
  state: number;
  gross: string;
  buckets: BalanceBuckets;
  /** False when a partially claimed release lacks per-recipient claim history. */
  recipientBalancesKnown: boolean;
}

export interface UnitBalanceRecipientRow {
  currency: string;
  source: string;
  unitId: string;
  recipient: string;
  role: "leg" | "fee" | "payer-refund";
  amount: string;
  bucket: BalanceBucket;
}

export type UnitBalanceRefusalReason =
  | "conflicting_duplicate"
  | "unknown_state"
  | "invalid_amount"
  | "gross_mismatch"
  | "fee_mismatch"
  | "payout_sum_mismatch"
  | "liability_mismatch"
  | "remaining_claims";

export interface UnitBalanceReport {
  sources: UnitBalanceReportSource[];
  units: UnitBalanceReportUnit[];
  recipients: UnitBalanceRecipientRow[];
  /** Real assets only, keyed by chainId:lowercased-token. */
  totals: Record<string, BalanceBuckets>;
  testOrUnknown: Record<string, BalanceBuckets>;
  refused: Array<{
    currency: string;
    source: string;
    unitId: string;
    reason: UnitBalanceRefusalReason;
  }>;
  duplicatesIgnored: number;
}

const BUCKETS: readonly BalanceBucket[] = [
  "reservedUnearned", "challenged", "earnedUnpaid", "released",
  "refundOwed", "refunded", "unconfirmed",
];

function emptyBuckets(): RawBuckets {
  return {
    reservedUnearned: 0n, challenged: 0n, earnedUnpaid: 0n, released: 0n,
    refundOwed: 0n, refunded: 0n, unconfirmed: 0n,
  };
}

function decimalBuckets(buckets: RawBuckets): BalanceBuckets {
  return {
    reservedUnearned: buckets.reservedUnearned.toString(),
    challenged: buckets.challenged.toString(),
    earnedUnpaid: buckets.earnedUnpaid.toString(),
    released: buckets.released.toString(),
    refundOwed: buckets.refundOwed.toString(),
    refunded: buckets.refunded.toString(),
    unconfirmed: buckets.unconfirmed.toString(),
  };
}

function sourceOf(source: UnitBalanceSource): UnitBalanceReportSource {
  const escrow = source.escrow.toLowerCase();
  return {
    source: `${source.chainId}:${escrow}`,
    chainId: source.chainId,
    escrow,
    payer: source.payer.toLowerCase(),
    blockNumber: source.blockNumber.toString(),
    blockHash: source.blockHash,
    finality: source.finality,
    currency: {
      token: source.currency.token.toLowerCase(),
      assetReality: source.currency.assetReality,
    },
  };
}

/** Compare only declared snapshot fields; unrelated input metadata has no authority. */
function fingerprint(source: UnitBalanceSource, unit: UnitBalanceUnit): string {
  const c = unit.config;
  return JSON.stringify({
    source: {
      chainId: source.chainId,
      escrow: source.escrow.toLowerCase(),
      payer: source.payer,
      blockNumber: source.blockNumber,
      blockHash: source.blockHash,
      finality: source.finality,
      currency: { token: source.currency.token, assetReality: source.currency.assetReality },
    },
    unitId: unit.unitId,
    state: unit.state,
    liability: unit.liability,
    remainingClaimCount: unit.remainingClaimCount,
    config: {
      milestoneIndex: c.milestoneIndex,
      stepId: c.stepId,
      requiredTier: c.requiredTier,
      requestedTier: c.requestedTier,
      g: c.g,
      f: c.f,
      n: c.n,
      feeBps: c.feeBps,
      feeRecipient: c.feeRecipient,
      reclaimAt: c.reclaimAt,
      compositionSchemaVersion: c.compositionSchemaVersion,
      compositionRoot: c.compositionRoot,
      payouts: c.payouts.map((p) => ({ recipient: p.recipient, amount: p.amount })),
    },
  }, (_key, value: unknown) => {
    if (typeof value === "bigint") return value.toString();
    // JSON would otherwise collapse distinct invalid states such as NaN and Infinity.
    if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
      return { number: Object.is(value, -0) ? "-0" : String(value) };
    }
    return value;
  });
}

function refusal(unit: UnitBalanceUnit): UnitBalanceRefusalReason | undefined {
  const { state, config: c, liability, remainingClaimCount } = unit;
  if (!Number.isInteger(state) || state < 1 || state > 9) return "unknown_state";
  if (c.g < 0n || c.f < 0n || c.n < 0n || remainingClaimCount < 0n ||
      c.payouts.some((p) => p.amount < 0n)) return "invalid_amount";
  if (c.g !== c.n + c.f) return "gross_mismatch";
  if (!Number.isInteger(c.feeBps) || c.feeBps < 0 || c.feeBps > 10_000 ||
      c.f !== c.g * BigInt(c.feeBps) / 10_000n) return "fee_mismatch";
  if (c.payouts.reduce((sum, p) => sum + p.amount, 0n) !== c.n) return "payout_sum_mismatch";
  if (liability < 0n || liability > c.g ||
      (state <= 5 && liability !== c.g) ||
      (state >= 8 && liability !== 0n)) return "liability_mismatch";
  if (state >= 8 && remainingClaimCount !== 0n) return "remaining_claims";
  return undefined;
}

function bucketsOf(unit: UnitBalanceUnit, finality: UnitBalanceSource["finality"]): RawBuckets {
  const buckets = emptyBuckets();
  const g = unit.config.g;
  if (finality !== "finalized") {
    buckets.unconfirmed = g;
    return buckets;
  }
  switch (unit.state) {
    case 1: case 2: case 4: case 5: buckets.reservedUnearned = g; break;
    case 3: buckets.challenged = g; break;
    case 6:
      buckets.earnedUnpaid = unit.liability;
      buckets.released = g - unit.liability;
      break;
    case 7:
      buckets.refundOwed = unit.liability;
      buckets.refunded = g - unit.liability;
      break;
    case 8: buckets.released = g; break;
    case 9: buckets.refunded = g; break;
  }
  return buckets;
}

function recipientRows(
  source: UnitBalanceReportSource,
  unit: UnitBalanceUnit,
  currency: string,
): UnitBalanceRecipientRow[] {
  const rows: UnitBalanceRecipientRow[] = [];
  const add = (recipient: string, role: UnitBalanceRecipientRow["role"], amount: bigint, bucket: BalanceBucket) => {
    rows.push({ currency, source: source.source, unitId: unit.unitId,
      recipient: recipient.toLowerCase(), role, amount: amount.toString(), bucket });
  };
  const refund = unit.state === 7 || unit.state === 9;
  if (refund) {
    if (source.finality !== "finalized") {
      add(source.payer, "payer-refund", unit.config.g, "unconfirmed");
    } else if (unit.state === 9) {
      add(source.payer, "payer-refund", unit.config.g, "refunded");
    } else {
      if (unit.liability > 0n) add(source.payer, "payer-refund", unit.liability, "refundOwed");
      const refunded = unit.config.g - unit.liability;
      if (refunded > 0n) add(source.payer, "payer-refund", refunded, "refunded");
    }
    return rows;
  }

  // Aggregate liability cannot identify which release recipients have claimed.
  // Emit exact recipient balances only when the whole allocation has one bucket.
  if (source.finality === "finalized" && unit.state === 6 &&
      unit.liability !== 0n && unit.liability !== unit.config.g) return rows;

  const bucket: BalanceBucket = source.finality !== "finalized" ? "unconfirmed"
    : unit.state === 3 ? "challenged"
    : unit.state === 8 || (unit.state === 6 && unit.liability === 0n) ? "released"
    : unit.state === 6 ? "earnedUnpaid" : "reservedUnearned";
  for (const payout of unit.config.payouts) add(payout.recipient, "leg", payout.amount, bucket);
  if (unit.config.f > 0n) add(unit.config.feeRecipient, "fee", unit.config.f, bucket);
  return rows;
}

/**
 * Pure projection of already-read, block-pinned chain snapshots. No reads or writes.
 * Unit/currency buckets are exact. A partially claimed release has no recipient
 * rows: its aggregate counters do not reveal which individual claims were paid.
 */
export function buildUnitBalanceReport(sources: readonly UnitBalanceSource[]): UnitBalanceReport {
  const report: UnitBalanceReport = {
    sources: [], units: [], recipients: [], totals: {}, testOrUnknown: {}, refused: [], duplicatesIgnored: 0,
  };
  type Candidate = { source: UnitBalanceReportSource; unit: UnitBalanceUnit; currency: string };
  const groups = new Map<string, { fingerprint: string; conflicting: boolean; copies: Candidate[] }>();
  const sourceSnapshots = new Set<string>();
  const realTotals = new Map<string, RawBuckets>();
  const otherTotals = new Map<string, RawBuckets>();

  for (const input of sources) {
    const source = sourceOf(input);
    const snapshot = JSON.stringify(source);
    if (!sourceSnapshots.has(snapshot)) {
      sourceSnapshots.add(snapshot);
      report.sources.push(source);
    }
    const currency = `${source.chainId}:${source.currency.token}`;
    for (const unit of input.units) {
      const key = JSON.stringify([source.chainId, source.escrow, unit.unitId]);
      const content = fingerprint(input, unit);
      const copy = { source, unit, currency };
      const group = groups.get(key);
      if (group) {
        group.conflicting ||= group.fingerprint !== content;
        group.copies.push(copy);
      } else {
        groups.set(key, { fingerprint: content, conflicting: false, copies: [copy] });
      }
    }
  }

  for (const group of groups.values()) {
    const first = group.copies[0];
    const reason = group.conflicting ? "conflicting_duplicate" : refusal(first.unit);
    if (!group.conflicting) report.duplicatesIgnored += group.copies.length - 1;
    if (reason) {
      const copies = group.conflicting ? group.copies : [first];
      for (const { source, unit, currency } of copies) {
        report.refused.push({ currency, source: source.source, unitId: unit.unitId, reason });
      }
      continue;
    }
    const { source, unit, currency } = first;
    const buckets = bucketsOf(unit, source.finality);
    report.units.push({ currency, source: source.source, unitId: unit.unitId,
      state: unit.state, gross: unit.config.g.toString(), buckets: decimalBuckets(buckets),
      recipientBalancesKnown: source.finality !== "finalized" || unit.state !== 6 ||
        unit.liability === 0n || unit.liability === unit.config.g });
    report.recipients.push(...recipientRows(source, unit, currency));
    const totals = source.currency.assetReality === "real" ? realTotals : otherTotals;
    const total = totals.get(currency) ?? emptyBuckets();
    for (const bucket of BUCKETS) total[bucket] += buckets[bucket];
    totals.set(currency, total);
  }
  report.totals = Object.fromEntries([...realTotals].map(([currency, buckets]) => [currency, decimalBuckets(buckets)]));
  report.testOrUnknown = Object.fromEntries([...otherTotals].map(([currency, buckets]) => [currency, decimalBuckets(buckets)]));
  return report;
}
