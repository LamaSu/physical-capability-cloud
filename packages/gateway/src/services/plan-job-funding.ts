import { preflightVNextPlanJobFunding, type VNextPlanJobFundingInput, type VNextPlanJobFunding } from "@pcc/contracts/vnext";
import type { PublicClient } from "viem";
import { configuredVNextDeploymentRecord } from "./paid-scope-activation-terms.js";

/** Use only the gateway's configured deployment record; callers cannot supply a vault or a root. */
export async function preflightPlanJobFunding(
  input: Omit<VNextPlanJobFundingInput, "record"> & { client: PublicClient },
): Promise<VNextPlanJobFunding> {
  for (const key of Reflect.ownKeys(input)) {
    if (!["client", "plan", "policies", "jobId", "acceptance", "sender", "blockNumber"].includes(key as string)) {
      return { ok: false, reason: `unknown input: ${String(key)}` };
    }
  }
  const record = configuredVNextDeploymentRecord();
  if (record === null) return { ok: false, reason: "record unavailable" };
  return preflightVNextPlanJobFunding(input.client, {
    plan: input.plan, policies: input.policies, jobId: input.jobId, record,
    acceptance: input.acceptance, sender: input.sender,
    ...(input.blockNumber === undefined ? {} : { blockNumber: input.blockNumber }),
  });
}
