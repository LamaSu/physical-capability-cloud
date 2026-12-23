import type { Candidate } from "./performance-record-export.js";

export type DisputeFacts = { ok: true; statuses: readonly string[] } | { ok: false };

const STORED_STATUSES = new Set([
  "filed",
  "under_review",
  "resolved_for_challenger",
  "resolved_for_operator",
  "dismissed",
]);

/**
 * Missing/failed reads or any unknown word (including empty) yield not_checked.
 * After trimming/lower-casing: no words => none; challenger resolution => upheld;
 * filed/under_review => pending; otherwise operator resolution/dismissal => rejected.
 * No stored word supports withdrawn.
 */
export function resolveDisputeStatus(facts: DisputeFacts | undefined): Candidate["disputeStatus"] {
  if (facts === undefined || !facts.ok) return "not_checked";

  const statuses = facts.statuses.map((status) => status.trim().toLowerCase());
  if (statuses.some((status) => !STORED_STATUSES.has(status))) return "not_checked";
  if (statuses.length === 0) return "none";
  if (statuses.includes("resolved_for_challenger")) return "upheld";
  if (statuses.some((status) => status === "filed" || status === "under_review")) return "pending";
  return "rejected";
}

export function withDisputeStatus(
  candidates: readonly Candidate[],
  factsFor: (candidate: Candidate) => DisputeFacts | undefined,
): Candidate[] {
  return candidates.map((candidate) => {
    let disputeStatus: Candidate["disputeStatus"] = "not_checked";
    try {
      disputeStatus = resolveDisputeStatus(factsFor(candidate));
    } catch {
      // A failed read for one candidate must not stop resolution of the others.
    }
    return { ...candidate, disputeStatus };
  });
}
