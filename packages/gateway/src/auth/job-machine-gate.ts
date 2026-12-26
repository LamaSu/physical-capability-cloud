/**
 * Who may name a job in a record they write (a capture verdict, an evidence archive, an
 * anchor), and which records naming a job a caller may read.
 *
 *   - Writing: the administrator, or a caller who operates the job's machine, by the rule
 *     refuseKernelAction applies to a kernel's own running ("operate"). Anyone else gets the
 *     same answer as for a job that does not exist.
 *   - Reading: the administrator; a caller whose proven wallet (a SIWE session, or a key minted
 *     from one) or whose own API key ("key:" and its record id) is the identity the record was
 *     written under; or a proven wallet that may read
 *     the record's job (its kernel's operator or its buyer, as gateJobRead decides).
 */
import type { FastifyRequest } from "fastify";
import { getStore } from "../db.js";
import { authorityOf, refuseKernelAction, type Refusal } from "./kernel-authority.js";
import { isAdminCaller } from "./admin-caller.js";
import { decideJobRead, jobReaderOf, type JobReader } from "../readmodels/job-execution.js";

export const JOB_NOT_FOUND: Refusal = {
  status: 404,
  body: { error: "job_not_found", message: "No job with this id is recorded." },
};

/** Null when this caller may name `jobId` in a record it writes; otherwise the refusal to send. */
export function refuseJobMachineAction(req: FastifyRequest, jobId: string): Refusal | null {
  const a = authorityOf(req);
  if (a.admin) return null;
  let job: { kernelId?: string | null } | undefined;
  try {
    job = getStore().repos.jobs.findById(jobId) as { kernelId?: string | null } | undefined;
  } catch (err) {
    req.log.warn({ jobId, err }, "job read for a record that names it failed");
    return { status: 503, body: { error: "read_failed", message: "The job could not be read to check who operates it. Try again shortly." } };
  }
  if (!job || typeof job.kernelId !== "string" || job.kernelId === "") return JOB_NOT_FOUND;
  const refusal = refuseKernelAction(req, a, job.kernelId, "operate");
  if (refusal === null) return null;
  return refusal.status === 503 ? refusal : JOB_NOT_FOUND;
}

/** What a caller may read among records that name a writer identity and a job. */
export interface RecordReader {
  admin: boolean;
  /** The caller's proven identities, lower case. */
  identities: ReadonlySet<string>;
  /** May this proven caller read the job? */
  mayReadJob(jobId: string): boolean;
}

/**
 * `rememberJobs` keeps each job's answer for this reader: right for one request, wrong for a
 * reader held by a long-lived stream, whose answers would pile up and never be asked again.
 */
export function recordReaderOf(req: FastifyRequest, { rememberJobs = true }: { rememberJobs?: boolean } = {}): RecordReader {
  const a = authorityOf(req);
  const identities = new Set<string>();
  if (a.provenWallet) identities.add(a.provenWallet.toLowerCase());
  if (a.sessionIdentity) identities.add(a.sessionIdentity.toLowerCase());
  if (a.apiKeyId) identities.add("key:" + a.apiKeyId.toLowerCase());
  let reader: JobReader | null = null;
  const decided = new Map<string, boolean>();
  const wallet = [...identities].find((id) => /^0x[0-9a-f]{40}$/.test(id)) ?? null;
  return {
    admin: a.admin || isAdminCaller(req),
    identities,
    mayReadJob(jobId: string): boolean {
      if (wallet === null) return false;
      // Each job is read once per reader, however many records name it.
      const known = rememberJobs ? decided.get(jobId) : undefined;
      if (known !== undefined) return known;
      const store = getStore();
      reader ??= jobReaderOf(wallet, store.repos, store.db);
      const job = store.repos.jobs.findById(jobId) as { id: string; kernelId: string } | undefined;
      const allow = job !== undefined && decideJobRead(job, reader).allow;
      if (rememberJobs) decided.set(jobId, allow);
      return allow;
    },
  };
}

/** May this reader see a record written under `writer` that names `jobId`? */
export function mayReadRecord(r: RecordReader, writer: string | null | undefined, jobId: string | null | undefined): boolean {
  if (r.admin) return true;
  if (typeof writer === "string" && r.identities.has(writer.trim().toLowerCase())) return true;
  return typeof jobId === "string" && jobId !== "" && r.mayReadJob(jobId);
}
