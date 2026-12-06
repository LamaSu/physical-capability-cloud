import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, stringToHex, zeroAddress, zeroHash,
  type Abi, type Address, type Hex, type PublicClient } from "viem";
import { compileAcceptedPlan, type CompiledAcceptedPlan } from "@pcc/spec";
import { VNextSettlementEscrowABI, VNextSettlementEscrowFactoryABI, VNextOperatorBondVaultABI,
  compileVNextPolicy, vnextBondId, resolveVNextBondExpectations,
  type PolicyAcceptance, type CompiledVNextPolicy, type VNextBondExpectation,
} from "@pcc/contracts/vnext";
import { configuredVNextDeploymentRecord } from "../services/paid-scope-activation-terms.js";
import { preflightPlanJobFunding } from "../services/plan-job-funding.js";

const config = vi.hoisted(() => ({ root: "" }));
vi.mock("../services/paid-scope-activation-terms.js", async (original) => {
  const actual = await original<typeof import("../services/paid-scope-activation-terms.js")>();
  return { ...actual, configuredVNextDeploymentRecord: vi.fn((...args: unknown[]) => {
    expect(args).toEqual([]);
    return actual.configuredVNextDeploymentRecord(config.root);
  }) };
});

const addr = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const TOKEN = addr(12), FACTORY = addr(10), IMPLEMENTATION = addr(11);
const PRIMARY = addr(13), ESCALATION = addr(14), VAULT = addr(16);
const NOW = 1_900_000_000n;

function resolverFixture(chainId = 31337n, planId = "resolver-plan") {
  const r = compileAcceptedPlan({
    planId, requestId: "resolver-request", payer: addr(1), currency: "USDC", feeBps: 0,
    feeRecipient: zeroAddress, reclaimAt: NOW + 900_000n,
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
    { nodeId: "b0", jobId, operator: addr(3), kind: "unit", amountBaseUnits: 11n, covered: [] },
    { nodeId: "b1", jobId, operator: addr(3), kind: "lead", amountBaseUnits: 77n, covered: ["a0", "a1", "b0"] },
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
const V1 = VAULT, V2 = addr(17);
const recordPath = fileURLToPath(new URL("../../../contracts/deployments/vnext/base-sepolia/CANONICAL.json", import.meta.url));
beforeEach(() => {
  config.root = mkdtempSync(join(tmpdir(), "plan-job-funding-"));
  const directory = join(config.root, "deployments/vnext/base-sepolia");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "CANONICAL.json"), JSON.stringify({
    ...JSON.parse(readFileSync(recordPath, "utf8")), factory: FACTORY, bondVault: V1,
  }));
  vi.stubEnv("PCC_VNEXT_RECORD_NETWORK", "base-sepolia");
  vi.stubEnv("PCC_VNEXT_ALLOW_TESTNET_RECORD", "1");
  vi.stubEnv("PCC_VNEXT_RECORD_LABEL", "");
  delete process.env.PCC_VNEXT_RECORD_LABEL;
  vi.mocked(configuredVNextDeploymentRecord).mockClear();
});
afterEach(() => {
  rmSync(config.root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
function setup(bonded = true) {
  const p = resolverFixture(84532n);
  if (!bonded) delete p.plan.bonds;
  const client = chain(p.policies[p.jobId]!, expectedFor(p));
  return { ...p, client };
}
it.each(["vault", "record", "bondVault", "packageRoot", "bonds"])("C-3 refuses extra input %s without reading the record or chain", async (key) => {
  const input = setup();
  expect(await preflightPlanJobFunding({ ...input, [key]: V2 })).toEqual({ ok: false, reason: `unknown input: ${key}` });
  expect(input.client.calls).toEqual([]);
  expect(configuredVNextDeploymentRecord).not.toHaveBeenCalled();
});
it("C-4 binds every vault read to the configured record despite vaults inside the plan and every policy", async () => {
  const input = setup();
  Object.assign(input.plan, { vault: V2, bondVault: V2 });
  for (const policy of Object.values(input.policies)) Object.assign(policy, { vault: V2, bondVault: V2 });
  const r = await preflightPlanJobFunding(input);
  expect(r.ok).toBe(true);
  expect(r.preflight?.checks.filter((c) => c.name.startsWith("operator bond"))).toHaveLength(2);
  expect(configuredVNextDeploymentRecord).toHaveBeenCalledTimes(1);
  expect(vi.mocked(configuredVNextDeploymentRecord).mock.calls).toEqual([[]]);
  const bindings = input.client.calls.filter((c) => c.functionName === "FACTORY" || c.functionName === "TOKEN");
  expect(bindings.length).toBeGreaterThan(0);
  expect(bindings.every((c) => c.address?.toLowerCase() === V1.toLowerCase())).toBe(true);
  expect(input.client.calls.filter((c) => c.address?.toLowerCase() === V2.toLowerCase())).toEqual([]);
});
it.each([true, false])("C-5 refuses no configured record for bonded %s without chain reads", async (bonded) => {
  const input = setup(bonded);
  delete process.env.PCC_VNEXT_RECORD_NETWORK;
  expect(await preflightPlanJobFunding(input)).toEqual({ ok: false, reason: "record unavailable" });
  expect(input.client.calls).toEqual([]);
  expect(configuredVNextDeploymentRecord).toHaveBeenCalledTimes(1);
  expect(vi.mocked(configuredVNextDeploymentRecord).mock.calls).toEqual([[]]);
});
