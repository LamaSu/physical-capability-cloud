/** N82 builders: stored job parameters and evidence readings, after the job read gate. */
import { isFabricated, type EvidenceEvent, type JobParametersDTO, type JobResultsDTO } from "@pcc/spec";
import { schema, eq } from "@pcc/store";
import type { getStore } from "../db.js";
import type { JobRow } from "./job-execution.js";

type Store = ReturnType<typeof getStore>;

export function buildJobParametersDTO(
  job: JobRow & { parameters?: Record<string, unknown> | null },
  readAs: JobParametersDTO["readAs"],
  store: Store,
  asOf: string,
): JobParametersDTO {
  const { negotiationSessions } = schema;
  const sessions = store.db.select({ committedAt: negotiationSessions.committedAt })
    .from(negotiationSessions).where(eq(negotiationSessions.jobId, job.id)).all();
  return {
    jobId: job.id,
    readAs,
    parameters: job.parameters ?? null,
    source: "jobs.parameters",
    recordedAt: sessions.length === 1 ? sessions[0].committedAt : null,
    asOf,
  };
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function buildJobResultsDTO(
  job: JobRow,
  readAs: JobResultsDTO["readAs"],
  store: Store,
  asOf: string,
): JobResultsDTO {
  const bundles = store.repos.evidence.findByJob(job.id)
    .sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.id, b.id))
    .map((bundle) => ({
      bundleId: bundle.id,
      bundleHash: bundle.bundleHash,
      createdAt: bundle.createdAt,
      assuranceTier: bundle.assuranceTier,
      readings: store.repos.evidence.findEventsByBundle(bundle.id)
        .sort((a, b) => compare(a.timestamp, b.timestamp) || compare(a.id, b.id))
        .map((event) => ({
          eventId: event.id,
          type: event.type,
          timestamp: event.timestamp,
          hash: event.hash,
          provenance: isFabricated(event as EvidenceEvent) ? "simulated" as const
            : event.source.simulated === false ? "device" as const : "unknown" as const,
          payload: event.payload,
        })),
    }));
  return { jobId: job.id, readAs, bundles, asOf };
}
