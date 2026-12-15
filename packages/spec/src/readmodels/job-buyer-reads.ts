/**
 * N82 job reads: parameters from jobs.parameters and readings from evidence_events,
 * grouped by their evidence_bundles. Job ids come from the gated job row; readAs
 * records the gate's decision. Bundle ids, hashes, creation times and assurance tiers,
 * and event ids, types, timestamps, hashes and payloads are the stored values.
 * Provenance uses the canonical fabricated-evidence predicate, then the source's
 * explicit simulated=false claim; an unmarked event stays unknown.
 * recordedAt is the single negotiation session's committed_at, or null.
 * asOf dates the gateway's read of these sources, not a change to them.
 * Browser-safe: no Node imports.
 */

export interface JobParametersDTO {
  jobId: string;
  readAs: "buyer" | "admin";
  /** jobs.parameters as stored at job creation; null when none was recorded. */
  parameters: Record<string, unknown> | null;
  source: "jobs.parameters";
  /** negotiation_sessions.committed_at of the job's single session. Null when the job has no
   *  session, has two or more, or its one session records no commit time. Never the job's startedAt. */
  recordedAt: string | null;
  asOf: string;
}

export const JOB_READING_PROVENANCES = ["device", "simulated", "unknown"] as const;
export type JobReadingProvenance = (typeof JOB_READING_PROVENANCES)[number];
export interface JobResultsDTO {
  jobId: string;
  readAs: "buyer" | "kernel_operator" | "admin";
  bundles: Array<{
    bundleId: string;
    bundleHash: string;
    createdAt: string;
    /** evidence_bundles.assurance_tier as stored (0-3). */
    assuranceTier: number;
    readings: Array<{
      eventId: string;
      /** evidence_events.type as stored. */
      type: string;
      timestamp: string;
      hash: string;
      provenance: JobReadingProvenance;
      payload: Record<string, unknown>;
    }>;
  }>;
  asOf: string;
}
