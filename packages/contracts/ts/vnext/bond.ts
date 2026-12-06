import { encodeAbiParameters, keccak256, parseAbi, zeroAddress, type Abi, type Address, type Hex } from "viem";
import type { CompiledAcceptedPlan } from "@pcc/spec";
import type { CompiledVNextPolicy } from "./compiler.js";
import { VNextSettlementEscrowABI } from "./abi.js";

/** The merged vault's external surface, frozen against Solidity and literal wire vectors. */
export const VNextOperatorBondVaultABI = parseAbi([
  "struct PolicyIdentity { address payer; address operator; bytes32 jobIdHash; bytes32 termsHash; uint256 policyNonce; bytes32 prePolicyRoot; bytes32 acceptedPolicyDigest; }",
  "struct Covered { address escrow; bytes32 unitId; }",
  "struct Bond { address escrow; bytes32 unitId; address depositor; address payer; bytes32 policyKey; uint256 amount; uint64 fundBy; bool closed; }",
  "function post(PolicyIdentity p, bytes32 unitId, uint256 amount, uint64 fundBy, Covered[] covered) returns (bytes32 bondId)",
  "function recordCovered(bytes32 bondId, uint256 index)",
  "function withdrawUnfunded(bytes32 bondId)",
  "function settle(bytes32 bondId)",
  "function discharge(address recipient)",
  "function bondIdOf(address escrow, bytes32 unitId, address depositor) pure returns (bytes32)",
  "function bondOf(bytes32 bondId) view returns (Bond)",
  "function coveredOf(bytes32 bondId) view returns (Covered[])",
  "function isRecorded(bytes32 bondId, uint256 index) view returns (bool)",
  "function paidOf(address escrow, bytes32 unitId) view returns (uint256)",
  "function owedOf(address recipient) view returns (uint256)",
  "function FACTORY() view returns (address)",
  "function TOKEN() view returns (address)",
  "function MAX_COVERED() view returns (uint256)",
  "event Posted(bytes32 indexed bondId, address indexed depositor, address indexed escrow, bytes32 unitId, uint256 amount)",
  "event Recorded(bytes32 indexed bondId, uint256 index)",
  "event Withdrawn(bytes32 indexed bondId)",
  "event Settled(bytes32 indexed bondId, uint256 payerPaid, uint256 rest, bool burned)",
  "event Owed(address indexed recipient, uint256 amount)",
  "event Discharged(address indexed recipient, uint256 amount)",
  "error ZeroFactory()",
  "error ZeroToken()",
  "error TokenMismatch()",
  "error ReentrantCall()",
  "error ZeroAmount()",
  "error TooManyCovered()",
  "error BondAlreadyExists()",
  "error BondNotFound()",
  "error BondClosed()",
  "error IndexOutOfBounds()",
  "error AlreadyRecorded()",
  "error MainAlreadyFunded()",
  "error CoveredNotFactoryFunded()",
  "error CoveredPayerMismatch()",
  "error CoveredUnitMissing()",
  "error FundingWindowOpen()",
  "error BackedUnitFunded()",
  "error MainNotFunded()",
  "error BackedUnitMissing()",
  "error MainStillLive()",
  "error CoveredStillLive()",
  "error WrongPullDelta()",
  "error BalanceReadFailed()",
  "error InsufficientLocalBalance()",
  "error ContradictoryTokenState()",
  "error NonCanonicalTransferReturn()",
  "error WrongTransferDelta()",
  "error InvalidRecipient()",
  "error NothingOwed()",
  "error ClaimStillUnpayable()",
]);

export interface VNextBondCovered { escrow: Address; unitId: Hex }
export interface VNextBondExpectation { unitId: Hex; amount: bigint; covered: VNextBondCovered[] }
export interface VNextBondTerms { vault?: Address; expected: VNextBondExpectation[] }
export type VNextBondResolution = { ok: true; expected: VNextBondExpectation[] } | { ok: false; reason: string };

export function vnextBondId(escrow: Address, unitId: Hex, depositor: Address): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "bytes32" }, { type: "address" }], [escrow, unitId, depositor],
  ));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Resolve node identities through each job's actual compiled units; array positions are not identities. */
export function resolveVNextBondExpectations(p: {
  plan: CompiledAcceptedPlan;
  policies: Readonly<Record<string, CompiledVNextPolicy>>;
  jobId: string;
}): VNextBondResolution {
  if (p.plan.jobs.filter((j) => j.jobId === p.jobId).length !== 1) {
    return { ok: false, reason: `job not in plan: ${p.jobId}` };
  }
  if (!p.plan.bonds) return { ok: true, expected: [] };
  try {
    const resolve = (nodeId: string): VNextBondCovered => {
      const b = p.plan.nodeToUnit.find((u) => u.nodeId === nodeId);
      if (!b) throw new Error(`node outside policy units: ${nodeId}`);
      const policy = p.policies[b.jobId];
      if (!policy) throw new Error(`missing policy: ${b.jobId}`);
      const job = p.plan.jobs.find((j) => j.jobId === b.jobId);
      if (!job) throw new Error(`missing job: ${b.jobId}`);
      if (!same(policy.identity.operator, job.operator)) throw new Error(`operator differs: ${b.jobId}`);
      if (!same(policy.identity.payer, job.payer)) throw new Error(`payer differs: ${b.jobId}`);
      const u = policy.perUnit.find((u) => u.config.milestoneIndex === BigInt(b.milestoneIndex) && same(u.config.stepId, b.stepIdBytes32));
      if (!u) throw new Error(`node outside policy units: ${nodeId}`);
      return { escrow: policy.escrow, unitId: u.unitId };
    };
    const expected = p.plan.bonds.entries.filter((e) => e.jobId === p.jobId).map((e) => ({
      unitId: resolve(e.nodeId).unitId,
      amount: e.amountBaseUnits,
      covered: e.covered.map(resolve),
    }));
    return { ok: true, expected };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : "invalid bond terms" };
  }
}

export type VNextBondRead = (address: Address, abi: Abi, functionName: string, args?: readonly unknown[]) => Promise<unknown>;

/** One expectation's first refusal. The caller supplies its pinned read and catches other read failures. */
export async function checkVNextBond(
  c: CompiledVNextPolicy, vault: Address | undefined, expected: VNextBondExpectation, read: VNextBondRead,
): Promise<[boolean, string]> {
  const fail = (reason: string): [boolean, string] => [false, reason];
  if (!vault || same(vault, zeroAddress)) return fail("vault missing");
  const factory = await read(vault, VNextOperatorBondVaultABI, "FACTORY") as Address;
  if (!same(factory, c.factory)) return fail("vault binding");
  const token = await read(vault, VNextOperatorBondVaultABI, "TOKEN") as Address;
  if (!same(token, c.token)) return fail("vault binding");
  const i = c.unitIds.findIndex((id) => same(id, expected.unitId));
  if (i < 0) return fail("not in this job");
  let operator: Address;
  try {
    operator = await read(c.escrow, VNextSettlementEscrowABI, "operator") as Address;
  } catch {
    return fail("operator");
  }
  const id = vnextBondId(c.escrow, expected.unitId, operator);
  const bond = await read(vault, VNextOperatorBondVaultABI, "bondOf", [id]) as {
    amount: bigint; closed: boolean; payer: Address; fundBy: bigint;
  };
  if (bond.amount === 0n) return fail("no bond");
  if (bond.closed) return fail("closed");
  if (bond.amount !== expected.amount) return fail("amount");
  if (!same(bond.payer, c.identity.payer)) return fail("payer");
  if (bond.fundBy < c.configs[i]!.reclaimAt) return fail("fundBy");
  const covered = await read(vault, VNextOperatorBondVaultABI, "coveredOf", [id]) as VNextBondCovered[];
  if (covered.length !== expected.covered.length || covered.some((x, j) =>
    !same(x.escrow, expected.covered[j]!.escrow) || !same(x.unitId, expected.covered[j]!.unitId))) return fail("covered");
  for (const [j, x] of covered.entries()) {
    if (!same(x.escrow, c.escrow) && !await read(vault, VNextOperatorBondVaultABI, "isRecorded", [id, BigInt(j)])) {
      return fail(`unrecorded covered[${j}]`);
    }
  }
  return [true, "operator bond matches"];
}
