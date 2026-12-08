import type { CompiledAcceptedPlan } from "@pcc/spec";
import { zeroAddress, type Address, type PublicClient } from "viem";
import type { CompiledVNextPolicy, PolicyAcceptance } from "./compiler.js";
import { resolveVNextBondExpectations } from "./bond.js";
import { preflightVNextFunding, type VNextFundingPreflight } from "./preflight.js";

export interface VNextPlanJobFundingInput {
  plan: CompiledAcceptedPlan;
  policies: Readonly<Record<string, CompiledVNextPolicy>>;
  jobId: string;
  record: { chainId: number; factory: Address; bondVault?: Address };
  acceptance: PolicyAcceptance;
  sender: Address;
  blockNumber?: bigint;
}

export type VNextPlanJobFunding =
  | { ok: true; preflight: VNextFundingPreflight }
  | { ok: false; reason: string; preflight?: VNextFundingPreflight };

function ownData(object: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}
const same = (a: unknown, b: string): boolean => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** Refuse mismatched plan terms before the existing, read-only chain preflight. */
export async function preflightVNextPlanJobFunding(
  client: PublicClient, p: VNextPlanJobFundingInput,
): Promise<VNextPlanJobFunding> {
  for (const key of Reflect.ownKeys(p)) {
    if (!["plan", "policies", "jobId", "record", "acceptance", "sender", "blockNumber"].includes(key as string)) {
      return { ok: false, reason: `unknown input: ${String(key)}` };
    }
  }
  const { plan, policies, jobId } = p;
  const jobs = plan.jobs.filter((j) => j.jobId === jobId);
  if (jobs.length !== 1) return { ok: false, reason: `job not in plan: ${jobId}` };
  const job = jobs[0]!;
  const policy = ownData(policies, jobId) as CompiledVNextPolicy | undefined;
  if (!policy) return { ok: false, reason: `missing policy: ${jobId}` };
  if (!same(policy.identity.operator, job.operator)) return { ok: false, reason: `operator differs: ${jobId}` };
  if (!same(policy.identity.payer, job.payer)) return { ok: false, reason: `payer differs: ${jobId}` };
  const record = p.record;
  if (record === null || typeof record !== "object") return { ok: false, reason: "record unavailable" };
  const chainId = ownData(record, "chainId");
  const factory = ownData(record, "factory");
  const vault = ownData(record, "bondVault") as Address | undefined;
  if (!Number.isSafeInteger(chainId) || BigInt(chainId as number) !== policy.chainId) {
    return { ok: false, reason: "record chain differs" };
  }
  if (!same(factory, policy.factory)) return { ok: false, reason: "record factory differs" };
  // Supply the captured target policy to the resolver too; accessors are never consulted later.
  const capturedPolicies = Object.create(policies) as typeof policies;
  Object.defineProperty(capturedPolicies, jobId, { value: policy });
  const resolved = resolveVNextBondExpectations({ plan, policies: capturedPolicies, jobId });
  if (!resolved.ok) return resolved;
  const units = new Set<string>();
  for (const expected of resolved.expected) {
    const unit = expected.unitId.toLowerCase();
    if (units.has(unit)) return { ok: false, reason: `repeated unit: ${expected.unitId}` };
    units.add(unit);
  }
  if (plan.bonds && (!vault || same(vault, zeroAddress))) return { ok: false, reason: "vault missing" };
  const preflight = await preflightVNextFunding(client, {
    compiled: policy, acceptance: p.acceptance, sender: p.sender,
    bonds: { vault, expected: resolved.expected },
    ...(p.blockNumber === undefined ? {} : { blockNumber: p.blockNumber }),
  });
  return preflight.ok ? { ok: true, preflight } : { ok: false, reason: "preflight failed", preflight };
}
