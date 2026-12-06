/**
 * N503 P3: the buyer-funding SDK reads each optional option only as an own property, as
 * `Object.hasOwn(o, "k") ? o.k : undefined`, and an option read more than once is read once, into a local.
 * Per option: (i) an inherited value is ignored; (ii) an own undefined is absent; (iii) an own value is used; (iv) so is
 * one on a frozen object with no prototype; (v) a chain with no pin, or a null one; (vi) an own getter is read once;
 * (vii) a non-enumerable own value is used too, at one option in each group.
 * prepareFunding takes only a plain expect, so its (i) cells set the key on Object.prototype just around the call.
 */
import { describe, expect, it } from "vitest";
import { keccak256, stringToHex, zeroHash, type Hex } from "viem";
import {
  CIRCLE_USDC,
  FundingRefusal,
  VNEXT_FACTORY,
  approveAndFund,
  ensureEscrow,
  prepareFunding,
  readFundedState,
  readUnitStates,
  reclaimUnits,
  type ApproveAndFundArgs,
  type FundingExpectations,
  type FundingPins,
} from "../../funding/index.js";
import { resolvePins } from "../../funding/pins.js";
import { validateUnitsTarget } from "../../funding/units.js";
import { ESCROW_ABI } from "../../funding/vnext.js";
import { DAY, NOW, OTHER, TOKEN, buildFixture, makeChain, testExpect, testPins, type Fixture } from "./fixture.js";

type Chain = ReturnType<typeof makeChain>;
type Variant = "i" | "ii" | "iii" | "iv" | "vii";
const VARIANTS: readonly Variant[] = ["i", "ii", "iii", "iv"];
/** One option in each group also gets (vii). */
const WITH_VII: readonly Variant[] = [...VARIANTS, "vii"];
const SAYS: Record<Variant | "vi", string> = {
  i: "ignores an inherited",
  ii: "takes as absent an own undefined",
  iii: "uses an own",
  iv: "uses, on a frozen object with no prototype, an own",
  vi: "reads once an own",
  vii: "uses a non-enumerable own",
};
const title = (id: string, fn: string, key: string, cell: Variant | "vi") => `${id}.${key}.${cell}: ${fn} ${SAYS[cell]} ${key}`;
/** (i) and (ii) answer as with no option at all. */
const absent = (v: Variant) => v === "i" || v === "ii";

function inherit<T extends object>(inherited: object, own: T): T {
  return Object.assign(Object.create(inherited) as T, own);
}
function bare<T extends object>(own: T): T {
  return Object.freeze(Object.assign(Object.create(null) as T, own));
}
/** `own` with `key` set as variant `v` says. */
function shaped<T extends object>(v: Variant, own: T, key: string, value: unknown): T {
  if (v === "i") return inherit({ [key]: value }, own);
  if (v === "ii") return { ...own, [key]: undefined };
  if (v === "iii") return { ...own, [key]: value };
  if (v === "vii") return Object.defineProperty({ ...own }, key, { value });
  return bare({ ...own, [key]: value });
}
/** `own` plus an own enumerable getter for each key of `values`, each counting its reads. */
function counted<T extends object>(own: T, values: Record<string, unknown>): { args: T; reads: Record<string, number> } {
  const reads: Record<string, number> = {};
  const args = { ...own };
  for (const [key, value] of Object.entries(values)) {
    reads[key] = 0;
    Object.defineProperty(args, key, { enumerable: true, configurable: true, get: () => { reads[key] = (reads[key] ?? 0) + 1; return value; } });
  }
  return { args, reads };
}
type Settled = { value: unknown } | { refusal: string; detail: string } | { typeError: string };
async function settle(run: () => unknown): Promise<Settled> {
  try {
    return { value: await run() };
  } catch (e) {
    if (e instanceof FundingRefusal) return { refusal: e.code, detail: e.detail };
    if (e instanceof TypeError) return { typeError: e.message };
    throw e;
  }
}
/** Only for expect, which no caller can give any prototype but Object.prototype or null. */
async function onPrototype<T>(key: string, value: unknown, run: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  proto[key] = value;
  try {
    return await run();
  } finally {
    delete proto[key];
    expect(Object.hasOwn(Object.prototype, key)).toBe(false);
  }
}
/** Records each receipt wait's confirmations and timeout. The wait itself takes one confirmation: the fake mines no later block. */
function receiptWaits(chain: Chain): Array<{ confirmations: unknown; timeout: unknown }> {
  const seen: Array<{ confirmations: unknown; timeout: unknown }> = [];
  const client = chain.publicClient as unknown as { waitForTransactionReceipt(a: { confirmations?: number; timeout?: number }): Promise<unknown> };
  const wait = client.waitForTransactionReceipt.bind(client);
  client.waitForTransactionReceipt = (a) => {
    seen.push({ confirmations: a.confirmations, timeout: a.timeout });
    return wait({ ...a, confirmations: 1 });
  };
  return seen;
}
/** The escrow funded under the fixture's policy, as fund.test.ts's fundedAs leaves it. */
function fundedAs(fx: Fixture, chain: Chain): void {
  chain.on(fx.escrow, ESCROW_ABI, "policy", () => [fx.operator.address, 1n, fx.message.prePolicyRoot, fx.jobPolicyHash, fx.message.acceptedPolicyDigest]);
  chain.state.fundedEscrow = fx.escrow;
}
async function fundSetup(escrowCode: boolean) {
  const fx = await buildFixture();
  const chain = makeChain(fx, { escrowCode });
  const prepared = await prepareFunding({ payload: fx.wire(), expect: testExpect(fx), wallet: chain.wallet(),
    publicClient: chain.publicClient, quote: { maxTotalGross: fx.totalGross }, pins: testPins(fx) });
  return { fx, chain, prepared };
}
/** One unit, and a wallet on chain 1: prepareFunding refuses at its first RPC, after every local check. */
async function intentSetup() {
  const fx = await buildFixture({ reclaimAt: [NOW + 30n * DAY] });
  const chain = makeChain(fx);
  chain.state.walletChainId = 1;
  return { fx, own: { payload: fx.wire(), wallet: chain.wallet(), publicClient: chain.publicClient, quote: { maxTotalGross: fx.totalGross } } };
}
async function reclaimSetup(o: { chainId?: number } = {}) {
  const fx = await buildFixture(o);
  const chain = makeChain(fx, { escrowCode: true });
  return { chain, own: { wallet: chain.wallet(), publicClient: chain.publicClient, chainId: fx.chainId, escrow: fx.escrow, unitIds: fx.unitIds } };
}
const STOPPED = { refusal: "CHAIN_MISMATCH", detail: "the wallet is on chain 1; the policy is for chain 31337" };
const NO_ACCOUNT = { refusal: "PAYER_NOT_SIGNER", detail: "the wallet has no account to send with" };
const NEGATIVE_MARGIN = { typeError: "marginSeconds must be a non-negative bigint" };
const UNPINNED = { refusal: "FACTORY_NOT_PINNED", detail: "no factory is pinned for chain 31337" };
const BUILTIN = { usdc: CIRCLE_USDC["84532"], factory: VNEXT_FACTORY["84532"] };

describe("N503 P3: funding options are read only as own properties", () => {
  describe("F1: readFundedState's blockHash", () => {
    for (const v of WITH_VII) it(title("F1", "readFundedState", "blockHash", v), async () => {
      const { chain, prepared } = await fundSetup(true);
      const old = chain.state.block.hash;
      chain.advanceBlock();
      const s = await readFundedState(shaped(v, { publicClient: chain.publicClient, prepared }, "blockHash", old));
      expect(s.blockHash).toBe(absent(v) ? chain.state.block.hash : old);
    });
  });

  type Send = (args: ApproveAndFundArgs) => Promise<{ outcome: string }>;
  const SENDS: Array<[id: string, fn: string, escrowCode: boolean, outcome: string, waits: number, send: Send]> = [
    ["F2", "approveAndFund", true, "committed", 2, approveAndFund],
    ["F3", "ensureEscrow", false, "ready", 1, ensureEscrow],
  ];
  for (const [id, fn, escrowCode, outcome, waits, send] of SENDS) {
    describe(`${id}: ${fn}'s marginSeconds, confirmations and receiptTimeoutMs`, () => {
      for (const v of WITH_VII) it(title(id, fn, "marginSeconds", v), async () => {
        const { chain, prepared } = await fundSetup(escrowCode);
        const got = await settle(() => send(shaped(v, { prepared, wallet: chain.accountless(), publicClient: chain.publicClient }, "marginSeconds", -1n)));
        expect(got).toEqual(absent(v) ? NO_ACCOUNT : NEGATIVE_MARGIN);
        expect(chain.sends()).toEqual([]);
      });
      for (const [key, value, fallback] of [["confirmations", 3, 1], ["receiptTimeoutMs", 7_000, 120_000]] as const) {
        for (const v of VARIANTS) it(title(id, fn, key, v), async () => {
          const { fx, chain, prepared } = await fundSetup(escrowCode);
          if (escrowCode) chain.state.afterSend = (i) => { if (i === 1) fundedAs(fx, chain); };
          const seen = receiptWaits(chain);
          const result = await send(shaped(v, { prepared, wallet: chain.wallet(), publicClient: chain.publicClient }, key, value));
          expect(result.outcome).toBe(outcome);
          expect(seen.map((w) => (key === "confirmations" ? w.confirmations : w.timeout))).toEqual(Array(waits).fill(absent(v) ? fallback : value));
        });
      }
    });
  }

  describe("P: resolvePins' usdc and factory", () => {
    const CASES = [
      { key: "usdc", chainId: 31337n, value: TOKEN, none: { usdc: undefined, factory: undefined }, used: { value: { usdc: TOKEN, factory: undefined } } },
      { key: "factory", chainId: 84532n, value: OTHER, none: BUILTIN,
        used: { refusal: "PIN_INVALID", detail: `pins[84532].factory ${OTHER} contradicts the built-in V-next factory pin ${BUILTIN.factory}` } },
    ] as const;
    for (const { key, chainId, value, none, used } of CASES) {
      for (const v of key === "usdc" ? WITH_VII : VARIANTS) it(title("P", "resolvePins", key, v), async () => {
        const got = await settle(() => resolvePins(chainId, { [chainId.toString()]: shaped(v, {}, key, value) }));
        expect(got).toEqual(absent(v) ? { value: none } : used);
      });
      it(`P.${key}.v: resolvePins reads no ${key} with no pin, or a null one, for the chain`, async () => {
        for (const extra of [undefined, {}, { [chainId.toString()]: null } as unknown as FundingPins]) {
          expect(await settle(() => resolvePins(chainId, extra))).toEqual({ value: none });
        }
      });
    }
    const ONCE: Array<[name: string, chainId: bigint, values: Record<string, unknown>, want: Settled]> = [
      ["31337", 31337n, { usdc: TOKEN, factory: OTHER }, { value: { usdc: TOKEN, factory: OTHER } }],
      ["84532", 84532n, BUILTIN, { value: BUILTIN }],
      ["84532-usdc", 84532n, { usdc: OTHER },
        { refusal: "PIN_INVALID", detail: `pins[84532].usdc ${OTHER} contradicts the built-in Circle USDC pin ${BUILTIN.usdc}` }],
      ["84532-factory", 84532n, { factory: OTHER },
        { refusal: "PIN_INVALID", detail: `pins[84532].factory ${OTHER} contradicts the built-in V-next factory pin ${BUILTIN.factory}` }],
    ];
    for (const [name, chainId, values, want] of ONCE) it(`P.vi.${name}: resolvePins reads each own pin field once`, async () => {
      const c = counted({}, values);
      expect(await settle(() => resolvePins(chainId, { [chainId.toString()]: c.args }))).toEqual(want);
      expect(c.reads).toEqual(Object.fromEntries(Object.keys(values).map((k) => [k, 1])));
    });
  });

  describe("E: prepareFunding's optional expect keys (an inherited one is set on Object.prototype, around the call)", () => {
    type Config = Fixture["configs"][number];
    const KEYS: Array<[key: string, bad: (fx: Fixture, c: Config) => unknown, good: (fx: Fixture, c: Config) => unknown, refused: string, once: boolean]> = [
      ["chainId", () => 1n, (fx) => fx.chainId, "INTENT_MISMATCH", true],
      ["payer", () => OTHER, (fx) => fx.payer.address, "INTENT_MISMATCH", true],
      ["unitCount", () => 7, () => 1, "INTENT_MISMATCH", false],
      ["unitGross", (_fx, c) => c.g + 1n, (_fx, c) => c.g, "INTENT_MISMATCH", true],
      ["unitPayouts", () => [{ recipient: OTHER, amount: 1n }], (_fx, c) => c.payouts, "INTENT_MISMATCH", true],
      ["earliestReclaimAt", (_fx, c) => c.reclaimAt + 1n, (_fx, c) => c.reclaimAt, "BAD_EXPECTATION", true],
      ["compositionSchemaVersion", (_fx, c) => c.compositionSchemaVersion + 1, (_fx, c) => c.compositionSchemaVersion, "INTENT_MISMATCH", false],
      ["jobPolicyHash", () => keccak256(stringToHex("n503-other-policy")), (fx) => fx.jobPolicyHash, "INTENT_MISMATCH", true],
    ];
    for (const [key, bad, good, refused, once] of KEYS) {
      for (const v of key === "chainId" ? WITH_VII : VARIANTS) it(title("E", "prepareFunding", key, v), async () => {
        const { fx, own } = await intentSetup();
        const c = fx.configs[0]!;
        const call = (e: object) => settle(() => prepareFunding({ ...own, expect: e as FundingExpectations, pins: testPins(fx) }));
        const want = testExpect(fx);
        const got = v === "i" ? await onPrototype(key, bad(fx, c), () => call(want))
          : v === "ii" ? await call({ ...want, [key]: undefined })
          : await call(shaped(v, want, key, bad(fx, c)));
        if (absent(v)) expect(got).toEqual(STOPPED);
        else expect(got).toMatchObject({ refusal: refused });
      });
      if (once) it(title("E", "prepareFunding", key, "vi"), async () => {
        const { fx, own } = await intentSetup();
        const c = counted(testExpect(fx), { [key]: good(fx, fx.configs[0]!) });
        expect(await settle(() => prepareFunding({ ...own, expect: c.args, pins: testPins(fx) }))).toEqual(STOPPED);
        expect(c.reads).toEqual({ [key]: 1 });
      });
    }
  });

  describe("G: prepareFunding's marginSeconds and pins", () => {
    for (const v of WITH_VII) it(title("G", "prepareFunding", "marginSeconds", v), async () => {
      const { fx, own } = await intentSetup();
      const got = await settle(() => prepareFunding(shaped(v, { ...own, expect: testExpect(fx), pins: testPins(fx) }, "marginSeconds", -1n)));
      expect(got).toEqual(absent(v) ? STOPPED : NEGATIVE_MARGIN);
    });
    for (const v of VARIANTS) it(title("G", "prepareFunding", "pins", v), async () => {
      const { fx, own } = await intentSetup();
      const got = await settle(() => prepareFunding(shaped(v, { ...own, expect: testExpect(fx) }, "pins", testPins(fx))));
      expect(got).toEqual(absent(v) ? { refusal: "TOKEN_NOT_PINNED", detail: "chain 31337 has no USDC pin" } : STOPPED);
    });
  });

  describe("R: reclaimUnits' pins, confirmations and receiptTimeoutMs", () => {
    for (const v of VARIANTS) it(title("R", "reclaimUnits", "pins", v), async () => {
      const { chain, own } = await reclaimSetup({ chainId: 84532 });
      const got = await settle(() => reclaimUnits(shaped(v, own, "pins", { "84532": { factory: OTHER } })));
      expect(got).toMatchObject({ refusal: absent(v) ? "LIVE_CHECK_FAILED" : "PIN_INVALID" });
      expect(chain.sends()).toEqual([]);
    });
    for (const [key, valid] of [["confirmations", 1], ["receiptTimeoutMs", 5_000]] as const) {
      for (const v of key === "confirmations" ? WITH_VII : VARIANTS) it(title("R", "reclaimUnits", key, v), async () => {
        const { own } = await reclaimSetup();
        const got = await settle(() => reclaimUnits(shaped(v, own, key, 0)));
        expect(got).toEqual(absent(v) ? UNPINNED : { refusal: "BAD_EXPECTATION", detail: `${key} must be a positive integer` });
      });
      it(title("R", "reclaimUnits", key, "vi"), async () => {
        const { own } = await reclaimSetup();
        const c = counted(own, { [key]: valid });
        expect(await settle(() => reclaimUnits(c.args))).toEqual(UNPINNED);
        expect(c.reads).toEqual({ [key]: 1 });
      });
    }
  });

  describe("V: validateUnitsTarget's blockHash and pins", () => {
    for (const v of WITH_VII) it(title("V", "validateUnitsTarget", "blockHash", v), async () => {
      const fx = await buildFixture();
      const got = await settle(() => validateUnitsTarget(shaped(v, { chainId: fx.chainId, escrow: fx.escrow, pins: testPins(fx) }, "blockHash", "nope")));
      expect(got).toEqual(absent(v) ? { value: fx.factory } : { refusal: "BAD_EXPECTATION", detail: "blockHash must be a 32-byte hex string" });
    });
    it(title("V", "validateUnitsTarget", "blockHash", "vi"), async () => {
      const fx = await buildFixture();
      const c = counted({ chainId: fx.chainId, escrow: fx.escrow, pins: testPins(fx) }, { blockHash: zeroHash });
      expect(await settle(() => validateUnitsTarget(c.args))).toEqual({ value: fx.factory });
      expect(c.reads).toEqual({ blockHash: 1 });
    });
    for (const v of VARIANTS) it(title("V", "validateUnitsTarget", "pins", v), async () => {
      const fx = await buildFixture();
      const got = await settle(() => validateUnitsTarget(shaped(v, { chainId: fx.chainId, escrow: fx.escrow }, "pins", testPins(fx))));
      expect(got).toEqual(absent(v) ? UNPINNED : { value: fx.factory });
    });
  });

  describe("U: readUnitStates' blockHash", () => {
    for (const v of WITH_VII) it(title("U", "readUnitStates", "blockHash", v), async () => {
      const fx = await buildFixture();
      const chain = makeChain(fx, { escrowCode: true });
      const old: Hex = chain.state.block.hash;
      chain.advanceBlock();
      const read = await readUnitStates(shaped(v, { publicClient: chain.publicClient, chainId: fx.chainId, escrow: fx.escrow, pins: testPins(fx) }, "blockHash", old));
      expect(read.blockHash).toBe(absent(v) ? chain.state.block.hash : old);
    });
  });
});
