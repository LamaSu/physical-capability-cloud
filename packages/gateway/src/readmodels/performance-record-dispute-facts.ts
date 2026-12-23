import type { DisputeFacts } from "./performance-record-dispute-status.js";

export function readStoredDisputeFacts(
  candidate: { jobId: string; stepId: string },
  deps: {
    jobs: { findById(id: string): { cwmId: string } | undefined };
    disputeSource: {
      findByCwm(cwmId: string): { id: string } | undefined;
      findDisputesByEscrow(id: string): { milestoneStepId: string; status: string }[];
    };
  },
): DisputeFacts {
  try {
    const job = deps.jobs.findById(candidate.jobId);
    if (job === undefined) return { ok: false };

    const record = deps.disputeSource.findByCwm(job.cwmId);
    if (record === undefined) return { ok: true, statuses: [] };

    const statuses = deps.disputeSource.findDisputesByEscrow(record.id)
      .filter((dispute) => dispute.milestoneStepId === candidate.stepId)
      .map((dispute) => dispute.status);
    return { ok: true, statuses };
  } catch {
    return { ok: false };
  }
}
