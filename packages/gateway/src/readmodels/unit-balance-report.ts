import { feeScheduleHash, payoutConfigHash, type UnitConfig } from "@pcc/contracts/vnext";

export type BalanceBucket =
  | "reservedUnearned"
  | "challenged"
  | "earnedUnpaid"
  | "released"
  | "refundOwed"
  | "refunded"
  | "unconfirmed";

export type UnitBalanceBuckets = Record<BalanceBucket, string>;
type BigintBuckets = Record<BalanceBucket, bigint>;
type AssetReality = "real" | "test" | "unknown";

export interface UnitBalanceUnit {
  readonly unitId: string;
  readonly state: number;
  readonly config: UnitConfig;
  readonly liability: bigint;
  readonly remainingClaimCount: bigint;
}

/** All reads for one source must already have been pinned to this block. */
export interface UnitBalanceSource {
  readonly chainId: number;
  readonly escrow: string;
  readonly payer: string;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly finality: "finalized" | "safe" | "unsafe";
  readonly currency: { readonly token: string; readonly assetReality: AssetReality };
  readonly units: readonly UnitBalanceUnit[];
}

/** The per-unit commitments recorded when a deal was accepted. */
export type RecordedUnitSelection = {
  chainId: number;
  escrow: string;
  unitId: string;
  payoutConfigHash: string;
  feeScheduleHash: string;
};

/** Token addresses are scoped to their chain, including in aggregate balances. */
export interface UnitBalanceCurrency {
  chainId: number;
  token: string;
  assetReality: AssetReality;
}

export interface UnitBalanceRow {
  currency: UnitBalanceCurrency;
  source: string;
  unitId: string;
  state: number;
  gross: string;
  buckets: UnitBalanceBuckets;
  recipientBalancesKnown: boolean;
}

export interface UnitRecipientBalance {
  currency: UnitBalanceCurrency;
  source: string;
  unitId: string;
  recipient: string;
  role: "leg" | "fee" | "payer-refund";
  amount: string;
  bucket: BalanceBucket;
}

export interface UnitCurrencyBalance {
  currency: UnitBalanceCurrency;
  gross: string;
  buckets: UnitBalanceBuckets;
}

export type UnitBalanceRefusalReason =
  | "invalid_unit_id"
  | "conflicting_duplicate"
  | "invalid_config"
  | "unknown_state"
  | "unreachable_state"
  | "unrecorded_unit"
  | "conflicting_record"
  | "recorded_selection_mismatch";

export interface UnitBalanceReport {
  units: UnitBalanceRow[];
  recipients: UnitRecipientBalance[];
  totals: UnitCurrencyBalance[];
  testOrUnknown: UnitCurrencyBalance[];
  refused: { source: string; unitId: string; reason: UnitBalanceRefusalReason }[];
  duplicatesIgnored: number;
  recordsIgnored: number;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const UNIT_ID = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BUCKETS: readonly BalanceBucket[] = [
  "reservedUnearned", "challenged", "earnedUnpaid", "released", "refundOwed", "refunded", "unconfirmed",
];

function emptyBuckets(): BigintBuckets {
  return {
    reservedUnearned: 0n, challenged: 0n, earnedUnpaid: 0n, released: 0n,
    refundOwed: 0n, refunded: 0n, unconfirmed: 0n,
  };
}

function decimalBuckets(buckets: BigintBuckets): UnitBalanceBuckets {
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

function nonzeroAddress(address: string): boolean {
  return typeof address === "string" && ADDRESS.test(address) && address !== ZERO_ADDRESS;
}

/** The escrow's V1 fee invariants, evaluated with exact integer arithmetic. */
function validConfig(config: UnitConfig): boolean {
  const { g, f, n, feeBps, feeRecipient, payouts } = config;
  if (typeof g !== "bigint" || typeof f !== "bigint" || typeof n !== "bigint"
    || g < 5n || n <= 0n || f >= g || n + f !== g
    || !Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000
    || f !== (g * BigInt(feeBps)) / 10000n) return false;
  if (feeBps > 0 ? !nonzeroAddress(feeRecipient) : f !== 0n || feeRecipient !== ZERO_ADDRESS) return false;
  let sum = 0n;
  for (const payout of payouts) {
    if (typeof payout.amount !== "bigint" || payout.amount <= 0n || !nonzeroAddress(payout.recipient)) return false;
    sum += payout.amount;
  }
  return sum === n;
}

function reachable(unit: UnitBalanceUnit): boolean {
  const { state, liability, remainingClaimCount: claims, config: { g } } = unit;
  if (typeof liability !== "bigint" || typeof claims !== "bigint") return false;
  if (state <= 5) return liability === g && claims === 0n;
  if (state === 6) return liability > 0n && liability <= g && claims >= 1n;
  if (state === 7) return liability === g && claims === 1n;
  return liability === 0n && claims === 0n;
}

interface Candidate {
  source: UnitBalanceSource;
  unit: UnitBalanceUnit;
  sourceKey: string;
  unitId: string;
  key: string | null;
}

const CONFIG_FIELDS = [
  "milestoneIndex", "stepId", "requiredTier", "requestedTier", "g", "f", "n", "feeBps",
  "feeRecipient", "reclaimAt", "compositionSchemaVersion", "compositionRoot",
] as const satisfies readonly (keyof UnitConfig)[];

/** Compare declared content only. Sibling units and injected properties are irrelevant. */
function sameContent(a: Candidate, b: Candidate): boolean {
  const x = a.source, y = b.source, u = a.unit, v = b.unit;
  return Object.is(x.chainId, y.chainId)
    && x.payer === y.payer && x.blockNumber === y.blockNumber && x.blockHash === y.blockHash
    && x.finality === y.finality && x.currency.token === y.currency.token
    && x.currency.assetReality === y.currency.assetReality
    // Escrow and unitId are already compared as case-insensitive identities by the key.
    && Object.is(u.state, v.state) && u.liability === v.liability
    && u.remainingClaimCount === v.remainingClaimCount
    && CONFIG_FIELDS.every((field) => Object.is(u.config[field], v.config[field]))
    && u.config.payouts.length === v.config.payouts.length
    && u.config.payouts.every((payout, i) => payout.recipient === v.config.payouts[i].recipient
      && payout.amount === v.config.payouts[i].amount);
}

function finalizedBucket(state: number): BalanceBucket {
  if (state === 3) return "challenged";
  if (state === 6) return "earnedUnpaid";
  if (state === 7) return "refundOwed";
  if (state === 8) return "released";
  if (state === 9) return "refunded";
  return "reservedUnearned";
}

/**
 * Pure accounting over caller-supplied, pinned snapshots; performs no I/O or fund movement.
 * Units contribute balances only when their payout and fee commitments match the recorded selection.
 * Addresses in output identities are lowercased. Aggregate rows retain currency and asset reality;
 * test/unknown assets never enter totals. Output order follows the first occurrence in the input.
 */
export function buildUnitBalanceReport(
  sources: readonly UnitBalanceSource[],
  recorded: readonly RecordedUnitSelection[],
): UnitBalanceReport {
  const report: UnitBalanceReport = {
    units: [], recipients: [], totals: [], testOrUnknown: [], refused: [], duplicatesIgnored: 0, recordsIgnored: 0,
  };
  const selections = new Map<string, { payoutConfigHash: string; feeScheduleHash: string; conflict: boolean }>();
  for (const record of recorded) {
    if (typeof record.unitId !== "string" || !UNIT_ID.test(record.unitId)
      || typeof record.escrow !== "string" || !ADDRESS.test(record.escrow)
      || typeof record.payoutConfigHash !== "string" || !UNIT_ID.test(record.payoutConfigHash)
      || typeof record.feeScheduleHash !== "string" || !UNIT_ID.test(record.feeScheduleHash)) {
      report.recordsIgnored++;
      continue;
    }
    const key = `${record.chainId}:${record.escrow.toLowerCase()}:${record.unitId.toLowerCase()}`;
    const payoutHash = record.payoutConfigHash.toLowerCase();
    const feeHash = record.feeScheduleHash.toLowerCase();
    const selection = selections.get(key);
    if (!selection) selections.set(key, { payoutConfigHash: payoutHash, feeScheduleHash: feeHash, conflict: false });
    else if (selection.payoutConfigHash !== payoutHash || selection.feeScheduleHash !== feeHash) selection.conflict = true;
  }
  const candidates: Candidate[] = [];
  const groups = new Map<string, { first: Candidate; conflict: boolean }>();

  // Detect every conflict before accounting for anything: later copies can invalidate the first.
  for (const source of sources) {
    const sourceKey = `${source.chainId}:${source.escrow.toLowerCase()}`;
    for (const unit of source.units) {
      const validId = typeof unit.unitId === "string" && UNIT_ID.test(unit.unitId);
      const unitId = validId ? unit.unitId.toLowerCase() : unit.unitId;
      const key = validId ? `${sourceKey}:${unitId}` : null;
      const candidate = { source, unit, sourceKey, unitId, key };
      candidates.push(candidate);
      if (key !== null) {
        const group = groups.get(key);
        if (!group) groups.set(key, { first: candidate, conflict: false });
        else if (!sameContent(group.first, candidate)) group.conflict = true;
      }
    }
  }

  const balances = new Map<string, { currency: UnitBalanceCurrency; gross: bigint; buckets: BigintBuckets }>();
  for (const candidate of candidates) {
    const { source, unit, sourceKey, unitId, key } = candidate;
    const refuse = (reason: UnitBalanceRefusalReason) => report.refused.push({ source: sourceKey, unitId, reason });
    if (key === null) { refuse("invalid_unit_id"); continue; }
    const group = groups.get(key)!;
    if (group.conflict) { refuse("conflicting_duplicate"); continue; }
    const selection = selections.get(key);
    // Every otherwise-valid copy must be refused when its recorded selection conflicts.
    if (group.first !== candidate && !selection?.conflict) { report.duplicatesIgnored++; continue; }
    if (!validConfig(unit.config)) { refuse("invalid_config"); continue; }
    if (!Number.isInteger(unit.state) || unit.state < 1 || unit.state > 9) { refuse("unknown_state"); continue; }
    if (!reachable(unit)) { refuse("unreachable_state"); continue; }
    if (!selection) { refuse("unrecorded_unit"); continue; }
    if (selection.conflict) { refuse("conflicting_record"); continue; }
    try {
      const { g, f, n, feeBps, feeRecipient, payouts } = unit.config;
      const settlementUnitId = unitId as `0x${string}`;
      const payoutHash = payoutConfigHash(settlementUnitId, payouts.map(payout => ({
        recipient: payout.recipient.toLowerCase() as `0x${string}`, amount: payout.amount,
      })));
      const feeHash = feeScheduleHash({
        chainId: BigInt(source.chainId), escrow: source.escrow.toLowerCase() as `0x${string}`,
        settlementUnitId, g, f, n, feeBps, feeRecipient: feeRecipient.toLowerCase() as `0x${string}`,
      });
      if (payoutHash.toLowerCase() !== selection.payoutConfigHash || feeHash.toLowerCase() !== selection.feeScheduleHash) {
        refuse("recorded_selection_mismatch");
        continue;
      }
    } catch {
      refuse("invalid_config");
      continue;
    }

    const currency: UnitBalanceCurrency = {
      chainId: source.chainId, token: source.currency.token.toLowerCase(), assetReality: source.currency.assetReality,
    };
    const { g, f, payouts, feeRecipient } = unit.config;
    const bucket = source.finality === "finalized" ? finalizedBucket(unit.state) : "unconfirmed";
    const buckets = emptyBuckets();
    buckets[bucket] = g;
    if (source.finality === "finalized" && unit.state === 6) {
      buckets.earnedUnpaid = unit.liability;
      buckets.released = g - unit.liability;
    }
    const recipientBalancesKnown = unit.state !== 6 || unit.liability === g;
    report.units.push({ currency, source: sourceKey, unitId, state: unit.state, gross: g.toString(),
      buckets: decimalBuckets(buckets), recipientBalancesKnown });

    const recipientRow = (recipient: string, role: UnitRecipientBalance["role"], amount: bigint) => {
      report.recipients.push({ currency, source: sourceKey, unitId, recipient: recipient.toLowerCase(), role,
        amount: amount.toString(), bucket });
    };
    if (unit.state === 7 || unit.state === 9) recipientRow(source.payer, "payer-refund", g);
    else if (recipientBalancesKnown) {
      for (const payout of payouts) recipientRow(payout.recipient, "leg", payout.amount);
      if (f > 0n) recipientRow(feeRecipient, "fee", f);
    }

    const currencyKey = `${currency.chainId}:${currency.token}:${currency.assetReality}`;
    let total = balances.get(currencyKey);
    if (!total) {
      total = { currency, gross: 0n, buckets: emptyBuckets() };
      balances.set(currencyKey, total);
    }
    total.gross += g;
    for (const name of BUCKETS) total.buckets[name] += buckets[name];
  }

  for (const total of balances.values()) {
    const rows = total.currency.assetReality === "real" ? report.totals : report.testOrUnknown;
    rows.push({ currency: total.currency, gross: total.gross.toString(), buckets: decimalBuckets(total.buckets) });
  }
  return report;
}
