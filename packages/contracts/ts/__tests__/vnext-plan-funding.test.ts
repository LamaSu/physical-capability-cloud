import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, getAddress, keccak256, parseAbi, stringToHex, zeroAddress, zeroHash,
  type Abi, type Address, type Hex, type PublicClient } from "viem";
import { compileAcceptedPlan, type CompiledAcceptedPlan } from "@pcc/spec";
import { VNextSettlementEscrowABI, VNextSettlementEscrowFactoryABI, VNextOperatorBondVaultABI,
  compileVNextPolicy, vnextBondId, resolveVNextBondExpectations, preflightVNextPlanJobFunding,
  type PolicyAcceptance, type CompiledVNextPolicy, type VNextBondExpectation, type VNextPlanJobFundingInput,
} from "../vnext/index.js";
import { preflightVNextFunding } from "../vnext/preflight.js";

vi.mock("../vnext/preflight.js", async (original) => {
  const actual = await original<typeof import("../vnext/preflight.js")>();
  return { ...actual, preflightVNextFunding: vi.fn(actual.preflightVNextFunding) };
});
beforeEach(() => { vi.mocked(preflightVNextFunding).mockClear(); });

const addr = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const TOKEN = addr(12), FACTORY = addr(10), IMPLEMENTATION = addr(11);
const PRIMARY = addr(13), ESCALATION = addr(14), VAULT = addr(16);
const NOW = 1_900_000_000n;

function resolverFixture(chainId = 31337n, planId = "resolver-plan", parties = { payer: addr(1), operator: addr(3) }) {
  const r = compileAcceptedPlan({
    planId, requestId: "resolver-request", payer: parties.payer, currency: "USDC", feeBps: 0,
    feeRecipient: zeroAddress, reclaimAt: NOW + 900_000n,
    reservation: { reservationId: "reservation", requestId: "resolver-request", currency: "USDC", maxAmountBaseUnits: 100n },
    nodes: [["a0", 2], ["a1", 2], ["b0", 3], ["b1", 3]].map(([id, op]) => ({
      nodeId: String(id), capabilityId: `cap-${id}`, capabilityType: "document-printing", csd: "document-print-and-mail", tierKey: "tier0",
      operator: Number(op) === 3 ? parties.operator : addr(Number(op)),
      payoutAddress: Number(op) === 3 ? parties.operator : addr(Number(op)), grossBaseUnits: 10n,
      matchedCapabilityDigest: word(1), committedProgramHash: null, evidenceRequirements: [],
    })),
    edges: [{ from: "a0", to: "a1" }, { from: "a1", to: "b0" }, { from: "b0", to: "b1" }],
  });
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error("fixture refused");
  const plan: CompiledAcceptedPlan = r.plan;
  const policies: Record<string, CompiledVNextPolicy> = {};
  for (const j of plan.jobs) policies[j.jobId] = compileVNextPolicy({
    chainId, factory: FACTORY, implementation: IMPLEMENTATION, token: TOKEN,
    payer: j.payer as Address, operator: j.operator as Address, jobIdHash: keccak256(stringToHex(j.jobId)),
    termsHash: word(21), policyNonce: 1n, acceptedPolicyDigest: plan.acceptedDealDigest,
    expiry: NOW + 1000n, fundingTime: NOW,
    units: j.units.map((u) => ({ ...u, feeRecipient: u.feeRecipient as Address,
      payouts: u.payouts.map((p) => ({ ...p, recipient: p.recipient as Address })) })),
  });
  const jobId = plan.jobs[1]!.jobId;
  plan.bonds = { fundingOrder: plan.jobs.map((j) => j.jobId), entries: [
    { nodeId: "a0", jobId: plan.jobs[0]!.jobId, operator: addr(2), kind: "unit", amountBaseUnits: 9n, covered: [] },
    { nodeId: "b0", jobId, operator: parties.operator, kind: "unit", amountBaseUnits: 11n, covered: [] },
    { nodeId: "b1", jobId, operator: parties.operator, kind: "lead", amountBaseUnits: 77n, covered: ["a0", "a1", "b0"] },
  ] };
  const compiled = policies[jobId]!;
  const acceptance: PolicyAcceptance = {
    expiry: compiled.expiry, payerSignature: "0x", operatorSignature: stringToHex("test acceptance"),
  };
  return { plan, policies, jobId, acceptance, sender: compiled.identity.payer };
}

const STUB_ABI = [
  ...VNextOperatorBondVaultABI, ...VNextSettlementEscrowFactoryABI, ...VNextSettlementEscrowABI,
  ...parseAbi(["function enabled() view returns (bool)", "function balanceOf(address account) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)"]),
] as Abi;
type Call = { kind: string; address?: Address; functionName?: string; params?: unknown };
type Stub = PublicClient & { calls: Call[] };

// The same hash-pinned raw eth_call stub as the bond preflight cells, parameterized by this job.
function chain(compiled: CompiledVNextPolicy, expected: VNextBondExpectation[] = [], posted = true, simulationFails = false): Stub {
  const calls: Call[] = [];
  const id = compiled.identity;
  const bonds = Object.fromEntries(expected.map((e) => [vnextBondId(compiled.escrow, e.unitId, id.operator), {
    escrow: compiled.escrow, unitId: e.unitId, depositor: id.operator, payer: id.payer, policyKey: compiled.policyKey,
    amount: posted ? e.amount : 0n, fundBy: compiled.configs.find((_, i) => compiled.unitIds[i] === e.unitId)!.reclaimAt, closed: false,
  }]));
  const reads: Record<string, (args: readonly unknown[]) => unknown> = {
    operator: () => id.operator, FACTORY: () => FACTORY, TOKEN: () => TOKEN,
    bondOf: (args) => bonds[String(args[0])],
    coveredOf: (args) => expected.find((e) => vnextBondId(compiled.escrow, e.unitId, id.operator) === args[0])!.covered,
    isRecorded: () => true,
    implementation: () => IMPLEMENTATION, predictEscrow: () => compiled.escrow,
    initialized: () => true, configurationSealed: () => false,
    policy: () => [id.operator, id.policyNonce, id.prePolicyRoot, zeroHash, id.acceptedPolicyDigest],
    payer: () => id.payer, jobIdHash: () => id.jobIdHash, termsHash: () => id.termsHash,
    USDC: () => TOKEN, authorizedOracle: () => PRIMARY, escalationAttester: () => ESCALATION,
    enabled: () => true, policyNonceFloor: () => id.policyNonce, fundedEscrowOf: () => zeroAddress,
    balanceOf: () => compiled.totalGross, allowance: () => compiled.totalGross,
  };
  return {
    calls,
    getChainId: async () => { calls.push({ kind: "getChainId" }); return Number(compiled.chainId); },
    getBlock: async (params: { blockNumber?: bigint } = {}) => {
      calls.push({ kind: "getBlock", params });
      const number = params.blockNumber ?? 5000n;
      return { number, hash: word(Number(number)), timestamp: NOW };
    },
    request: async (request: { method: string; params: unknown[] }) => {
      const block = request.params.at(-1) as { blockHash?: Hex; requireCanonical?: boolean };
      if (!block?.blockHash || !block.requireCanonical) throw new Error("stub: missing hash pin");
      const tx = request.params[0] as { to: Address; data: Hex };
      if (request.method === "eth_getCode") {
        calls.push({ kind: request.method, address: tx.to, params: request.params });
        return "0x363d3d373d3d3d363d73";
      }
      if (request.method !== "eth_call") throw new Error(`stub: unsupported ${request.method}`);
      const { functionName, args } = decodeFunctionData({ abi: STUB_ABI, data: tx.data });
      calls.push({ kind: request.method, address: tx.to, functionName, params: request.params });
      if (functionName === "fund") {
        if (simulationFails) throw new Error("execution reverted");
        return "0x";
      }
      if (!reads[functionName]) throw new Error(`unscripted read: ${functionName}`);
      return encodeFunctionResult({ abi: STUB_ABI, functionName, result: reads[functionName]!(args ?? []) as never });
    },
  } as unknown as Stub;
}
function expectedFor(p: ReturnType<typeof resolverFixture>): VNextBondExpectation[] {
  const r = resolveVNextBondExpectations(p);
  if (!r.ok) throw new Error(r.reason);
  return r.expected;
}

function setup(bonded = true, posted = true, simulationFails = false) {
  const p = resolverFixture();
  if (!bonded) delete p.plan.bonds;
  const client = chain(p.policies[p.jobId]!, expectedFor(p), posted, simulationFails);
  const input: VNextPlanJobFundingInput = { ...p, record: { chainId: 31337, factory: FACTORY, bondVault: VAULT } };
  return { input, client };
}
async function refuses(input: VNextPlanJobFundingInput, client: Stub, reason: string) {
  expect(await preflightVNextPlanJobFunding(client, input)).toEqual({ ok: false, reason });
  expect(client.calls).toEqual([]);
  expect(preflightVNextFunding).not.toHaveBeenCalled();
}

it("B-1 an operator with no posted bond fails the preflight's operator bond checks", async () => {
  const { input, client } = setup(true, false);
  const r = await preflightVNextPlanJobFunding(client, input);
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected refusal");
  expect(r.reason).toBe("preflight failed");
  expect(r.preflight?.simulation.ok).toBe(true);
  expect(r.preflight?.checks.filter((c) => c.name.startsWith("operator bond"))).toEqual([
    { name: "operator bond units[0]", ok: false, detail: "no bond" },
    { name: "operator bond units[1]", ok: false, detail: "no bond" },
  ]);
});
describe("B-2 exact job membership precedes every other check", () => {
  it.each(["case", "other plan", "unknown"])("B-2 gate and bonded and unbonded resolver refuse %s job", async (which) => {
    const { input, client } = setup();
    const jobId = which === "case" ? input.jobId.toUpperCase()
      : which === "other plan" ? resolverFixture(31337n, "another-plan").jobId : "unknown-job";
    expect(jobId).not.toBe(input.jobId);
    input.jobId = jobId;
    await refuses(input, client, `job not in plan: ${jobId}`);
    expect(resolveVNextBondExpectations(input)).toEqual({ ok: false, reason: `job not in plan: ${jobId}` });
    delete input.plan.bonds;
    expect(resolveVNextBondExpectations(input)).toEqual({ ok: false, reason: `job not in plan: ${jobId}` });
  });
  it("B-2 refuses a job id present twice", async () => {
    const { input, client } = setup();
    input.plan.jobs.push(input.plan.jobs[1]!);
    await refuses(input, client, `job not in plan: ${input.jobId}`);
    expect(resolveVNextBondExpectations(input)).toEqual({ ok: false, reason: `job not in plan: ${input.jobId}` });
  });
});
it("B-3 repeated resolved unit ids, ignoring hex case, refuse before any chain call", async () => {
  const { input, client } = setup();
  const units = input.policies[input.jobId]!.perUnit;
  const repeated = `0x${units[0]!.unitId.slice(2).toUpperCase()}` as Hex;
  units[1]!.unitId = repeated;
  await refuses(input, client, `repeated unit: ${repeated}`);
});
it.each([false, true])("B-4 unbonded preflight receives explicit empty expectations and controls ok (failure %s)", async (fails) => {
  const { input, client } = setup(false, true, fails);
  input.blockNumber = 4999n;
  const result = await preflightVNextPlanJobFunding(client, input);
  expect(preflightVNextFunding).toHaveBeenCalledTimes(1);
  const [seenClient, args] = vi.mocked(preflightVNextFunding).mock.calls[0]!;
  expect(seenClient).toBe(client);
  expect(args.compiled).toBe(input.policies[input.jobId]);
  expect(args.acceptance).toBe(input.acceptance);
  expect(args.sender).toBe(input.sender);
  expect(args.bonds).toEqual({ vault: VAULT, expected: [] });
  expect(args.blockNumber).toBe(4999n);
  expect(result.ok).toBe(!fails);
  expect(result.preflight?.ok).toBe(!fails);
  if (!result.ok) expect(result.reason).toBe("preflight failed");
});
it.each([undefined, zeroAddress])("B-5 refuses missing or zero vault %s before chain reads", async (bondVault) => {
  const { input, client } = setup();
  if (bondVault === undefined) delete input.record.bondVault;
  else input.record.bondVault = bondVault;
  await refuses(input, client, "vault missing");
});
it("B-6 posted bonds match every expectation and the gate returns ok true", async () => {
  const { input, client } = setup();
  const r = await preflightVNextPlanJobFunding(client, input);
  expect(r.ok).toBe(true);
  expect(r.preflight?.ok).toBe(true);
  expect(r.preflight?.checks.filter((c) => c.name.startsWith("operator bond"))).toEqual([
    { name: "operator bond units[0]", ok: true, detail: "operator bond matches" },
    { name: "operator bond units[1]", ok: true, detail: "operator bond matches" },
  ]);
  expect(preflightVNextFunding).toHaveBeenCalledTimes(1);
  expect(vi.mocked(preflightVNextFunding).mock.calls[0]![1].bonds).toEqual({ vault: VAULT, expected: expectedFor(input) });
  expect(Object.hasOwn(vi.mocked(preflightVNextFunding).mock.calls[0]![1], "blockNumber")).toBe(false);
});
it("B-6 operator, payer and factory comparisons accept hex case differences", async () => {
  const p = resolverFixture(31337n, "case-plan", { payer: addr(0xab), operator: addr(0xcd) });
  const compiled = p.policies[p.jobId]!;
  compiled.identity.operator = getAddress(compiled.identity.operator);
  compiled.identity.payer = getAddress(compiled.identity.payer);
  const input: VNextPlanJobFundingInput = {
    ...p, record: { chainId: 31337, factory: getAddress(FACTORY), bondVault: VAULT },
  };
  const job = p.plan.jobs.find((j) => j.jobId === p.jobId)!;
  expect(job.operator).not.toBe(compiled.identity.operator);
  expect(job.operator.toLowerCase()).toBe(compiled.identity.operator.toLowerCase());
  expect(job.payer).not.toBe(compiled.identity.payer);
  expect(job.payer.toLowerCase()).toBe(compiled.identity.payer.toLowerCase());
  expect(input.record.factory).not.toBe(compiled.factory);
  expect(input.record.factory.toLowerCase()).toBe(compiled.factory.toLowerCase());
  const client = chain(compiled, expectedFor(p));
  const result = await preflightVNextPlanJobFunding(client, input);
  expect(result.ok).toBe(true);
  expect(result.preflight?.ok).toBe(true);
  expect(result.preflight?.checks.filter((c) => c.name.startsWith("operator bond"))).toEqual([
    { name: "operator bond units[0]", ok: true, detail: "operator bond matches" },
    { name: "operator bond units[1]", ok: true, detail: "operator bond matches" },
  ]);
  expect(preflightVNextFunding).toHaveBeenCalledTimes(1);
});

it("B-6 checksummed plan parties and policy factory accept lowercase counterparts", async () => {
  const p = resolverFixture(31337n, "checksummed-plan", { payer: addr(0xab), operator: addr(0xcd) });
  const compiled = p.policies[p.jobId]!;
  const job = p.plan.jobs.find((j) => j.jobId === p.jobId)!;
  job.operator = getAddress(job.operator as Address);
  job.payer = getAddress(job.payer as Address);
  compiled.factory = getAddress(compiled.factory);
  const input: VNextPlanJobFundingInput = {
    ...p, record: { chainId: 31337, factory: FACTORY, bondVault: VAULT },
  };
  expect(job.operator).not.toBe(compiled.identity.operator);
  expect(job.operator.toLowerCase()).toBe(compiled.identity.operator.toLowerCase());
  expect(job.payer).not.toBe(compiled.identity.payer);
  expect(job.payer.toLowerCase()).toBe(compiled.identity.payer.toLowerCase());
  expect(input.record.factory).not.toBe(compiled.factory);
  expect(input.record.factory.toLowerCase()).toBe(compiled.factory.toLowerCase());
  const client = chain(compiled, expectedFor(p));
  const result = await preflightVNextPlanJobFunding(client, input);
  expect(result.ok).toBe(true);
  expect(result.preflight?.ok).toBe(true);
  expect(result.preflight?.checks.filter((c) => c.name.startsWith("operator bond"))).toEqual([
    { name: "operator bond units[0]", ok: true, detail: "operator bond matches" },
    { name: "operator bond units[1]", ok: true, detail: "operator bond matches" },
  ]);
  expect(preflightVNextFunding).toHaveBeenCalledTimes(1);
});

describe("B-8 policy and record refusals", () => {
  const cases: Array<[string, (p: VNextPlanJobFundingInput) => string]> = [
    ["missing policy", (p) => { delete (p.policies as Record<string, CompiledVNextPolicy>)[p.jobId]; return `missing policy: ${p.jobId}`; }],
    ["operator differs", (p) => { p.policies[p.jobId]!.identity.operator = addr(99); return `operator differs: ${p.jobId}`; }],
    ["payer differs", (p) => { p.policies[p.jobId]!.identity.payer = addr(99); return `payer differs: ${p.jobId}`; }],
    ["unbonded operator differs", (p) => { delete p.plan.bonds; p.policies[p.jobId]!.identity.operator = addr(99); return `operator differs: ${p.jobId}`; }],
    ["unbonded payer differs", (p) => { delete p.plan.bonds; p.policies[p.jobId]!.identity.payer = addr(99); return `payer differs: ${p.jobId}`; }],
    ["operator differs without own bond entries", (p) => {
      p.plan.bonds!.entries = p.plan.bonds!.entries.filter((e) => e.jobId !== p.jobId);
      p.policies[p.jobId]!.identity.operator = addr(99);
      return `operator differs: ${p.jobId}`;
    }],
    ["payer differs without own bond entries", (p) => {
      p.plan.bonds!.entries = p.plan.bonds!.entries.filter((e) => e.jobId !== p.jobId);
      p.policies[p.jobId]!.identity.payer = addr(99);
      return `payer differs: ${p.jobId}`;
    }],
    ["bonded record absent", (p) => { p.record = undefined as never; return "record unavailable"; }],
    ["unbonded record absent", (p) => { delete p.plan.bonds; p.record = undefined as never; return "record unavailable"; }],
    ["null record", (p) => { p.record = null as never; return "record unavailable"; }],
    ["non-object record", (p) => { p.record = "record" as never; return "record unavailable"; }],
    ["chain differs", (p) => { p.record.chainId = 1; return "record chain differs"; }],
    ["unsafe chain", (p) => { p.record.chainId = Number.MAX_SAFE_INTEGER + 1; return "record chain differs"; }],
    ["factory differs", (p) => { p.record.factory = addr(99); return "record factory differs"; }],
    ["inherited policy", (p) => { p.policies = Object.create(p.policies); return `missing policy: ${p.jobId}`; }],
    ["accessor policy", (p) => { Object.defineProperty(p.policies, p.jobId, { get() { throw new Error("must not read getter"); } }); return `missing policy: ${p.jobId}`; }],
    ["accessor vault", (p) => { Object.defineProperty(p.record, "bondVault", { get() { throw new Error("must not read getter"); } }); return "vault missing"; }],
    ["inherited vault", (p) => { p.record = Object.assign(Object.create({ bondVault: VAULT }), { chainId: 31337, factory: FACTORY }); return "vault missing"; }],
    ...["chainId", "factory"].flatMap((field): Array<[string, (p: VNextPlanJobFundingInput) => string]> =>
      ["inherited", "accessor"].map((shape) => [`${shape} ${field}`, (p) => {
        const previous = p.record;
        p.record = { ...previous };
        if (shape === "inherited") { delete (p.record as unknown as Record<string, unknown>)[field]; Object.setPrototypeOf(p.record, previous); }
        else Object.defineProperty(p.record, field, { get() { throw new Error("must not read getter"); } });
        return field === "chainId" ? "record chain differs" : "record factory differs";
      }])),
  ];
  it.each(cases)("B-8 refuses %s without chain reads", async (_, edit) => {
    const { input, client } = setup();
    await refuses(input, client, edit(input));
  });
});
it("B-9 missing covered policy preserves the resolver's reason before any chain read", async () => {
  const { input, client } = setup();
  const coveredJob = input.plan.jobs[0]!.jobId;
  delete (input.policies as Record<string, CompiledVNextPolicy>)[coveredJob];
  await refuses(input, client, `missing policy: ${coveredJob}`);
});
it.each(["vault", "bondVault", "bonds"])("C-2 refuses the extra input key %s before any chain read", async (key) => {
  const { input, client } = setup();
  Object.assign(input, { [key]: VAULT });
  await refuses(input, client, `unknown input: ${key}`);
});
it("C-2 refuses a non-enumerable extra input key before any chain read", async () => {
  const { input, client } = setup();
  Object.defineProperty(input, "extra", { value: VAULT, enumerable: false });
  await refuses(input, client, "unknown input: extra");
});
