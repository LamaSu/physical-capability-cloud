export type StoredDisputeFacts = { ok: true; statuses: string[] } | { ok: false };

/**
 * Reads stored dispute words for one candidate using only the three repository readers.
 * An unknown job returns { ok: false }; a job without an escrow returns an empty success.
 * Only disputes whose milestoneStepId exactly equals candidate.stepId contribute statuses,
 * in stored order with no trimming or case changes; disputes on other steps are ignored.
 * Any dependency throw returns { ok: false } and is never rethrown.
 * This is read-only: no inserts or updates, no derived status, and no returned row fields
 * other than status words (no amounts, bonds, challenger, reason, arbiters or resolution).
 */
export function readStoredDisputeFacts(candidate: { jobId: string; stepId: string }, deps: {
  jobs: { findById(id: string): { cwmId: string } | undefined };
  escrows: {
    findByCwm(cwmId: string): { id: string } | undefined;
    findDisputesByEscrow(escrowId: string): { milestoneStepId: string; status: string }[];
  };
}): StoredDisputeFacts {
  try {
    const job = deps.jobs.findById(candidate.jobId);
    if (!job) return { ok: false };

    const escrow = deps.escrows.findByCwm(job.cwmId);
    if (!escrow) return { ok: true, statuses: [] };

    const statuses = deps.escrows.findDisputesByEscrow(escrow.id)
      .filter((dispute) => dispute.milestoneStepId === candidate.stepId)
      .map((dispute) => dispute.status);
    return { ok: true, statuses };
  } catch {
    return { ok: false };
  }
}
