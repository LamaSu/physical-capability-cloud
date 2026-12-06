import { describe, expect, it } from "vitest";
import {
  ContractFunctionExecutionError, ContractFunctionRevertedError, decodeFunctionData, decodeFunctionResult,
  encodeErrorResult, encodeFunctionResult, keccak256, parseAbi, stringToHex, zeroAddress, zeroHash,
  toFunctionSelector, toEventSelector,
  type Abi, type Address, type Hex, type PublicClient,
} from "viem";
import { compileAcceptedPlan, type CompiledAcceptedPlan } from "@pcc/spec";
import {
  VNextSettlementEscrowABI, VNextSettlementEscrowFactoryABI, VNextOperatorBondVaultABI,
  buildUnitConfig, compileVNextPolicy, preflightVNextFunding, vnextBondId, resolveVNextBondExpectations,
  settlementUnitId, type PolicyAcceptance, type VNextBondCovered, type VNextBondTerms, type CompiledVNextPolicy,
} from "../vnext/index.js";

const addr = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const TOKEN = addr(12), FACTORY = addr(10), IMPLEMENTATION = addr(11);
const PRIMARY = addr(13), ESCALATION = addr(14), RELAYER = addr(15), VAULT = addr(16);
const G = { inputs: { chainId: 31337n, fundingTime: 1_900_000_000n } };
const compiled = compileVNextPolicy({
  chainId: G.inputs.chainId, factory: FACTORY, implementation: IMPLEMENTATION, token: TOKEN,
  payer: addr(1), operator: addr(2), jobIdHash: word(20), termsHash: word(21), policyNonce: 1n,
  acceptedPolicyDigest: word(22), expiry: G.inputs.fundingTime + 1000n, fundingTime: G.inputs.fundingTime,
  units: [0, 1].map((i) => buildUnitConfig({
    milestoneIndex: BigInt(i), stepId: word(i + 30), requiredTier: 0, g: 1_000_000n, feeBps: 0,
    feeRecipient: zeroAddress, reclaimAt: G.inputs.fundingTime + 900_000n + BigInt(i),
    compositionSchemaVersion: 0, compositionRoot: zeroHash, payouts: [{ recipient: addr(2), amount: 1_000_000n }],
  })),
});
const signed: PolicyAcceptance = { expiry: compiled.expiry, payerSignature: "0x", operatorSignature: stringToHex("test acceptance") };
const unitId = compiled.unitIds[1]!;
const coverage = (): VNextBondCovered[] => [{ escrow: addr(40), unitId: word(41) }, { escrow: addr(42), unitId: word(43) }];
function goodBond() {
  return { escrow: compiled.escrow, unitId, depositor: compiled.identity.operator, payer: compiled.identity.payer,
    policyKey: compiled.policyKey, amount: 77n, fundBy: compiled.configs[1]!.reclaimAt, closed: false };
}
type Bond = ReturnType<typeof goodBond>;
const terms = (): VNextBondTerms => ({ vault: VAULT, expected: [{ unitId, amount: 77n, covered: coverage() }] });
const run = (client: PublicClient, bonds?: VNextBondTerms) => preflightVNextFunding(client, {
  compiled, acceptance: signed, sender: compiled.identity.payer, ...(bonds === undefined ? {} : { bonds }),
});
const bondKey = () => vnextBondId(compiled.escrow, unitId, compiled.identity.operator);
const withBond = (over: Partial<Bond>): Partial<Chain> => ({ bonds: { [bondKey()]: { ...goodBond(), ...over } } });
type Chain = {
  operator: Address;
  vaultFactory: Address;
  vaultToken: Address;
  bonds: Record<string, Bond>;
  covered: VNextBondCovered[];
  recorded: boolean[];
  chainId: number;
  implementation: Address;
  predicted: Address;
  code: Hex;
  initialized: boolean;
  sealed: boolean;
  policyNonce: bigint;
  jobPolicyHash: Hex;
  usdc: Address;
  primaryEnabled: boolean;
  escalationEnabled: boolean;
  floor: bigint;
  funded: Address;
  timestamp: bigint;
  balance: bigint;
  allowance: bigint;
  simulateError?: unknown;
  /** The fund() simulation reverts with this escrow error (served to both the viem and the raw eth_call paths). */
  simulateRevert?: string;
  throwOn?: string;
};

/** Every function the stub can answer, for decoding raw eth_call data by selector. */
const STUB_ABI = [
  ...VNextOperatorBondVaultABI,
  ...VNextSettlementEscrowFactoryABI,
  ...VNextSettlementEscrowABI,
  ...parseAbi([
    "function enabled() view returns (bool)",
    "function balanceOf(address account) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
  ]),
] as Abi;

/** The latest block the stub serves when no block is named. */
const HEAD = 5_000n;
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;

type Call = {
  kind: "getBlock" | "readContract" | "getCode" | "simulateContract" | "request";
  params: Record<string, unknown>;
};
type Stub = PublicClient & { calls: Call[] };

/** Knobs for the adversarial cases: what the head block reads as, per-HASH state, and a hook run on each read. */
type Adversary = {
  /** What getBlock() returns for the head: a block number and the hash the node reported at that moment. */
  head?: { number: bigint; hash: Hex };
  /** State served to calls pinned by block HASH (EIP-1898), overriding the by-number state for that hash. */
  byHash?: Record<string, Partial<Chain>>;
  /** Run before answering each contract read (to mutate caller-owned inputs mid-flight). */
  onRead?: (functionName: string) => void;
};

/**
 * `over` applies at every block; `atBlock[n]` overrides it at block n only. Every request is recorded, and every
 * block-scoped request is answered from the state AT the block it names (the head when it names none).
 */
function chain(
  over: Partial<Chain> = {},
  atBlock: Record<string, Partial<Chain>> = {},
  blockReadFails = false,
  adv: Adversary = {},
): Stub {
  const base: Chain = {
    operator: compiled.identity.operator,
    vaultFactory: FACTORY,
    vaultToken: TOKEN,
    bonds: { [vnextBondId(compiled.escrow, unitId, compiled.identity.operator)]: goodBond() },
    covered: coverage(),
    recorded: [true, true],
    chainId: Number(G.inputs.chainId),
    implementation: IMPLEMENTATION,
    predicted: compiled.escrow,
    code: "0x363d3d373d3d3d363d73",
    initialized: true,
    sealed: false,
    policyNonce: compiled.identity.policyNonce,
    jobPolicyHash: zeroHash,
    usdc: TOKEN,
    primaryEnabled: true,
    escalationEnabled: true,
    floor: compiled.identity.policyNonce,
    funded: zeroAddress,
    timestamp: G.inputs.fundingTime,
    balance: compiled.totalGross,
    allowance: compiled.totalGross,
    ...over,
  };
  const at = (n: unknown): Chain => ({ ...base, ...(atBlock[String((n as bigint | undefined) ?? HEAD)] ?? {}) });
  /** State for a call pinned by hash: the per-hash override if any, else the block the hash names in this stub. */
  const atHash = (h: string): Chain => ({ ...at(BigInt(h)), ...(adv.byHash?.[h.toLowerCase()] ?? {}) });
  const revertOf = (st: Chain): unknown =>
    st.simulateRevert
      ? new ContractFunctionExecutionError(
          new ContractFunctionRevertedError({
            abi: VNextSettlementEscrowABI,
            data: encodeErrorResult({ abi: VNextSettlementEscrowABI, errorName: st.simulateRevert as never }),
            functionName: "fund",
          }),
          { abi: VNextSettlementEscrowABI, functionName: "fund", args: [] },
        )
      : st.simulateError;
  const id = compiled.identity;
  const reads: Record<string, (st: Chain, address: Address, args: readonly unknown[]) => unknown> = {
    operator: (st) => st.operator,
    FACTORY: (st) => st.vaultFactory,
    TOKEN: (st) => st.vaultToken,
    bondOf: (st, _, args) => st.bonds[String(args[0])] ?? { ...goodBond(), amount: 0n },
    coveredOf: (st) => st.covered,
    isRecorded: (st, _, args) => st.recorded[Number(args[1])] ?? false,
    implementation: (st) => st.implementation,
    predictEscrow: (st) => st.predicted,
    initialized: (st) => st.initialized,
    configurationSealed: (st) => st.sealed,
    policy: (st) => [id.operator, st.policyNonce, id.prePolicyRoot, st.jobPolicyHash, id.acceptedPolicyDigest],
    payer: () => id.payer,
    jobIdHash: () => id.jobIdHash,
    termsHash: () => id.termsHash,
    USDC: (st) => st.usdc,
    authorizedOracle: () => PRIMARY,
    escalationAttester: () => ESCALATION,
    enabled: (st, a) => (a.toLowerCase() === PRIMARY.toLowerCase() ? st.primaryEnabled : st.escalationEnabled),
    policyNonceFloor: (st) => st.floor,
    fundedEscrowOf: (st) => st.funded,
    balanceOf: (st) => st.balance,
    allowance: (st) => st.allowance,
  };
  const calls: Call[] = [];
  return {
    calls,
    getChainId: async () => base.chainId,
    getBlock: async (params: Record<string, unknown> = {}) => {
      calls.push({ kind: "getBlock", params });
      if (blockReadFails) throw new Error("block unavailable");
      if (adv.head && params.blockNumber === undefined) {
        return { number: adv.head.number, hash: adv.head.hash, timestamp: atHash(adv.head.hash).timestamp };
      }
      const n = (params.blockNumber as bigint | undefined) ?? HEAD;
      return { number: n, hash: hashOf(n), timestamp: at(n).timestamp };
    },
    // Raw JSON-RPC, as an EIP-1898 (block-hash-pinned) caller uses it: eth_call and eth_getCode only.
    request: async (args: { method: string; params: unknown[] }) => {
      calls.push({ kind: "request", params: args as unknown as Record<string, unknown> });
      const block = args.params[args.params.length - 1] as { blockHash?: Hex; requireCanonical?: boolean };
      if (!block?.blockHash) throw new Error(`stub: ${args.method} without a block hash`);
      const st = atHash(block.blockHash);
      if (args.method === "eth_getCode") return st.code;
      if (args.method !== "eth_call") throw new Error(`stub: unsupported ${args.method}`);
      const tx = args.params[0] as { to: Address; data: Hex; from?: Address };
      const { functionName, args: decodedArgs } = decodeFunctionData({ abi: STUB_ABI, data: tx.data });
      if (functionName === "fund") {
        const err = revertOf(st);
        if (err instanceof ContractFunctionExecutionError) {
          const data = (err.cause as ContractFunctionRevertedError).raw;
          throw Object.assign(new Error("execution reverted"), { code: 3, data });
        }
        if (err) throw err;
        return "0x";
      }
      adv.onRead?.(functionName);
      if (st.throwOn === functionName) throw new Error(`execution reverted: ${functionName}`);
      const fn = reads[functionName];
      if (!fn) throw new Error(`unscripted read: ${functionName}`);
      return encodeFunctionResult({ abi: STUB_ABI, functionName, result: fn(st, tx.to, decodedArgs ?? []) as never });
    },
    getCode: async (params: Record<string, unknown>) => {
      calls.push({ kind: "getCode", params });
      return at(params.blockNumber).code;
    },
    readContract: async (params: Record<string, unknown>) => {
      calls.push({ kind: "readContract", params });
      const st = at(params.blockNumber);
      const functionName = params.functionName as string;
      adv.onRead?.(functionName);
      if (st.throwOn === functionName) throw new Error(`execution reverted: ${functionName}`);
      const fn = reads[functionName];
      if (!fn) throw new Error(`unscripted read: ${functionName}`);
      return fn(st, params.address as Address, (params.args as readonly unknown[]) ?? []);
    },
    simulateContract: async (params: Record<string, unknown>) => {
      calls.push({ kind: "simulateContract", params });
      const st = at(params.blockNumber);
      const err = revertOf(st);
      if (err) throw err;
      return { result: undefined };
    },
  } as unknown as Stub;
}


const vaultCalls = (s: Stub) => s.calls.filter((c) => c.kind === "request" &&
  ((c.params.params as unknown[])[0] as { to?: Address })?.to?.toLowerCase() === VAULT.toLowerCase());
async function judged(over: Partial<Chain> = {}, b = terms()) {
  const s = chain(over);
  const r = await run(s, b);
  return { s, r, check: r.checks.find((x) => x.name.startsWith("operator bond"))! };
}
async function refuses(over: Partial<Chain>, reason: string, b = terms()) {
  const { r, check } = await judged(over, b);
  expect(r.ok).toBe(false);
  expect(r.simulation.ok).toBe(true);
  expect(check).toEqual({ name: "operator bond units[1]", ok: false, detail: reason });
  expect(r.checks.filter((x) => !x.ok)).toEqual([check]);
}

async function judgedFirstUnit(fundBy: bigint, policy = compiled) {
  const firstUnitId = policy.unitIds[0]!;
  const b: VNextBondTerms = { vault: VAULT, expected: [{ unitId: firstUnitId, amount: 77n, covered: coverage() }] };
  const s = chain({ predicted: policy.escrow, bonds: {
    [vnextBondId(policy.escrow, firstUnitId, policy.identity.operator)]: {
      ...goodBond(), escrow: policy.escrow, unitId: firstUnitId, policyKey: policy.policyKey, fundBy,
    },
  } });
  const request = s.request;
  s.request = (async (args: { method: string; params?: readonly unknown[] }) => {
    const tx = args.params?.[0] as { data?: Hex } | undefined;
    if (args.method === "eth_call" && tx?.data === toFunctionSelector("policy()")) {
      const id = policy.identity;
      return encodeFunctionResult({ abi: VNextSettlementEscrowABI, functionName: "policy",
        result: [id.operator, id.policyNonce, id.prePolicyRoot, zeroHash, id.acceptedPolicyDigest] });
    }
    return request(args as never);
  }) as PublicClient["request"];
  const r = await preflightVNextFunding(s, {
    compiled: policy, acceptance: { ...signed, expiry: policy.expiry }, sender: policy.identity.payer, bonds: b,
  });
  return { r, check: r.checks.find((x) => x.name === "operator bond units[0]")! };
}

describe("P1 no bond terms preserve the base checks", () => {
  it("P1 absent bonds preserve names and order and never read the vault", async () => {
    const s = chain();
    const r = await run(s);
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual([
      "acceptance expiry matches the compiled policy", "pinned block", "chain id", "implementation", "predicted escrow",
      "escrow created", "escrow initialized, not sealed", "escrow identity", "settlement token", "primary cohort enabled",
      "escalation cohort enabled", "policy nonce not revoked or superseded", "job not already funded", "acceptance not expired",
      "units[0] reclaim window", "units[1] reclaim window", "acceptance shape", "chain id unchanged",
    ]);
    expect(vaultCalls(s)).toEqual([]);
  });
  it("P1 empty expected equals absent terms and never reads a vault", async () => {
    const s = chain();
    const baseline = await run(chain());
    const empty = await run(s, { vault: VAULT, expected: [] });
    expect(empty).toEqual(baseline);
    expect(vaultCalls(s)).toEqual([]);
    expect(await run(chain(), { expected: [] })).toEqual(baseline);
  });
});

describe("P2 missing and closed bonds", () => {
  it("P2 checks every expectation using its funded config index", async () => {
    const b = terms();
    b.expected.push({ unitId: compiled.unitIds[0]!, amount: 77n, covered: coverage() });
    const s = chain({ bonds: {
      [bondKey()]: goodBond(),
      [vnextBondId(compiled.escrow, compiled.unitIds[0]!, compiled.identity.operator)]: { ...goodBond(), unitId: compiled.unitIds[0]! },
    } });
    const r = await run(s, b);
    expect(r.ok).toBe(true);
    expect(r.checks.filter((c) => c.name.startsWith("operator bond")).map((c) => c.name)).toEqual(["operator bond units[1]", "operator bond units[0]"]);
  });
  it("P2 zero amount refuses no bond", async () => { await refuses(withBond({ amount: 0n }), "no bond"); });
  it("P2 closed bond refuses closed", async () => { await refuses(withBond({ closed: true }), "closed"); });
  it("P2 every vault read is pinned by the block hash and precedes simulation", async () => {
    const { s, r, check } = await judged();
    expect(r.ok).toBe(true);
    expect(check).toEqual({ name: "operator bond units[1]", ok: true, detail: "operator bond matches" });
    const reads = vaultCalls(s);
    expect(reads).toHaveLength(6);
    for (const c of reads) expect((c.params.params as unknown[])[1]).toEqual({ blockHash: hashOf(HEAD), requireCanonical: true });
    const fundIndex = s.calls.findIndex((c) => c.kind === "request" && (c.params.params as { data?: Hex }[])[0]?.data?.startsWith(toFunctionSelector("fund((uint256,bytes32,uint8,uint8,uint256,uint256,uint256,uint16,address,uint256,uint16,bytes32,(address,uint256)[])[],(uint256,bytes,bytes))")));
    expect(fundIndex).toBeGreaterThan(s.calls.indexOf(reads.at(-1)!));
  });
  it("P2 caller terms are deeply copied before the first await", async () => {
    const b = terms();
    const s = chain();
    const pending = run(s, b);
    b.vault = zeroAddress;
    b.expected[0]!.unitId = word(999);
    b.expected[0]!.amount = 1n;
    b.expected[0]!.covered[0]!.escrow = zeroAddress;
    b.expected[0]!.covered[1]!.unitId = zeroHash;
    b.expected.push({ unitId: zeroHash, amount: 0n, covered: [] });
    const r = await pending;
    expect(r.ok).toBe(true);
    expect(r.checks.filter((c) => c.name.startsWith("operator bond"))).toHaveLength(1);
    expect(vaultCalls(s)).toHaveLength(6);
  });
  it("P2 foreign unit refuses not in this job", async () => {
    const b = terms(); b.expected[0]!.unitId = word(999);
    const { r, s, check } = await judged({}, b);
    expect(r.ok).toBe(false);
    expect(check).toEqual({ name: "operator bond units[-1]", ok: false, detail: "not in this job" });
    expect(vaultCalls(s)).toHaveLength(2);
  });
  it.each(["FACTORY", "TOKEN", "bondOf", "coveredOf", "isRecorded"])("P2 throwing %s read fails closed", async (throwOn) => {
    const { r, check } = await judged({ throwOn });
    expect(r.ok).toBe(false);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("read failed");
  });
});

describe("P3 exact bond terms", () => {
  it("P3 units[0] fundBy equal to its own reclaimAt passes with a later units[1] deadline", async () => {
    expect(compiled.configs[1]!.reclaimAt).toBeGreaterThan(compiled.configs[0]!.reclaimAt);
    const { r, check } = await judgedFirstUnit(compiled.configs[0]!.reclaimAt);
    expect(check).toEqual({ name: "operator bond units[0]", ok: true, detail: "operator bond matches" });
    expect(r.ok).toBe(true);
  });
  it("P3 units[0] fundBy one second before its own reclaimAt refuses fundBy", async () => {
    expect(compiled.configs[1]!.reclaimAt).toBeGreaterThan(compiled.configs[0]!.reclaimAt);
    const { r, check } = await judgedFirstUnit(compiled.configs[0]!.reclaimAt - 1n);
    expect(r.ok).toBe(false);
    expect(r.simulation.ok).toBe(true);
    expect(check).toEqual({ name: "operator bond units[0]", ok: false, detail: "fundBy" });
    expect(r.checks.filter((x) => !x.ok)).toEqual([check]);
  });
  it("P3 units[0] fundBy one second before its own reclaimAt refuses fundBy despite an earlier units[1] deadline", async () => {
    const policy = compileVNextPolicy({
      ...compiled, ...compiled.identity,
      units: compiled.configs.map((u, i) => ({ ...u, reclaimAt: compiled.configs[1 - i]!.reclaimAt })),
    });
    const fundBy = policy.configs[0]!.reclaimAt - 1n;
    expect(policy.configs[0]!.reclaimAt).toBeGreaterThan(policy.configs[1]!.reclaimAt);
    expect(fundBy).toBeGreaterThanOrEqual(policy.configs[1]!.reclaimAt);
    const { r, check } = await judgedFirstUnit(fundBy, policy);
    expect(r.ok).toBe(false);
    expect(r.simulation.ok).toBe(true);
    expect(check).toEqual({ name: "operator bond units[0]", ok: false, detail: "fundBy" });
    expect(r.checks.filter((x) => !x.ok)).toEqual([check]);
  });
  it("P3 higher amount refuses amount", async () => { await refuses(withBond({ amount: 78n }), "amount"); });
  it("P3 lower amount refuses amount", async () => { await refuses(withBond({ amount: 76n }), "amount"); });
  it("P3 different payer refuses payer", async () => { await refuses(withBond({ payer: addr(99) }), "payer"); });
  it("P3 fundBy one second before reclaimAt refuses fundBy", async () => {
    await refuses(withBond({ fundBy: compiled.configs[1]!.reclaimAt - 1n }), "fundBy");
  });
  it("P3 fundBy equal to reclaimAt passes", async () => { expect((await judged()).r.ok).toBe(true); });
  it("P3 fundBy after reclaimAt passes", async () => {
    expect((await judged(withBond({ fundBy: compiled.configs[1]!.reclaimAt + 1n }))).r.ok).toBe(true);
  });
  it.each([
    ["missing entry", () => coverage().slice(0, 1)],
    ["extra entry", () => [...coverage(), { escrow: addr(44), unitId: word(45) }]],
    ["swapped entries", () => coverage().reverse()],
    ["different escrow", () => [{ ...coverage()[0]!, escrow: addr(99) }, coverage()[1]!]],
    ["different unit", () => [coverage()[0]!, { ...coverage()[1]!, unitId: word(99) }]],
  ] as const)("P3 covered with %s refuses covered", async (_, make) => { await refuses({ covered: make() }, "covered"); });
  it("P3 the first failing bond condition wins", async () => {
    await refuses(withBond({ amount: 0n, closed: true, payer: addr(99), fundBy: 0n }), "no bond");
    await refuses(withBond({ amount: 1n, closed: true, payer: addr(99), fundBy: 0n }), "closed");
    await refuses(withBond({ amount: 1n, payer: addr(99), fundBy: 0n }), "amount");
    await refuses(withBond({ payer: addr(99), fundBy: 0n }), "payer");
    await refuses({ ...withBond({ fundBy: 0n }), covered: [] }, "fundBy");
  });
});

describe("P4 covered recording", () => {
  it("P4 an unrecorded foreign entry refuses unrecorded covered[0]", async () => {
    await refuses({ recorded: [false, true] }, "unrecorded covered[0]");
  });
  it("P4 recorded foreign entries pass", async () => { expect((await judged({ recorded: [true, true] })).r.ok).toBe(true); });
  it("P4 an entry in this escrow passes without a record", async () => {
    const b = terms(); b.expected[0]!.covered[0]!.escrow = compiled.escrow;
    const { r, s } = await judged({ covered: b.expected[0]!.covered, recorded: [false, true] }, b);
    expect(r.ok).toBe(true);
    const indices = vaultCalls(s).map((c) => decodeFunctionData({ abi: VNextOperatorBondVaultABI, data: (c.params.params as { data: Hex }[])[0].data }))
      .filter((c) => c.functionName === "isRecorded").map((c) => c.args?.[1]);
    expect(indices).toEqual([1n]);
  });
  it("P4 two foreign entries require the second record too", async () => {
    await refuses({ recorded: [true, false] }, "unrecorded covered[1]");
  });
});

describe("P5 vault binding", () => {
  it("P5 missing vault refuses without a vault read", async () => {
    const b = terms(); delete b.vault;
    await refuses({}, "vault missing", b);
    expect(vaultCalls((await judged({}, b)).s)).toEqual([]);
  });
  it("P5 zero vault refuses without a vault read", async () => {
    const b = terms(); b.vault = zeroAddress;
    await refuses({}, "vault missing", b);
    const { s } = await judged({}, b);
    expect(vaultCalls(s)).toEqual([]);
    expect(s.calls.filter((c) => c.kind === "request" && ((c.params.params as unknown[])[0] as { to?: Address })?.to === zeroAddress)).toEqual([]);
  });
  it("P5 a different factory refuses vault binding", async () => { await refuses({ vaultFactory: addr(99) }, "vault binding"); });
  it("P5 a different token refuses vault binding", async () => { await refuses({ vaultToken: addr(99) }, "vault binding"); });
});

describe("P6 escrow operator is the depositor", () => {
  it("P6 bond id uses the pinned escrow operator getter", async () => {
    const operator = addr(88);
    const s = chain({ operator, bonds: { [vnextBondId(compiled.escrow, unitId, operator)]: { ...goodBond(), depositor: operator } } });
    const r = await run(s, terms());
    expect(r.ok).toBe(true);
    const rpc = s.calls.filter((c) => c.kind === "request" && c.params.method === "eth_call");
    const op = rpc.find((c) => (c.params.params as { data: Hex }[])[0].data === toFunctionSelector("operator()"))!;
    expect((op.params.params as unknown[])[1]).toEqual({ blockHash: hashOf(HEAD), requireCanonical: true });
    expect((op.params.params as { to: Address }[])[0].to).toBe(compiled.escrow);
    const bond = vaultCalls(s).map((c) => decodeFunctionData({ abi: VNextOperatorBondVaultABI, data: (c.params.params as { data: Hex }[])[0].data })).find((c) => c.functionName === "bondOf")!;
    expect(bond.args).toEqual([vnextBondId(compiled.escrow, unitId, operator)]);
  });
  it("P6 sender deposit does not satisfy the operator bond", async () => {
    await refuses({ bonds: { [vnextBondId(compiled.escrow, unitId, compiled.identity.payer)]: { ...goodBond(), depositor: compiled.identity.payer } } }, "no bond");
  });
  it("P6 stranger deposit does not satisfy the operator bond", async () => {
    await refuses({ bonds: { [vnextBondId(compiled.escrow, unitId, addr(99))]: { ...goodBond(), depositor: addr(99) } } }, "no bond");
  });
  it("P6 unreadable operator refuses operator", async () => { await refuses({ throwOn: "operator" }, "operator"); });
});

function resolverFixture() {
  const r = compileAcceptedPlan({
    planId: "resolver-plan", requestId: "resolver-request", payer: addr(1), currency: "USDC", feeBps: 0,
    feeRecipient: zeroAddress, reclaimAt: G.inputs.fundingTime + 900_000n,
    reservation: { reservationId: "reservation", requestId: "resolver-request", currency: "USDC", maxAmountBaseUnits: 100n },
    nodes: [["a0", 2], ["a1", 2], ["b0", 3], ["b1", 3]].map(([id, op]) => ({
      nodeId: String(id), capabilityId: `cap-${id}`, capabilityType: "document-printing", csd: "document-print-and-mail", tierKey: "tier0",
      operator: addr(Number(op)), payoutAddress: addr(Number(op)), grossBaseUnits: 10n,
      matchedCapabilityDigest: word(1), committedProgramHash: null, evidenceRequirements: [],
    })),
    edges: [{ from: "a0", to: "a1" }, { from: "a1", to: "b0" }, { from: "b0", to: "b1" }],
  });
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error("fixture refused");
  const plan: CompiledAcceptedPlan = r.plan;
  const policies: Record<string, CompiledVNextPolicy> = {};
  for (const j of plan.jobs) policies[j.jobId] = compileVNextPolicy({
    chainId: G.inputs.chainId, factory: FACTORY, implementation: IMPLEMENTATION, token: TOKEN,
    payer: j.payer as Address, operator: j.operator as Address, jobIdHash: keccak256(stringToHex(j.jobId)),
    termsHash: word(21), policyNonce: 1n, acceptedPolicyDigest: plan.acceptedDealDigest,
    expiry: compiled.expiry, fundingTime: G.inputs.fundingTime,
    units: j.units.map((u) => ({ ...u, feeRecipient: u.feeRecipient as Address,
      payouts: u.payouts.map((p) => ({ ...p, recipient: p.recipient as Address })) })),
  });
  const jobId = plan.jobs[1]!.jobId;
  plan.bonds = { fundingOrder: plan.jobs.map((j) => j.jobId), entries: [
    { nodeId: "a0", jobId: plan.jobs[0]!.jobId, operator: addr(2), kind: "unit", amountBaseUnits: 9n, covered: [] },
    { nodeId: "b0", jobId, operator: addr(3), kind: "unit", amountBaseUnits: 11n, covered: [] },
    { nodeId: "b1", jobId, operator: addr(3), kind: "lead", amountBaseUnits: 77n, covered: ["a0", "a1", "b0"] },
  ] };
  return { plan, policies, jobId };
}

describe("P7 resolver", () => {
  it("P7 maps every main and covered node through its job policy and exact unit identity in entry order", () => {
    const p = resolverFixture();
    const pair = (id: string) => {
      const b = p.plan.nodeToUnit.find((b) => b.nodeId === id)!;
      const policy = p.policies[b.jobId]!;
      return { escrow: policy.escrow, unitId: settlementUnitId({ chainId: policy.chainId, escrow: policy.escrow,
        jobIdHash: policy.identity.jobIdHash, milestoneIndex: BigInt(b.milestoneIndex), stepId: b.stepIdBytes32 }) };
    };
    expect(pair("a1").unitId).not.toBe(p.policies[p.plan.jobs[0]!.jobId]!.perUnit[0]!.unitId);
    for (const c of Object.values(p.policies)) c.perUnit = [...c.perUnit].reverse();
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: true, expected: [
      { unitId: pair("b0").unitId, amount: 11n, covered: [] },
      { unitId: pair("b1").unitId, amount: 77n, covered: [pair("a0"), pair("a1"), pair("b0")] },
    ] });
  });
  it("P7 refuses a missing main policy", () => {
    const p = resolverFixture(); delete p.policies[p.jobId];
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: `missing policy: ${p.jobId}` });
  });
  it("P7 refuses a missing covered policy", () => {
    const p = resolverFixture(); const jobId = p.plan.jobs[0]!.jobId; delete p.policies[jobId];
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: `missing policy: ${jobId}` });
  });
  it("P7 refuses a missing node binding", () => {
    const p = resolverFixture(); p.plan.nodeToUnit = p.plan.nodeToUnit.filter((b) => b.nodeId !== "a1");
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: "node outside policy units: a1" });
  });
  it("P7 refuses a node outside its policy by milestone index", () => {
    const p = resolverFixture(); p.plan.nodeToUnit.find((b) => b.nodeId === "a1")!.milestoneIndex = 99;
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: "node outside policy units: a1" });
  });
  it("P7 refuses a node outside its policy by step id", () => {
    const p = resolverFixture(); p.plan.nodeToUnit.find((b) => b.nodeId === "a1")!.stepIdBytes32 = word(99);
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: "node outside policy units: a1" });
  });
  it.each(["main", "covered"] as const)("P7 refuses a different %s policy operator", (which) => {
    const p = resolverFixture(); const jobId = which === "main" ? p.jobId : p.plan.jobs[0]!.jobId;
    p.policies[jobId]!.identity.operator = addr(99);
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: `operator differs: ${jobId}` });
  });
  it.each(["main", "covered"] as const)("P7 refuses a different %s policy payer", (which) => {
    const p = resolverFixture(); const jobId = which === "main" ? p.jobId : p.plan.jobs[0]!.jobId;
    p.policies[jobId]!.identity.payer = addr(99);
    expect(resolveVNextBondExpectations(p)).toEqual({ ok: false, reason: `payer differs: ${jobId}` });
  });
  it("P7 a plan without bonds resolves to an empty list", () => {
    const p = resolverFixture(); delete p.plan.bonds;
    expect(resolveVNextBondExpectations({ ...p, policies: {} })).toEqual({ ok: true, expected: [] });
  });
});

// Literal vectors computed from the vault signatures and fixed wire words.
const FUNCTION_PINS = {
  "post": "0xa12e2f13",
  "recordCovered": "0xce119d4f",
  "withdrawUnfunded": "0xaa42afa6",
  "settle": "0x987757dd",
  "discharge": "0x0231853a",
  "bondIdOf": "0x17b277e1",
  "bondOf": "0x0fb585ba",
  "coveredOf": "0xfc72d5a9",
  "isRecorded": "0x478910de",
  "paidOf": "0xd094e7cf",
  "owedOf": "0x228db984",
  "FACTORY": "0x2dd31000",
  "TOKEN": "0x82bfefc8",
  "MAX_COVERED": "0x2afe0422"
} as const;
const EVENT_PINS = {
  "Posted": "0x37e0413dc249d6d834859634556ec8031b49ae4b230403fed158970df75819c1",
  "Recorded": "0xba2925d31b8b65e1ec395650a2df2746e4527adf5656846d90e42919973d9ef6",
  "Withdrawn": "0x44654674e66e9e53d34afdf3e9513fb94b4c8b946e980d6958ef4e6a37a153e3",
  "Settled": "0xc8711ed99902f356a6835a99e3aa12011c125fecbfaeeb7098f7991d62125464",
  "Owed": "0x7393c924ac30f9256e6cebcfb78841b1e7ef11bf8b09d87c2257b32b8063c979",
  "Discharged": "0xebc9dd9ee20ae85c918950db4be92a331cbce62314901e1b7da4ad4f9d97f06a"
} as const;
const ERROR_PINS = {
  "ZeroFactory": "0x00821e6f",
  "ZeroToken": "0xad1991f5",
  "TokenMismatch": "0x936bb5ad",
  "ReentrantCall": "0x37ed32e8",
  "ZeroAmount": "0x1f2a2005",
  "TooManyCovered": "0x06dd1f34",
  "BondAlreadyExists": "0xf948ba90",
  "BondNotFound": "0x6626fb63",
  "BondClosed": "0xaa505e6a",
  "IndexOutOfBounds": "0x4e23d035",
  "AlreadyRecorded": "0x103b4afe",
  "MainAlreadyFunded": "0xff4ac519",
  "CoveredNotFactoryFunded": "0xf1f749ad",
  "CoveredPayerMismatch": "0xf3dfc00b",
  "CoveredUnitMissing": "0x4d02d3e5",
  "FundingWindowOpen": "0x88a5e813",
  "BackedUnitFunded": "0x6e2b3d48",
  "MainNotFunded": "0x564439ec",
  "BackedUnitMissing": "0xd8ffe554",
  "MainStillLive": "0x7506afd2",
  "CoveredStillLive": "0x0e10aed2",
  "WrongPullDelta": "0xb7852e39",
  "BalanceReadFailed": "0x90156b69",
  "InsufficientLocalBalance": "0xf1e41f49",
  "ContradictoryTokenState": "0x04d08819",
  "NonCanonicalTransferReturn": "0xc6321e94",
  "WrongTransferDelta": "0xbc41bb0a",
  "InvalidRecipient": "0x9c8d2cd2",
  "NothingOwed": "0x797dba54",
  "ClaimStillUnpayable": "0x37782a2e"
} as const;
const BOND_ANSWER: Hex = "0x00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000005000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000070000000000000000000000000000000000000000000000000000000000000001";
const COVERED_ANSWER: Hex = "0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000009000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000b000000000000000000000000000000000000000000000000000000000000000c";

describe("The ABI", () => {
  it("The ABI freezes every function, event and error selector in both directions", () => {
    const functions = VNextOperatorBondVaultABI.filter((x) => x.type === "function");
    const events = VNextOperatorBondVaultABI.filter((x) => x.type === "event");
    const errors = VNextOperatorBondVaultABI.filter((x) => x.type === "error");
    expect(functions).toHaveLength(14);
    expect(events).toHaveLength(6);
    expect(errors).toHaveLength(30);
    expect(VNextOperatorBondVaultABI).toHaveLength(50);
    expect(Object.fromEntries(functions.map((x) => [x.name, toFunctionSelector(x)]))).toEqual(FUNCTION_PINS);
    expect(Object.fromEntries(events.map((x) => [x.name, toEventSelector(x)]))).toEqual(EVENT_PINS);
    expect(Object.fromEntries(errors.map((x) => [x.name, toFunctionSelector({ ...x, type: "function", outputs: [], stateMutability: "pure" })]))).toEqual(ERROR_PINS);
    expect(Object.fromEntries(events.map((x) => [x.name, x.inputs.filter((p) => "indexed" in p && p.indexed).map((p) => p.name)]))).toEqual({
      Posted: ["bondId", "depositor", "escrow"], Recorded: ["bondId"], Withdrawn: ["bondId"], Settled: ["bondId"],
      Owed: ["recipient"], Discharged: ["recipient"],
    });
  });
  it("The ABI freezes all function output types including getters", () => {
    const shape = (p: { type: string; components?: readonly { type: string }[] }): unknown =>
      p.components ? { type: p.type, components: p.components.map(shape) } : p.type;
    expect(Object.fromEntries(VNextOperatorBondVaultABI.filter((x) => x.type === "function").map((x) => [x.name, x.outputs.map(shape)]))).toEqual({
      post: ["bytes32"], recordCovered: [], withdrawUnfunded: [], settle: [], discharge: [], bondIdOf: ["bytes32"],
      bondOf: [{ type: "tuple", components: ["address", "bytes32", "address", "address", "bytes32", "uint256", "uint64", "bool"] }],
      coveredOf: [{ type: "tuple[]", components: ["address", "bytes32"] }], isRecorded: ["bool"],
      paidOf: ["uint256"], owedOf: ["uint256"], FACTORY: ["address"], TOKEN: ["address"], MAX_COVERED: ["uint256"],
    });
  });
  it("The ABI freezes the bond id for a fixed triple", () => {
    expect(vnextBondId(addr(1), word(2), addr(3))).toBe("0x6e0c627900b24bd432fe7b1f713f1b0744091a646a9fe4a65a18dfed21f2949c");
  });
});

describe("The answers' layouts", () => {
  it("The answers' layouts decode every Bond field by name from fixed wire bytes", () => {
    expect(decodeFunctionResult({ abi: VNextOperatorBondVaultABI, functionName: "bondOf", data: BOND_ANSWER })).toEqual({
      escrow: addr(1), unitId: word(2), depositor: addr(3), payer: addr(4), policyKey: word(5), amount: 6n, fundBy: 7n, closed: true,
    });
  });
  it("The answers' layouts decode both Covered entries by name from fixed wire bytes", () => {
    expect(decodeFunctionResult({ abi: VNextOperatorBondVaultABI, functionName: "coveredOf", data: COVERED_ANSWER })).toEqual([
      { escrow: addr(9), unitId: word(10) }, { escrow: addr(11), unitId: word(12) },
    ]);
  });
});
