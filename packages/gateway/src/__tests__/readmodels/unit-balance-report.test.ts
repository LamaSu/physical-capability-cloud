import { describe, expect, it } from "vitest";
import type { UnitConfig } from "@pcc/contracts/vnext";
import {
  buildUnitBalanceReport,
  type BalanceBucket,
  type UnitBalanceSource,
  type UnitBalanceUnit,
} from "../../readmodels/unit-balance-report.js";

const address = (digit: string): `0x${string}` => `0x${digit.repeat(40)}`;
const hash = (digit: string): `0x${string}` => `0x${digit.repeat(64)}`;
const ZERO = address("0");
const ESCROW = address("a");
const PAYER = address("b");
const TOKEN = address("c");
const LEG_ONE = address("d");
const LEG_TWO = address("e");
const FEE_RECIPIENT = address("f");
const UNIT_ID = hash("a");
const OTHER_UNIT_ID = hash("b");
const SOURCE = `31337:${ESCROW}`;
const CURRENCY = { chainId: 31337, token: TOKEN, assetReality: "real" as const };
const BUCKETS: readonly BalanceBucket[] = [
  "reservedUnearned", "challenged", "earnedUnpaid", "released",
  "refundOwed", "refunded", "unconfirmed",
];

function config(overrides: Partial<UnitConfig> = {}): UnitConfig {
  return {
    milestoneIndex: 0n,
    stepId: hash("1"),
    requiredTier: 1,
    requestedTier: 1,
    g: 10_000n,
    f: 250n,
    n: 9_750n,
    feeBps: 250,
    feeRecipient: FEE_RECIPIENT,
    reclaimAt: 1_900_000_000n,
    compositionSchemaVersion: 1,
    compositionRoot: hash("2"),
    payouts: [
      { recipient: LEG_ONE, amount: 6_000n },
      { recipient: LEG_TWO, amount: 3_750n },
    ],
    ...overrides,
  };
}

function unit(overrides: Partial<UnitBalanceUnit> = {}): UnitBalanceUnit {
  return {
    unitId: UNIT_ID,
    state: 8,
    config: config(),
    liability: 0n,
    remainingClaimCount: 0n,
    ...overrides,
  };
}

function source(overrides: Partial<UnitBalanceSource> = {}): UnitBalanceSource {
  return {
    chainId: 31337,
    escrow: ESCROW,
    payer: PAYER,
    blockNumber: 12_345n,
    blockHash: hash("3"),
    finality: "finalized",
    currency: { token: TOKEN, assetReality: "real" },
    units: [unit()],
    ...overrides,
  };
}

function buckets(overrides: Partial<Record<BalanceBucket, string>> = {}): Record<BalanceBucket, string> {
  return {
    reservedUnearned: "0", challenged: "0", earnedUnpaid: "0", released: "0",
    refundOwed: "0", refunded: "0", unconfirmed: "0", ...overrides,
  };
}

function sumBuckets(values: Record<BalanceBucket, string>): bigint {
  return BUCKETS.reduce((sum, bucket) => sum + BigInt(values[bucket]), 0n);
}

function expectRefusal(snapshot: UnitBalanceUnit, reason: string): void {
  const report = buildUnitBalanceReport([source({ units: [snapshot] })]);
  expect(report.units).toEqual([]);
  expect(report.recipients).toEqual([]);
  expect(report.totals).toEqual([]);
  expect(report.testOrUnknown).toEqual([]);
  expect(report.refused).toEqual([{ source: SOURCE, unitId: snapshot.unitId, reason }]);
  expect(report.duplicatesIgnored).toBe(0);
}

describe("buildUnitBalanceReport", () => {
  it("reports a released unit as three exact recipient rows and real currency totals", () => {
    const report = buildUnitBalanceReport([source()]);
    const expectedBuckets = buckets({ released: "10000" });
    expect(report).toEqual({
      units: [{
        currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, state: 8,
        gross: "10000", buckets: expectedBuckets, recipientBalancesKnown: true,
      }],
      recipients: [
        { currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: LEG_ONE, role: "leg", amount: "6000", bucket: "released" },
        { currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: LEG_TWO, role: "leg", amount: "3750", bucket: "released" },
        { currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: FEE_RECIPIENT, role: "fee", amount: "250", bucket: "released" },
      ],
      totals: [{ currency: CURRENCY, gross: "10000", buckets: expectedBuckets }],
      testOrUnknown: [], refused: [], duplicatesIgnored: 0,
    });
    expect(report.recipients.reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(10_000n);
  });

  const invalidConfigs: [string, Partial<UnitConfig>][] = [
    ["gross off by one", { g: 10_001n }],
    ["payouts below net", { payouts: [{ recipient: LEG_ONE, amount: 6_000n }, { recipient: LEG_TWO, amount: 3_749n }] }],
    ["fee below the floor despite a consistent net and legs", {
      f: 249n, n: 9_751n, payouts: [{ recipient: LEG_ONE, amount: 6_000n }, { recipient: LEG_TWO, amount: 3_751n }],
    }],
    ["feeBps above 1000 despite consistent fee, net and legs", {
      feeBps: 1_001, f: 1_001n, n: 8_999n,
      payouts: [{ recipient: LEG_ONE, amount: 6_000n }, { recipient: LEG_TWO, amount: 2_999n }],
    }],
    ["zero net", { n: 0n }],
    ["gross below five", {
      g: 4n, f: 0n, n: 4n, feeBps: 0, feeRecipient: ZERO,
      payouts: [{ recipient: LEG_ONE, amount: 4n }],
    }],
    ["zero feeBps with a nonzero fee recipient", {
      f: 0n, n: 10_000n, feeBps: 0,
      payouts: [{ recipient: LEG_ONE, amount: 10_000n }],
    }],
    ["positive feeBps with the zero fee recipient", { feeRecipient: ZERO }],
    ["zero-address payout recipient", { payouts: [{ recipient: ZERO, amount: 9_750n }] }],
    ["zero payout amount", { payouts: [{ recipient: LEG_ONE, amount: 9_750n }, { recipient: LEG_TWO, amount: 0n }] }],
    ["negative payout amount", { payouts: [{ recipient: LEG_ONE, amount: 9_751n }, { recipient: LEG_TWO, amount: -1n }] }],
    ["fee equal to gross", { f: 10_000n }],
    ["negative feeBps", { feeBps: -1 }],
    ["noninteger feeBps", { feeBps: 250.5 }],
    ["NaN feeBps", { feeBps: NaN }],
  ];

  it.each(invalidConfigs)("refuses invalid config: %s", (_label, changes) => {
    expectRefusal(unit({ config: config(changes) }), "invalid_config");
  });

  it("accepts a zero fee only with a zero fee recipient and skips the fee row", () => {
    const report = buildUnitBalanceReport([source({ units: [unit({ config: config({
      g: 5n, f: 0n, n: 5n, feeBps: 0, feeRecipient: ZERO,
      payouts: [{ recipient: LEG_ONE, amount: 5n }],
    }) })] })]);
    expect(report.refused).toEqual([]);
    expect(report.recipients).toEqual([
      { currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: LEG_ONE, role: "leg", amount: "5", bucket: "released" },
    ]);
    expect(report.units[0]?.gross).toBe("5");
  });

  it("allows a positive fee rate whose floor is zero and omits the zero fee row", () => {
    const report = buildUnitBalanceReport([source({ units: [unit({ config: config({
      g: 5n, f: 0n, n: 5n, feeBps: 1,
      payouts: [{ recipient: LEG_ONE, amount: 5n }],
    }) })] })]);
    expect(report.refused).toEqual([]);
    expect(report.recipients).toHaveLength(1);
    expect(report.recipients[0]?.amount).toBe("5");
  });

  const reachable: [number, bigint, bigint, Partial<Record<BalanceBucket, string>>][] = [
    [1, 10_000n, 0n, { reservedUnearned: "10000" }],
    [2, 10_000n, 0n, { reservedUnearned: "10000" }],
    [3, 10_000n, 0n, { challenged: "10000" }],
    [4, 10_000n, 0n, { reservedUnearned: "10000" }],
    [5, 10_000n, 0n, { reservedUnearned: "10000" }],
    [6, 3_000n, 2n, { earnedUnpaid: "3000", released: "7000" }],
    [7, 10_000n, 1n, { refundOwed: "10000" }],
    [8, 0n, 0n, { released: "10000" }],
    [9, 0n, 0n, { refunded: "10000" }],
  ];

  it.each(reachable)("accounts for reachable state %i and conserves gross", (state, liability, remainingClaimCount, expected) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state, liability, remainingClaimCount })] })]);
    expect(report.refused).toEqual([]);
    expect(report.units).toHaveLength(1);
    expect(report.units[0]?.buckets).toEqual(buckets(expected));
    expect(sumBuckets(report.units[0]!.buckets)).toBe(10_000n);
    expect(report.totals).toEqual([{ currency: CURRENCY, gross: "10000", buckets: buckets(expected) }]);
    if (state <= 5 || state === 8) {
      const bucket = state === 3 ? "challenged" : state === 8 ? "released" : "reservedUnearned";
      expect(report.units[0]?.recipientBalancesKnown).toBe(true);
      expect(report.recipients.map(row => [row.recipient, row.role, row.amount, row.bucket])).toEqual([
        [LEG_ONE, "leg", "6000", bucket], [LEG_TWO, "leg", "3750", bucket],
        [FEE_RECIPIENT, "fee", "250", bucket],
      ]);
    }
    if (state === 7 || state === 9) {
      expect(report.units[0]?.recipientBalancesKnown).toBe(true);
      expect(report.recipients).toEqual([{
        currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: PAYER,
        role: "payer-refund", amount: "10000", bucket: state === 7 ? "refundOwed" : "refunded",
      }]);
    }
  });

  const unreachable: [string, number, bigint, bigint][] = [
    ...[1, 2, 3, 4, 5].flatMap(state => [
      [`state ${state} has a claim`, state, 10_000n, 1n],
      [`state ${state} has partial liability`, state, 9_999n, 0n],
    ] as [string, number, bigint, bigint][]),
    ["release allocation has zero liability and no claims", 6, 0n, 0n],
    ["release allocation has zero liability with claims", 6, 0n, 1n],
    ["release allocation has no claims", 6, 3_000n, 0n],
    ["refund allocation has partial liability", 7, 3_000n, 1n],
    ["refund allocation has two claims", 7, 10_000n, 2n],
    ["released unit retains liability", 8, 1n, 0n],
    ["released unit retains claims", 8, 0n, 1n],
    ["refunded unit retains liability", 9, 1n, 0n],
    ["refunded unit retains claims", 9, 0n, 1n],
    ["liability exceeds gross", 6, 10_001n, 1n],
    ["negative liability", 6, -1n, 1n],
    ["negative claims", 6, 3_000n, -1n],
  ];

  it.each(unreachable)("refuses unreachable counters: %s", (_label, state, liability, remainingClaimCount) => {
    expectRefusal(unit({ state, liability, remainingClaimCount }), "unreachable_state");
  });

  it.each([-1, 0, 10, 1.5, NaN, Infinity, -Infinity])("refuses unknown state %s", state => {
    expectRefusal(unit({ state }), "unknown_state");
  });

  it("does not guess recipient balances after some release claims have been paid", () => {
    const report = buildUnitBalanceReport([source({ units: [unit({
      state: 6, liability: 3_000n, remainingClaimCount: 2n,
    })] })]);
    expect(report.units[0]?.recipientBalancesKnown).toBe(false);
    expect(report.units[0]?.buckets).toEqual(buckets({ earnedUnpaid: "3000", released: "7000" }));
    expect(report.recipients).toEqual([]);
  });

  it("knows the full leg and fee balances when a release allocation has full liability", () => {
    const report = buildUnitBalanceReport([source({ units: [unit({
      state: 6, liability: 10_000n, remainingClaimCount: 3n,
    })] })]);
    expect(report.units[0]?.recipientBalancesKnown).toBe(true);
    expect(report.units[0]?.buckets).toEqual(buckets({ earnedUnpaid: "10000" }));
    expect(report.recipients.map(row => [row.role, row.amount, row.bucket])).toEqual([
      ["leg", "6000", "earnedUnpaid"], ["leg", "3750", "earnedUnpaid"], ["fee", "250", "earnedUnpaid"],
    ]);
  });

  it("counts copies across source and unit-id casing once", () => {
    const report = buildUnitBalanceReport([
      source(),
      source({ escrow: `0x${"A".repeat(40)}`, units: [unit({ unitId: `0x${"A".repeat(64)}` })] }),
    ]);
    expect(report.units).toHaveLength(1);
    expect(report.recipients).toHaveLength(3);
    expect(report.totals[0]?.gross).toBe("10000");
    expect(report.refused).toEqual([]);
    expect(report.duplicatesIgnored).toBe(1);
    expect(report.units[0]?.source).toBe(SOURCE);
    expect(report.units[0]?.unitId).toBe(UNIT_ID);
  });

  it.each(["", "0x1234", `0x${"a".repeat(63)}`, `0x${"a".repeat(65)}`, `0x${"z".repeat(64)}`, "a".repeat(64)])(
    "refuses malformed unit ID %s", unitId => expectRefusal(unit({ unitId }), "invalid_unit_id"),
  );

  it("refuses every copy of a conflicting duplicate and keeps an unrelated unit", () => {
    const report = buildUnitBalanceReport([
      source({ units: [unit(), unit({ unitId: OTHER_UNIT_ID })] }),
      source({ units: [unit({ state: 9 })] }),
      source(),
    ]);
    expect(report.refused).toEqual(Array.from({ length: 3 }, () => ({
      source: SOURCE, unitId: UNIT_ID, reason: "conflicting_duplicate",
    })));
    expect(report.units.map(row => row.unitId)).toEqual([OTHER_UNIT_ID]);
    expect(report.recipients).toHaveLength(3);
    expect(report.totals[0]?.gross).toBe("10000");
    expect(report.duplicatesIgnored).toBe(0);
  });

  const conflictingSources: [string, Partial<UnitBalanceSource>][] = [
    ["payer", { payer: address("1") }],
    ["block number", { blockNumber: 12_346n }],
    ["block hash", { blockHash: hash("4") }],
    ["finality", { finality: "safe" }],
    ["token", { currency: { token: address("1"), assetReality: "real" } }],
    ["asset reality", { currency: { token: TOKEN, assetReality: "test" } }],
  ];

  it.each(conflictingSources)("detects declared source conflict in %s", (_label, change) => {
    const report = buildUnitBalanceReport([source(), source(change)]);
    expect(report.units).toEqual([]);
    expect(report.recipients).toEqual([]);
    expect(report.totals).toEqual([]);
    expect(report.testOrUnknown).toEqual([]);
    expect(report.refused).toEqual([
      { source: SOURCE, unitId: UNIT_ID, reason: "conflicting_duplicate" },
      { source: SOURCE, unitId: UNIT_ID, reason: "conflicting_duplicate" },
    ]);
    expect(report.duplicatesIgnored).toBe(0);
  });

  const conflictingUnits: [string, Partial<UnitBalanceUnit>][] = [
    ["state", { state: 9 }],
    ["liability", { liability: 1n }],
    ["claim count", { remainingClaimCount: 1n }],
    ...([
      ["milestone index", { milestoneIndex: 1n }],
      ["step id", { stepId: hash("4") }],
      ["required tier", { requiredTier: 2 }],
      ["requested tier", { requestedTier: 2 }],
      ["gross", { g: 10_001n }],
      ["fee", { f: 249n }],
      ["net", { n: 9_751n }],
      ["fee rate", { feeBps: 251 }],
      ["fee recipient", { feeRecipient: address("1") }],
      ["reclaim timestamp", { reclaimAt: 1_900_000_001n }],
      ["composition schema version", { compositionSchemaVersion: 2 }],
      ["composition root", { compositionRoot: hash("5") }],
      ["payout recipient", { payouts: [{ recipient: address("1"), amount: 6_000n }, { recipient: LEG_TWO, amount: 3_750n }] }],
      ["payout amount", { payouts: [{ recipient: LEG_ONE, amount: 6_001n }, { recipient: LEG_TWO, amount: 3_750n }] }],
      ["payout order", { payouts: [{ recipient: LEG_TWO, amount: 3_750n }, { recipient: LEG_ONE, amount: 6_000n }] }],
    ] satisfies [string, Partial<UnitConfig>][]).map(([label, change]): [string, Partial<UnitBalanceUnit>] => [label, { config: config(change) }]),
  ];

  it.each(conflictingUnits)("detects declared unit conflict in %s before validation", (_label, change) => {
    const report = buildUnitBalanceReport([source({ units: [unit(), unit(change)] })]);
    expect(report.units).toEqual([]);
    expect(report.recipients).toEqual([]);
    expect(report.totals).toEqual([]);
    expect(report.refused.map(row => row.reason)).toEqual(["conflicting_duplicate", "conflicting_duplicate"]);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it("keeps the same unit id distinct on a different chain or escrow", () => {
    const report = buildUnitBalanceReport([source(), source({ chainId: 31338 }), source({ escrow: address("1") })]);
    expect(report.units).toHaveLength(3);
    expect(report.units.map(row => row.source)).toEqual([SOURCE, `31338:${ESCROW}`, `31337:${address("1")}`]);
    expect(report.totals.map(row => [row.currency.chainId, row.gross])).toEqual([[31337, "20000"], [31338, "10000"]]);
    expect(report.refused).toEqual([]);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it("ignores injected recipient selectors at every input level", () => {
    const cleanSources = [source({ units: [
      unit(), unit({ unitId: OTHER_UNIT_ID, state: 7, liability: 10_000n, remainingClaimCount: 1n }),
    ] })];
    const injectedSources = cleanSources.map(snapshot => ({
      ...snapshot, payee: address("1"), payTo: address("2"), recipient: address("3"),
      currency: { ...snapshot.currency, payee: address("1"), payTo: address("2"), recipient: address("3") },
      units: snapshot.units.map(snapshotUnit => ({
        ...snapshotUnit, payee: address("1"), payTo: address("2"), recipient: address("3"),
        config: {
          ...snapshotUnit.config, payee: address("1"), payTo: address("2"), recipient: address("3"),
          payouts: snapshotUnit.config.payouts.map(payout => ({ ...payout, payee: address("1"), payTo: address("2") })),
        },
      })),
    }));
    expect(buildUnitBalanceReport(injectedSources)).toEqual(buildUnitBalanceReport(cleanSources));
    const duplicateReport = buildUnitBalanceReport([cleanSources[0]!, injectedSources[0]!]);
    expect(duplicateReport.refused).toEqual([]);
    expect(duplicateReport.duplicatesIgnored).toBe(2);
  });

  it.each(["safe", "unsafe"] as const)("places every valid %s snapshot unit and its known rows in unconfirmed", finality => {
    const snapshots = reachable.map(([state, liability, remainingClaimCount]) => unit({
      unitId: `0x${state.toString(16).repeat(64)}`, state, liability, remainingClaimCount,
    }));
    const report = buildUnitBalanceReport([source({ finality, units: [
      ...snapshots, unit({ unitId: hash("c"), liability: 1n }),
    ] })]);
    expect(report.units).toHaveLength(9);
    for (const row of report.units) expect(row.buckets).toEqual(buckets({ unconfirmed: "10000" }));
    expect(report.recipients.every(row => row.bucket === "unconfirmed")).toBe(true);
    expect(report.recipients).toHaveLength(20);
    expect(report.units.find(row => row.state === 6)?.recipientBalancesKnown).toBe(false);
    expect(report.totals).toEqual([{ currency: CURRENCY, gross: "90000", buckets: buckets({ unconfirmed: "90000" }) }]);
    expect(report.refused).toEqual([{ source: SOURCE, unitId: hash("c"), reason: "unreachable_state" }]);
  });

  it("keeps test and unknown currencies out of real totals", () => {
    const report = buildUnitBalanceReport([
      source(),
      source({ escrow: address("1"), currency: { token: TOKEN, assetReality: "test" } }),
      source({ escrow: address("2"), currency: { token: TOKEN, assetReality: "unknown" }, finality: "safe" }),
    ]);
    expect(report.units).toHaveLength(3);
    expect(report.totals).toEqual([{ currency: CURRENCY, gross: "10000", buckets: buckets({ released: "10000" }) }]);
    expect(report.testOrUnknown).toEqual([
      { currency: { ...CURRENCY, assetReality: "test" }, gross: "10000", buckets: buckets({ released: "10000" }) },
      { currency: { ...CURRENCY, assetReality: "unknown" }, gross: "10000", buckets: buckets({ unconfirmed: "10000" }) },
    ]);
  });

  it("groups different real tokens separately and normalizes currency address casing", () => {
    const report = buildUnitBalanceReport([
      source({ currency: { token: `0x${"C".repeat(40)}`, assetReality: "real" } }),
      source({ escrow: address("1") }),
      source({ escrow: address("2"), currency: { token: address("1"), assetReality: "real" } }),
    ]);
    expect(report.units[0]?.currency).toEqual(CURRENCY);
    expect(report.totals).toEqual([
      { currency: CURRENCY, gross: "20000", buckets: buckets({ released: "20000" }) },
      { currency: { ...CURRENCY, token: address("1") }, gross: "10000", buckets: buckets({ released: "10000" }) },
    ]);
  });

  it("preserves exact bigint amounts above Number.MAX_SAFE_INTEGER", () => {
    const gross = 10_000_000_000_000_000_010_000n;
    const fee = gross * 250n / 10_000n;
    const net = gross - fee;
    const report = buildUnitBalanceReport([source({ units: [unit({ config: config({
      g: gross, f: fee, n: net,
      payouts: [{ recipient: LEG_ONE, amount: net - 1n }, { recipient: LEG_TWO, amount: 1n }],
    }) })] })]);
    expect(report.refused).toEqual([]);
    expect(report.units[0]?.gross).toBe(gross.toString());
    expect(report.units[0]?.buckets.released).toBe(gross.toString());
    expect(report.totals[0]?.gross).toBe(gross.toString());
    expect(report.recipients.map(row => row.amount)).toEqual([(net - 1n).toString(), "1", fee.toString()]);
    expect(report.recipients.reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(gross);
  });

  it("is deterministic without mutating frozen input snapshots", () => {
    function freeze<T>(value: T): T {
      if (value !== null && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    }
    const snapshots = freeze([source()]);
    const before = structuredClone(snapshots);
    expect(buildUnitBalanceReport(snapshots)).toEqual(buildUnitBalanceReport(snapshots));
    expect(snapshots).toEqual(before);
  });

  it("returns an empty report for empty inputs", () => {
    expect(buildUnitBalanceReport([])).toEqual({
      units: [], recipients: [], totals: [], testOrUnknown: [], refused: [], duplicatesIgnored: 0,
    });
    expect(buildUnitBalanceReport([source({ units: [] })])).toEqual(buildUnitBalanceReport([]));
  });
});
