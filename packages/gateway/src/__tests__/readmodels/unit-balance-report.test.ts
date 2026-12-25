import { describe, expect, it } from "vitest";
import { feeScheduleHash, payoutConfigHash, type UnitConfig } from "@pcc/contracts/vnext";
import {
  buildUnitBalanceReport,
  type BalanceBucket,
  type RecordedUnitSelection,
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
const TEST_CURRENCY = { ...CURRENCY, assetReality: "test" as const };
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

function testSource(overrides: Partial<UnitBalanceSource> = {}): UnitBalanceSource {
  return source({ currency: { token: TOKEN, assetReality: "test" }, ...overrides });
}

function recordedFor(...sources: readonly UnitBalanceSource[]): RecordedUnitSelection[] {
  return sources.flatMap(snapshot => snapshot.units.flatMap(snapshotUnit => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(snapshotUnit.unitId)
      || !/^0x[0-9a-fA-F]{40}$/.test(snapshot.escrow)) return [];
    try {
      const escrow = snapshot.escrow.toLowerCase() as `0x${string}`;
      const unitId = snapshotUnit.unitId.toLowerCase() as `0x${string}`;
      const { g, f, n, feeBps, feeRecipient, payouts } = snapshotUnit.config;
      return [{
        chainId: snapshot.chainId,
        escrow,
        unitId,
        payoutConfigHash: payoutConfigHash(unitId, payouts.map(payout => ({
          ...payout, recipient: payout.recipient.toLowerCase() as `0x${string}`,
        }))),
        feeScheduleHash: feeScheduleHash({
          chainId: BigInt(snapshot.chainId), escrow, settlementUnitId: unitId,
          g, f, n, feeBps, feeRecipient: feeRecipient.toLowerCase() as `0x${string}`,
        }),
      }];
    } catch {
      // Malformed snapshots are refused before their recorded selection is checked.
      return [];
    }
  }));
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

function expectNoCredit(report: ReturnType<typeof buildUnitBalanceReport>, reason: string): void {
  expect(report.units).toEqual([]);
  expect(report.recipients).toEqual([]);
  expect(report.totals).toEqual([]);
  expect(report.testOrUnknown).toEqual([]);
  expect(report.refused).toEqual([{ source: SOURCE, unitId: UNIT_ID, reason }]);
  expect(report.duplicatesIgnored).toBe(0);
}

function expectRefusal(snapshot: UnitBalanceUnit, reason: string): void {
  const sources = [source({ units: [snapshot] })];
  const report = buildUnitBalanceReport(sources, recordedFor(...sources));
  expect(report.units).toEqual([]);
  expect(report.recipients).toEqual([]);
  expect(report.totals).toEqual([]);
  expect(report.testOrUnknown).toEqual([]);
  expect(report.refused).toEqual([{ source: SOURCE, unitId: snapshot.unitId, reason }]);
  expect(report.duplicatesIgnored).toBe(0);
  expect(report.recordsIgnored).toBe(0);
}

describe("buildUnitBalanceReport", () => {
  it("reports a released unit as three exact recipient rows and real currency totals", () => {
    const sources = [source()];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
      testOrUnknown: [], refused: [], duplicatesIgnored: 0, recordsIgnored: 0,
    });
    expect(report.recipients.reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(10_000n);
  });

  it("refuses an unrecorded unit without crediting any balance", () => {
    const report = buildUnitBalanceReport([testSource()], []);
    expectNoCredit(report, "unrecorded_unit");
    expect(report.recordsIgnored).toBe(0);
  });

  it("refuses a swapped leg recipient even when the payouts still sum to net", () => {
    const recorded = recordedFor(testSource());
    const swappedRecipient = address("1");
    const snapshots = [testSource({ units: [unit({ config: config({ payouts: [
      { recipient: LEG_ONE, amount: 6_000n }, { recipient: swappedRecipient, amount: 3_750n },
    ] }) })] })];
    const report = buildUnitBalanceReport(snapshots, recorded);
    expectNoCredit(report, "recorded_selection_mismatch");
    expect(report.recipients.some(row => row.recipient === swappedRecipient)).toBe(false);
    expect(report.recordsIgnored).toBe(0);
  });

  it("refuses a moved leg amount even when the payouts still sum to net", () => {
    const recorded = recordedFor(testSource());
    const snapshots = [testSource({ units: [unit({ config: config({ payouts: [
      { recipient: LEG_ONE, amount: 6_001n }, { recipient: LEG_TWO, amount: 3_749n },
    ] }) })] })];
    const report = buildUnitBalanceReport(snapshots, recorded);
    expectNoCredit(report, "recorded_selection_mismatch");
    expect(report.recordsIgnored).toBe(0);
  });

  it("refuses a changed fee recipient with unchanged fee and net amounts", () => {
    const recorded = recordedFor(testSource());
    const snapshots = [testSource({ units: [unit({ config: config({ feeRecipient: address("1") }) })] })];
    const report = buildUnitBalanceReport(snapshots, recorded);
    expectNoCredit(report, "recorded_selection_mismatch");
    expect(report.recordsIgnored).toBe(0);
  });

  it.each([1n << 256n, 1n << 257n])("refuses an unencodable commitment for gross %s as invalid config", gross => {
    const fee = gross * 250n / 10_000n;
    const net = gross - fee;
    const sources = [testSource({ units: [unit({ config: config({
      g: gross, f: fee, n: net, payouts: [{ recipient: LEG_ONE, amount: net }],
    }) })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(testSource()));
    expectNoCredit(report, "invalid_config");
    expect(report.recordsIgnored).toBe(0);
  });

  it.each([
    ["invalid_config", unit({ config: config({ g: 10_001n }), state: 0, liability: 1n })],
    ["unknown_state", unit({ state: 0, liability: 1n })],
    ["unreachable_state", unit({ liability: 1n })],
  ])("checks %s before requiring a recorded selection", (reason, snapshot) => {
    const report = buildUnitBalanceReport([testSource({ units: [snapshot] })], []);
    expectNoCredit(report, reason);
    expect(report.recordsIgnored).toBe(0);
  });

  it.each([
    ["escrow", { escrow: address("1") }],
    ["chain ID", { chainId: 31338 }],
  ] satisfies [string, Partial<RecordedUnitSelection>][])("does not match a record with a different %s", (_label, change) => {
    const sources = [testSource()];
    const recorded = recordedFor(...sources).map(record => ({ ...record, ...change }));
    const report = buildUnitBalanceReport(sources, recorded);
    expectNoCredit(report, "unrecorded_unit");
    expect(report.recordsIgnored).toBe(0);
  });

  it("counts identical records once regardless of hex casing", () => {
    const sources = [testSource()];
    const recorded = recordedFor(...sources);
    const record = recorded[0]!;
    const upperHex = (value: string): string => `0x${value.slice(2).toUpperCase()}`;
    const upperRecord = {
      ...record,
      escrow: upperHex(record.escrow),
      unitId: upperHex(record.unitId),
      payoutConfigHash: upperHex(record.payoutConfigHash),
      feeScheduleHash: upperHex(record.feeScheduleHash),
    };
    const report = buildUnitBalanceReport(sources, [...recorded, upperRecord]);
    expect(report).toEqual(buildUnitBalanceReport(sources, recorded));
    expect(report.units).toHaveLength(1);
    expect(report.recipients).toHaveLength(3);
    expect(report.testOrUnknown).toEqual([{
      currency: TEST_CURRENCY, gross: "10000", buckets: buckets({ released: "10000" }),
    }]);
    expect(report.refused).toEqual([]);
    expect(report.recordsIgnored).toBe(0);
  });

  it.each(["payoutConfigHash", "feeScheduleHash"] as const)(
    "refuses every snapshot with conflicting recorded %s and keeps an unrelated unit", field => {
      const sources = [
        testSource({ units: [unit(), unit({ unitId: OTHER_UNIT_ID })] }),
        testSource(),
      ];
      const recorded = recordedFor(...sources);
      const report = buildUnitBalanceReport(sources, [...recorded, { ...recorded[0]!, [field]: hash("1") }]);
      expect(report.refused).toEqual([
        { source: SOURCE, unitId: UNIT_ID, reason: "conflicting_record" },
        { source: SOURCE, unitId: UNIT_ID, reason: "conflicting_record" },
      ]);
      expect(report.units.map(row => row.unitId)).toEqual([OTHER_UNIT_ID]);
      expect(report.recipients).toHaveLength(3);
      expect(report.recipients.every(row => row.unitId === OTHER_UNIT_ID)).toBe(true);
      expect(report.totals).toEqual([]);
      expect(report.testOrUnknown).toEqual([{
        currency: TEST_CURRENCY, gross: "10000", buckets: buckets({ released: "10000" }),
      }]);
      expect(report.duplicatesIgnored).toBe(0);
      expect(report.recordsIgnored).toBe(0);
    },
  );

  it.each([
    ["unit ID", { unitId: "0x1234" }],
    ["escrow", { escrow: "0x1234" }],
    ["payout hash", { payoutConfigHash: "0x1234" }],
    ["fee hash", { feeScheduleHash: "0x1234" }],
    ["nonhex payout hash", { payoutConfigHash: `0x${"z".repeat(64)}` }],
  ] satisfies [string, Partial<RecordedUnitSelection>][])("ignores a malformed recorded %s", (_label, change) => {
    const sources = [testSource()];
    const recorded = recordedFor(...sources).map(record => ({ ...record, ...change }));
    const report = buildUnitBalanceReport(sources, recorded);
    expectNoCredit(report, "unrecorded_unit");
    expect(report.recordsIgnored).toBe(1);
  });

  it("ignores a malformed record beside a valid selection without causing a conflict", () => {
    const sources = [testSource()];
    const recorded = recordedFor(...sources);
    const report = buildUnitBalanceReport(sources, [...recorded, { ...recorded[0]!, feeScheduleHash: "0x1234" }]);
    expect(report.units).toHaveLength(1);
    expect(report.recipients).toHaveLength(3);
    expect(report.refused).toEqual([]);
    expect(report.recordsIgnored).toBe(1);
  });

  it("credits a plain payee that has no grant or other input reference", () => {
    const plainPayee = address("7");
    const sources = [testSource({ units: [unit({ config: config({ payouts: [
      { recipient: plainPayee, amount: 9_750n },
    ] }) })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.refused).toEqual([]);
    expect(report.recipients).toEqual([
      { currency: TEST_CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: plainPayee, role: "leg", amount: "9750", bucket: "released" },
      { currency: TEST_CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: FEE_RECIPIENT, role: "fee", amount: "250", bucket: "released" },
    ]);
    expect(report.testOrUnknown).toEqual([{
      currency: TEST_CURRENCY, gross: "10000", buckets: buckets({ released: "10000" }),
    }]);
    expect(report.recordsIgnored).toBe(0);
  });

  it("refuses a retry read that changes from full release liability to released", () => {
    const sources = [
      testSource({ units: [unit({ state: 6, liability: 10_000n, remainingClaimCount: 3n })] }),
      testSource(),
    ];
    const recorded = recordedFor(sources[0]!);
    const report = buildUnitBalanceReport(sources, recorded);
    expect(report.units).toEqual([]);
    expect(report.recipients).toEqual([]);
    expect(report.totals).toEqual([]);
    expect(report.testOrUnknown).toEqual([]);
    expect(report.refused).toEqual([
      { source: SOURCE, unitId: UNIT_ID, reason: "conflicting_duplicate" },
      { source: SOURCE, unitId: UNIT_ID, reason: "conflicting_duplicate" },
    ]);
    expect(report.duplicatesIgnored).toBe(0);
    expect(report.recordsIgnored).toBe(0);
  });

  it("counts a repeated released retry read once with the same record", () => {
    const sources = [testSource(), testSource()];
    const recorded = recordedFor(sources[0]!);
    const report = buildUnitBalanceReport(sources, recorded);
    expect(report.units).toHaveLength(1);
    expect(report.recipients).toHaveLength(3);
    expect(report.totals).toEqual([]);
    expect(report.testOrUnknown).toEqual([{
      currency: TEST_CURRENCY, gross: "10000", buckets: buckets({ released: "10000" }),
    }]);
    expect(report.refused).toEqual([]);
    expect(report.duplicatesIgnored).toBe(1);
    expect(report.recordsIgnored).toBe(0);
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
    const sources = [source({ units: [unit({ config: config({
      g: 5n, f: 0n, n: 5n, feeBps: 0, feeRecipient: ZERO,
      payouts: [{ recipient: LEG_ONE, amount: 5n }],
    }) })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.refused).toEqual([]);
    expect(report.recipients).toEqual([
      { currency: CURRENCY, source: SOURCE, unitId: UNIT_ID, recipient: LEG_ONE, role: "leg", amount: "5", bucket: "released" },
    ]);
    expect(report.units[0]?.gross).toBe("5");
  });

  it("allows a positive fee rate whose floor is zero and omits the zero fee row", () => {
    const sources = [source({ units: [unit({ config: config({
      g: 5n, f: 0n, n: 5n, feeBps: 1,
      payouts: [{ recipient: LEG_ONE, amount: 5n }],
    }) })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    const sources = [source({ units: [unit({ state, liability, remainingClaimCount })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.refused).toEqual([]);
    expect(report.units).toHaveLength(1);
    expect(report.units[0]?.buckets).toEqual(buckets(expected));
    expect(sumBuckets(report.units[0]!.buckets)).toBe(10_000n);
    expect(["challenged", "refundOwed", "refunded"].filter(bucket =>
      report.units[0]!.buckets[bucket as BalanceBucket] !== "0")).toHaveLength(state === 3 || state === 7 || state === 9 ? 1 : 0);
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
    const sources = [source({ units: [unit({
      state: 6, liability: 3_000n, remainingClaimCount: 2n,
    })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.units[0]?.recipientBalancesKnown).toBe(false);
    expect(report.units[0]?.buckets).toEqual(buckets({ earnedUnpaid: "3000", released: "7000" }));
    expect(report.recipients).toEqual([]);
  });

  it("knows the full leg and fee balances when a release allocation has full liability", () => {
    const sources = [source({ units: [unit({
      state: 6, liability: 10_000n, remainingClaimCount: 3n,
    })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.units[0]?.recipientBalancesKnown).toBe(true);
    expect(report.units[0]?.buckets).toEqual(buckets({ earnedUnpaid: "10000" }));
    expect(report.recipients.map(row => [row.role, row.amount, row.bucket])).toEqual([
      ["leg", "6000", "earnedUnpaid"], ["leg", "3750", "earnedUnpaid"], ["fee", "250", "earnedUnpaid"],
    ]);
  });

  it("counts copies across source and unit-id casing once", () => {
    const sources = [
      source(),
      source({ escrow: `0x${"A".repeat(40)}`, units: [unit({ unitId: `0x${"A".repeat(64)}` })] }),
    ];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    const sources = [
      source({ units: [unit(), unit({ unitId: OTHER_UNIT_ID })] }),
      source({ units: [unit({ state: 9 })] }),
      source(),
    ];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    const sources = [source(), source(change)];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    const sources = [source({ units: [unit(), unit(change)] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.units).toEqual([]);
    expect(report.recipients).toEqual([]);
    expect(report.totals).toEqual([]);
    expect(report.refused.map(row => row.reason)).toEqual(["conflicting_duplicate", "conflicting_duplicate"]);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it("keeps the same unit id distinct on a different chain or escrow", () => {
    const sources = [source(), source({ chainId: 31338 }), source({ escrow: address("1") })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    expect(buildUnitBalanceReport(injectedSources, recordedFor(...injectedSources)))
      .toEqual(buildUnitBalanceReport(cleanSources, recordedFor(...cleanSources)));
    const duplicateSources = [cleanSources[0]!, injectedSources[0]!];
    const duplicateReport = buildUnitBalanceReport(duplicateSources, recordedFor(...duplicateSources));
    expect(duplicateReport.refused).toEqual([]);
    expect(duplicateReport.duplicatesIgnored).toBe(2);
  });

  it.each(["safe", "unsafe"] as const)("places every valid %s snapshot unit and its known rows in unconfirmed", finality => {
    const snapshots = reachable.map(([state, liability, remainingClaimCount]) => unit({
      unitId: `0x${state.toString(16).repeat(64)}`, state, liability, remainingClaimCount,
    }));
    const sources = [source({ finality, units: [
      ...snapshots, unit({ unitId: hash("c"), liability: 1n }),
    ] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.units).toHaveLength(9);
    for (const row of report.units) expect(row.buckets).toEqual(buckets({ unconfirmed: "10000" }));
    expect(report.recipients.every(row => row.bucket === "unconfirmed")).toBe(true);
    expect(report.recipients).toHaveLength(20);
    expect(report.units.find(row => row.state === 6)?.recipientBalancesKnown).toBe(false);
    expect(report.totals).toEqual([{ currency: CURRENCY, gross: "90000", buckets: buckets({ unconfirmed: "90000" }) }]);
    expect(report.refused).toEqual([{ source: SOURCE, unitId: hash("c"), reason: "unreachable_state" }]);
  });

  it("keeps test and unknown currencies out of real totals", () => {
    const sources = [
      source(),
      source({ escrow: address("1"), currency: { token: TOKEN, assetReality: "test" } }),
      source({ escrow: address("2"), currency: { token: TOKEN, assetReality: "unknown" }, finality: "safe" }),
    ];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
    expect(report.units).toHaveLength(3);
    expect(report.totals).toEqual([{ currency: CURRENCY, gross: "10000", buckets: buckets({ released: "10000" }) }]);
    expect(report.testOrUnknown).toEqual([
      { currency: { ...CURRENCY, assetReality: "test" }, gross: "10000", buckets: buckets({ released: "10000" }) },
      { currency: { ...CURRENCY, assetReality: "unknown" }, gross: "10000", buckets: buckets({ unconfirmed: "10000" }) },
    ]);
  });

  it("groups different real tokens separately and normalizes currency address casing", () => {
    const sources = [
      source({ currency: { token: `0x${"C".repeat(40)}`, assetReality: "real" } }),
      source({ escrow: address("1") }),
      source({ escrow: address("2"), currency: { token: address("1"), assetReality: "real" } }),
    ];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    const sources = [source({ units: [unit({ config: config({
      g: gross, f: fee, n: net,
      payouts: [{ recipient: LEG_ONE, amount: net - 1n }, { recipient: LEG_TWO, amount: 1n }],
    }) })] })];
    const report = buildUnitBalanceReport(sources, recordedFor(...sources));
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
    const recorded = freeze(recordedFor(...snapshots));
    const before = structuredClone(snapshots);
    const recordedBefore = structuredClone(recorded);
    expect(buildUnitBalanceReport(snapshots, recorded)).toEqual(buildUnitBalanceReport(snapshots, recorded));
    expect(snapshots).toEqual(before);
    expect(recorded).toEqual(recordedBefore);
  });

  it("returns an empty report for empty inputs", () => {
    const sources: UnitBalanceSource[] = [];
    const emptySources = [source({ units: [] })];
    expect(buildUnitBalanceReport(sources, recordedFor(...sources))).toEqual({
      units: [], recipients: [], totals: [], testOrUnknown: [], refused: [], duplicatesIgnored: 0, recordsIgnored: 0,
    });
    expect(buildUnitBalanceReport(emptySources, recordedFor(...emptySources)))
      .toEqual(buildUnitBalanceReport(sources, recordedFor(...sources)));
  });
});
