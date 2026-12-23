import { describe, expect, it } from "vitest";
import type { UnitConfig } from "@pcc/contracts/vnext";
import {
  buildUnitBalanceReport,
  type UnitBalanceSource,
  type UnitBalanceUnit,
} from "../../readmodels/unit-balance-report.js";

const address = (digit: string): `0x${string}` => `0x${digit.repeat(40)}`;
const ESCROW = address("A");
const PAYER = address("B");
const TOKEN = address("C");
const LEG_ONE = address("D");
const LEG_TWO = address("E");
const FEE_RECIPIENT = address("F");
const UNTRUSTED_RECIPIENT = address("9");
const CURRENCY = `31337:${TOKEN.toLowerCase()}`;
const SOURCE = `31337:${ESCROW.toLowerCase()}`;
const ZERO_BUCKETS = {
  reservedUnearned: "0",
  challenged: "0",
  earnedUnpaid: "0",
  released: "0",
  refundOwed: "0",
  refunded: "0",
  unconfirmed: "0",
};

function config(overrides: Partial<UnitConfig> = {}): UnitConfig {
  return {
    milestoneIndex: 0n,
    stepId: `0x${"01".repeat(32)}`,
    requiredTier: 1,
    requestedTier: 1,
    g: 10_000n,
    n: 9_750n,
    f: 250n,
    feeBps: 250,
    feeRecipient: FEE_RECIPIENT,
    reclaimAt: 2_000_000_000n,
    compositionSchemaVersion: 0,
    compositionRoot: `0x${"00".repeat(32)}`,
    payouts: [
      { recipient: LEG_ONE, amount: 6_000n },
      { recipient: LEG_TWO, amount: 3_750n },
    ],
    ...overrides,
  };
}

function unit(overrides: Partial<UnitBalanceUnit> = {}): UnitBalanceUnit {
  return {
    unitId: "unit-1",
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
    blockHash: `0x${"ab".repeat(32)}`,
    finality: "finalized",
    currency: { token: TOKEN, assetReality: "real" },
    units: [unit()],
    ...overrides,
  };
}

function expectExcluded(report: ReturnType<typeof buildUnitBalanceReport>, count = 1): void {
  expect(report.units).toEqual([]);
  expect(report.recipients).toEqual([]);
  expect(report.totals).toEqual({});
  expect(report.testOrUnknown).toEqual({});
  expect(report.refused).toHaveLength(count);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

describe("buildUnitBalanceReport", () => {
  it("reports a released unit's two payout legs and exact fee", () => {
    const report = buildUnitBalanceReport([source()]);

    expect(report.refused).toEqual([]);
    expect(report.totals).toEqual({ [CURRENCY]: { ...ZERO_BUCKETS, released: "10000" } });
    expect(report.units).toMatchObject([
      {
        currency: CURRENCY,
        source: SOURCE,
        unitId: "unit-1",
        state: 8,
        gross: "10000",
        buckets: { ...ZERO_BUCKETS, released: "10000" },
      },
    ]);
    expect(report.recipients).toEqual([
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: LEG_ONE.toLowerCase(), role: "leg", amount: "6000", bucket: "released" },
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: LEG_TWO.toLowerCase(), role: "leg", amount: "3750", bucket: "released" },
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: FEE_RECIPIENT.toLowerCase(), role: "fee", amount: "250", bucket: "released" },
    ]);
    expect(report.recipients.reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(10_000n);
  });

  it.each([
    ["gross differs from net plus fee", config({ g: 10_001n })],
    ["payout legs differ from net", config({ payouts: [{ recipient: LEG_ONE, amount: 9_749n }] })],
    ["fee is one below the exact floor", config({ f: 249n, n: 9_751n, payouts: [{ recipient: LEG_ONE, amount: 9_751n }] })],
  ])("refuses a unit when %s", (_description, invalidConfig) => {
    expectExcluded(buildUnitBalanceReport([source({ units: [unit({ config: invalidConfig })] })]));
  });

  it("deduplicates deep-equal units across sources with a case-insensitive escrow key", () => {
    const original = source();
    const duplicate = source({
      escrow: ESCROW.toLowerCase(),
      units: [unit({ config: config({ payouts: config().payouts.map((payout) => ({ ...payout })) }) })],
    });
    const report = buildUnitBalanceReport([original, duplicate]);

    expect(report.units).toHaveLength(1);
    expect(report.recipients).toHaveLength(3);
    expect(report.totals[CURRENCY].released).toBe("10000");
    expect(report.duplicatesIgnored).toBe(1);
    expect(report.refused).toEqual([]);
  });

  it("refuses both copies of a conflicting duplicate", () => {
    const report = buildUnitBalanceReport([
      source({ units: [unit(), unit({ liability: 1n })] }),
    ]);

    expectExcluded(report, 2);
    expect(report.refused.map((entry) => entry.reason)).toEqual(["conflicting_duplicate", "conflicting_duplicate"]);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it("removes every copy when a conflict follows identical duplicates", () => {
    const report = buildUnitBalanceReport([
      source(),
      source(),
      source({ units: [unit({ liability: 1n })] }),
    ]);

    expectExcluded(report, 3);
    expect(report.refused.every((entry) => entry.reason === "conflicting_duplicate")).toBe(true);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it.each([
    ["payer address", { payer: address("8") }],
    ["payer casing", { payer: PAYER.toLowerCase() }],
    ["token address", { currency: { token: address("6"), assetReality: "real" } }],
    ["token casing", { currency: { token: TOKEN.toLowerCase(), assetReality: "real" } }],
    ["block number", { blockNumber: 12_346n }],
    ["block hash", { blockHash: `0x${"cd".repeat(32)}` }],
    ["finality", { finality: "safe" }],
    ["asset reality", { currency: { token: TOKEN, assetReality: "test" } }],
  ] as const)("refuses every copy when the same key has different %s content", (_description, changes) => {
    const report = buildUnitBalanceReport([source(), source(changes)]);

    expectExcluded(report, 2);
    expect(report.refused.every((entry) => entry.reason === "conflicting_duplicate")).toBe(true);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it.each([
    ["fee recipient", config({ feeRecipient: FEE_RECIPIENT.toLowerCase() as `0x${string}` })],
    ["leg recipient", config({ payouts: [{ recipient: LEG_ONE.toLowerCase() as `0x${string}`, amount: 6_000n }, { recipient: LEG_TWO, amount: 3_750n }] })],
  ])("treats changed %s casing as conflicting declared content", (_description, changedConfig) => {
    const report = buildUnitBalanceReport([source({ units: [unit(), unit({ config: changedConfig })] })]);

    expectExcluded(report, 2);
    expect(report.refused.every((entry) => entry.reason === "conflicting_duplicate")).toBe(true);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it("distinguishes NaN and Infinity when checking duplicate content", () => {
    const report = buildUnitBalanceReport([
      source({ units: [unit({ state: Number.NaN }), unit({ state: Number.POSITIVE_INFINITY })] }),
    ]);

    expectExcluded(report, 2);
    expect(report.refused.every((entry) => entry.reason === "conflicting_duplicate")).toBe(true);
    expect(report.duplicatesIgnored).toBe(0);
  });

  it("keeps unrelated valid units when a duplicate group conflicts", () => {
    const report = buildUnitBalanceReport([
      source({ units: [unit(), unit({ liability: 1n }), unit({ unitId: "unrelated-unit" })] }),
    ]);

    expect(report.refused).toHaveLength(2);
    expect(report.refused.every((entry) => entry.unitId === "unit-1" && entry.reason === "conflicting_duplicate")).toBe(true);
    expect(report.units.map((entry) => entry.unitId)).toEqual(["unrelated-unit"]);
    expect(report.recipients).toHaveLength(3);
    expect(report.recipients.every((row) => row.unitId === "unrelated-unit")).toBe(true);
    expect(report.totals[CURRENCY]).toEqual({ ...ZERO_BUCKETS, released: "10000" });
    expect(report.duplicatesIgnored).toBe(0);
  });

  it.each([
    ["chain", { chainId: 31338 }],
    ["escrow", { escrow: address("1") }],
    ["unit", { units: [unit({ unitId: "unit-2" })] }],
  ] as const)("counts a different %s as a different unit key", (_description, changes) => {
    const report = buildUnitBalanceReport([source(), source(changes)]);

    expect(report.units).toHaveLength(2);
    expect(report.refused).toEqual([]);
    expect(report.duplicatesIgnored).toBe(0);
    expect(Object.values(report.totals).reduce((sum, buckets) => sum + BigInt(buckets.released), 0n)).toBe(20_000n);
  });

  it("ignores payee, payTo and recipient fields at every input level", () => {
    const extras = { payee: UNTRUSTED_RECIPIENT, payTo: UNTRUSTED_RECIPIENT, recipient: UNTRUSTED_RECIPIENT };
    const original = source();
    const decorated = {
      ...original,
      ...extras,
      currency: { ...original.currency, ...extras },
      units: original.units.map((entry) => ({
        ...entry,
        ...extras,
        config: {
          ...entry.config,
          ...extras,
          payouts: entry.config.payouts.map((payout) => ({ ...payout, payee: UNTRUSTED_RECIPIENT, payTo: UNTRUSTED_RECIPIENT })),
        },
      })),
    };
    const report = buildUnitBalanceReport([decorated]);

    expect(report).toEqual(buildUnitBalanceReport([original]));
    expect(JSON.stringify(report).toLowerCase()).not.toContain(UNTRUSTED_RECIPIENT.toLowerCase());
  });

  it("ignores unknown fields when deciding whether duplicate content matches", () => {
    const entry = unit();
    const decorated = { ...entry, payTo: UNTRUSTED_RECIPIENT, config: { ...entry.config, payee: UNTRUSTED_RECIPIENT } };
    const report = buildUnitBalanceReport([source({ units: [entry, decorated] })]);

    expect(report.refused).toEqual([]);
    expect(report.duplicatesIgnored).toBe(1);
    expect(report.totals[CURRENCY].released).toBe("10000");
    expect(JSON.stringify(report)).not.toContain(UNTRUSTED_RECIPIENT);
  });

  it("credits a payout's bare address without an account record", () => {
    const bareAddress = address("7");
    const report = buildUnitBalanceReport([source({ units: [unit({ config: config({ payouts: [{ recipient: bareAddress, amount: 9_750n }] }) })] })]);

    expect(report.recipients).toContainEqual({
      currency: CURRENCY,
      source: SOURCE,
      unitId: "unit-1",
      recipient: bareAddress,
      role: "leg",
      amount: "9750",
      bucket: "released",
    });
  });

  it.each([
    [1, 10_000n, { reservedUnearned: "10000" }],
    [2, 10_000n, { reservedUnearned: "10000" }],
    [3, 10_000n, { challenged: "10000" }],
    [4, 10_000n, { reservedUnearned: "10000" }],
    [5, 10_000n, { reservedUnearned: "10000" }],
    [6, 3_000n, { earnedUnpaid: "3000", released: "7000" }],
    [7, 3_000n, { refundOwed: "3000", refunded: "7000" }],
    [8, 0n, { released: "10000" }],
    [9, 0n, { refunded: "10000" }],
  ])("places state %i in disjoint buckets summing to gross", (state, liability, expected) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state, liability, remainingClaimCount: state < 8 ? 2n : 0n })] })]);
    const buckets = { ...ZERO_BUCKETS, ...expected };

    expect(report.refused).toEqual([]);
    expect(report.units[0].buckets).toEqual(buckets);
    expect(report.totals[CURRENCY]).toEqual(buckets);
    expect(Object.values(report.units[0].buckets).reduce((sum, amount) => sum + BigInt(amount), 0n)).toBe(10_000n);
  });

  it.each([1, 2, 3, 4, 5])("refuses state %i with liability below gross", (state) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state, liability: 9_999n })] })]);

    expectExcluded(report);
    expect(report.refused[0].reason).toBe("liability_mismatch");
  });

  it.each([6, 7])("refuses state %i with liability above gross", (state) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state, liability: 10_001n })] })]);

    expectExcluded(report);
    expect(report.refused[0].reason).toBe("liability_mismatch");
  });

  it.each([6, 7])("refuses state %i with negative liability", (state) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state, liability: -1n })] })]);

    expectExcluded(report);
    expect(report.refused[0].reason).toBe("liability_mismatch");
  });

  it("marks partially claimed releases as lacking exact recipient balances", () => {
    const report = buildUnitBalanceReport([
      source({ units: [unit({ state: 6, liability: 3_000n, remainingClaimCount: 2n })] }),
    ]);

    expect(report.refused).toEqual([]);
    expect(report.units[0].recipientBalancesKnown).toBe(false);
    expect(report.units[0].buckets).toEqual({ ...ZERO_BUCKETS, earnedUnpaid: "3000", released: "7000" });
    expect(report.recipients).toEqual([]);
  });

  it.each([
    [0n, "released"],
    [10_000n, "earnedUnpaid"],
  ] as const)("reports exact state 6 recipient balances at liability %s", (liability, bucket) => {
    const report = buildUnitBalanceReport([
      source({ units: [unit({ state: 6, liability, remainingClaimCount: liability === 0n ? 0n : 3n })] }),
    ]);

    expect(report.refused).toEqual([]);
    expect(report.units[0].recipientBalancesKnown).toBe(true);
    expect(report.recipients).toEqual([
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: LEG_ONE.toLowerCase(), role: "leg", amount: "6000", bucket },
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: LEG_TWO.toLowerCase(), role: "leg", amount: "3750", bucket },
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: FEE_RECIPIENT.toLowerCase(), role: "fee", amount: "250", bucket },
    ]);
  });

  it.each([8, 9])("refuses settled state %i with nonzero liability", (state) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state, liability: 1n })] })]);

    expectExcluded(report);
    expect(report.refused[0].reason).toBe("liability_mismatch");
  });

  it.each([8, 9])("refuses settled state %i with a remaining claim", (state) => {
    expectExcluded(buildUnitBalanceReport([source({ units: [unit({ state, remainingClaimCount: 1n })] })]));
  });

  it.each([0, 10, 1.5, Number.NaN])("refuses unknown or noninteger state %s", (state) => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state })] })]);

    expectExcluded(report);
    expect(report.refused[0].reason).toBe("unknown_state");
  });

  it.each(["safe", "unsafe"] as const)("puts a %s source entirely in unconfirmed", (finality) => {
    const report = buildUnitBalanceReport([source({ finality })]);

    expect(report.refused).toEqual([]);
    expect(report.units[0].buckets).toEqual({ ...ZERO_BUCKETS, unconfirmed: "10000" });
    expect(report.totals[CURRENCY]).toEqual({ ...ZERO_BUCKETS, unconfirmed: "10000" });
    expect(report.recipients.every((row) => row.bucket === "unconfirmed")).toBe(true);
    expect(report.recipients.reduce((sum, row) => sum + BigInt(row.amount), 0n)).toBe(10_000n);
  });

  it("refuses malformed units even when the snapshot is not finalized", () => {
    const report = buildUnitBalanceReport([
      source({ finality: "safe", units: [unit({ config: config({ g: 10_001n }) })] }),
    ]);

    expectExcluded(report);
  });

  it.each(["test", "unknown"] as const)("keeps %s assets separate from real totals for the same currency", (assetReality) => {
    const report = buildUnitBalanceReport([
      source(),
      source({ escrow: address("2"), currency: { token: TOKEN.toLowerCase(), assetReality } }),
    ]);

    expect(report.totals).toEqual({ [CURRENCY]: { ...ZERO_BUCKETS, released: "10000" } });
    expect(report.testOrUnknown).toEqual({ [CURRENCY]: { ...ZERO_BUCKETS, released: "10000" } });
    expect(report.units).toHaveLength(2);
  });

  it("sends all refund rows to the source payer", () => {
    const report = buildUnitBalanceReport([source({ units: [unit({ state: 9 })] })]);

    expect(report.recipients).toEqual([
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: PAYER.toLowerCase(), role: "payer-refund", amount: "10000", bucket: "refunded" },
    ]);
  });

  it("splits state 7 refund rows between owed and refunded amounts for the payer", () => {
    const report = buildUnitBalanceReport([
      source({ units: [unit({ state: 7, liability: 3_000n, remainingClaimCount: 1n })] }),
    ]);

    expect(report.refused).toEqual([]);
    expect(report.units[0].recipientBalancesKnown).toBe(true);
    expect(report.recipients).toEqual([
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: PAYER.toLowerCase(), role: "payer-refund", amount: "3000", bucket: "refundOwed" },
      { currency: CURRENCY, source: SOURCE, unitId: "unit-1", recipient: PAYER.toLowerCase(), role: "payer-refund", amount: "7000", bucket: "refunded" },
    ]);
  });

  it("skips a zero fee", () => {
    const noFee = config({ f: 0n, n: 10_000n, feeBps: 0, payouts: [{ recipient: LEG_ONE, amount: 10_000n }] });
    const report = buildUnitBalanceReport([source({ units: [unit({ config: noFee })] })]);

    expect(report.refused).toEqual([]);
    expect(report.recipients).toHaveLength(1);
    expect(report.recipients[0].role).toBe("leg");
    expect(report.recipients[0].amount).toBe("10000");
  });

  it("uses exact bigint fee floors above the safe integer range", () => {
    const g = 900_719_925_474_099_319n;
    const f = (g * 250n) / 10_000n;
    const n = g - f;
    const large = config({ g, f, n, payouts: [{ recipient: LEG_ONE, amount: n }] });
    const report = buildUnitBalanceReport([source({ units: [unit({ config: large })] })]);

    expect(report.refused).toEqual([]);
    expect(report.totals[CURRENCY].released).toBe(g.toString());
    expect(report.recipients.find((row) => row.role === "fee")?.amount).toBe(f.toString());
    expect(report.recipients.find((row) => row.role === "leg")?.amount).toBe(n.toString());
    expect(() => JSON.stringify(report)).not.toThrow();
  });

  it("preserves each source's block snapshot metadata with a decimal block number", () => {
    const snapshot = source({ blockNumber: 9_007_199_254_740_993n });
    const report = buildUnitBalanceReport([snapshot]);

    expect(report.sources).toHaveLength(1);
    expect(report.sources[0]).toMatchObject({
      source: SOURCE,
      chainId: 31337,
      escrow: ESCROW.toLowerCase(),
      blockNumber: "9007199254740993",
      blockHash: snapshot.blockHash,
      finality: "finalized",
    });
  });

  it("accepts frozen inputs and produces the same report without mutating them", () => {
    const snapshots = deepFreeze([source()]);
    const before = structuredClone(snapshots);
    const first = buildUnitBalanceReport(snapshots);

    expect(snapshots).toEqual(before);
    expect(buildUnitBalanceReport(snapshots)).toEqual(first);
    expect(() => JSON.stringify(first)).not.toThrow();
  });

  it("returns an empty report for an empty snapshot list", () => {
    expect(buildUnitBalanceReport([])).toEqual({
      sources: [],
      units: [],
      recipients: [],
      totals: {},
      testOrUnknown: {},
      refused: [],
      duplicatesIgnored: 0,
    });
  });
});
