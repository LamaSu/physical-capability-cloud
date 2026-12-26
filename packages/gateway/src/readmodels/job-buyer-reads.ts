/**
 * A job's stored parameters and its evidence readings, after the job read gate.
 *
 * GET /api/jobs/:jobId/results goes through gateJobRead: the admin, the kernel's operator and the
 * recorded buyer read it. GET /api/jobs/:jobId/parameters goes through gateJobBuyerRead: only the
 * recorded buyer and the admin read it, and a kernel operator who is not also the buyer gets the
 * same answer as for a job that does not exist.
 */
import type { FastifyRequest } from "fastify";
import { isFabricated, type EvidenceEvent, type JobParametersDTO, type JobResultsDTO } from "@pcc/spec";
import { schema, eq } from "@pcc/store";
import { getStore } from "../db.js";
import { jobReadCallerOf, jobReaderOf, precheckJobRead, type JobRow } from "./job-execution.js";
import { gateJobRead, type JobReadGate } from "./job-read-gate.js";

type Store = ReturnType<typeof getStore>;

export type JobBuyerReadGate =
  | { ok: true; job: JobRow; as: "admin" | "buyer" }
  | Extract<JobReadGate, { ok: false }>;

/**
 * gateJobRead, narrowed to the recorded buyer and the admin. A caller the gate admits as the
 * kernel's operator is admitted here only when the same wallet is also the job's recorded buyer.
 */
export function gateJobBuyerRead(req: FastifyRequest, jobId: string): JobBuyerReadGate {
  const gate = gateJobRead(req, jobId);
  if (!gate.ok) return gate;
  if (gate.as !== "kernel_operator") return { ok: true, job: gate.job, as: gate.as };
  const pre = precheckJobRead(jobReadCallerOf(req as unknown as { headers: Record<string, unknown> }));
  if (!pre.proceed || pre.as === "admin") return { ok: false, kind: "not_found" };
  try {
    const store = getStore();
    const reader = jobReaderOf(pre.wallet, store.repos, store.db);
    return reader.buyerJobs.has(gate.job.id) ? { ok: true, job: gate.job, as: "buyer" } : { ok: false, kind: "not_found" };
  } catch (error) {
    req.log.error({ jobId, err: error }, "job buyer read gate: authorization read failed");
    return { ok: false, kind: "unavailable" };
  }
}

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
