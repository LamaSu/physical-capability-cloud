import type { FastifyInstance, FastifyReply } from "fastify";
import type { Result } from "@pcc/spec";
import { getJobFacade } from "../facades/index.js";
import { getRepos, getStore } from "../db.js";
import { gateJobRead, jobReadScopeOf, refuseJobRead } from "../readmodels/job-read-gate.js";
import { tenantOpts } from "../config/tenant-enforce.js";
import { JOB_STATUSES, normalizeJobStatus } from "../config/job-status.js";
import { authorityOf, refuseKernelAction } from "../auth/kernel-authority.js";
import {
  buildJobExecutionDTO,
  loadJobExecutionSources,
  type JobExecutionRepos,
} from "../readmodels/job-execution.js";
import { buildJobParametersDTO, buildJobResultsDTO, gateJobBuyerRead } from "../readmodels/job-buyer-reads.js";

// ── Result→HTTP helper ────────────────────────────────────────────────────────

function sendResult<T>(reply: FastifyReply, result: Result<T>): unknown {
  if (result.success) return result.data;
  return reply.code(result.error.httpStatus).send({
    error: result.error.code,
    message: result.error.message,
    ...(result.error.details ? { details: result.error.details } : {}),
  });
}

export async function jobRoutes(app: FastifyInstance) {
  const facade = getJobFacade();

  /**
   * List jobs with optional kernel/status filtering and DTO enrichment.
   * Supports: ?kernelId=, ?status=, or both.
   *
   * Only the jobs the caller may read (jobReadScopeOf, F3 round 2): an admin lists every job
   * in its tenant; a proven wallet lists the jobs of the kernels it operates and the jobs it
   * is the recorded buyer of. No credential is 401, an unproven one 403.
   *
   * N111 — offset/limit carry a querystring schema so Fastify's ajv coerces
   * "10" -> 10 (coerceTypes is on by default) before the handler ever sees
   * them. Without this, both arrive as strings and the facade's
   * `offset + limit` becomes string concatenation, not addition. The schema
   * also bounds limit to [1, 200] and offset to >= 0; an unparsable or
   * out-of-bounds value is a 400 from Fastify before this handler runs.
   */
  app.get<{ Querystring: { kernelId?: string; status?: string; offset?: number; limit?: number } }>(
    "/api/jobs",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            kernelId: { type: "string" },
            status: { type: "string" },
            offset: { type: "integer", minimum: 0, default: 0 },
            // 50 matches the facade's pre-existing default (job.facade.ts list()).
            limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          },
        },
      },
    },
    async (req, reply) => {
      const asOf = new Date().toISOString();
      const scope = jobReadScopeOf(req);
      if (!scope.ok) return refuseJobRead(reply, scope);
      // Wave 4.1.x — pass through tenant filter when TENANT_ENFORCE=true. The scope applies
      // the tenant too, including a tenant-less caller's (the repository cannot take null).
      const tOpts = tenantOpts(req as any);
      const result = await facade.list(
        {
          kernelId: req.query.kernelId,
          status: req.query.status,
          ...(tOpts?.tenantId ? { tenantId: tOpts.tenantId } : {}),
          ...(scope.jobIds ? { jobIds: scope.jobIds } : {}),
        },
        {},
        { offset: req.query.offset, limit: req.query.limit },
      );
      if (result.success) {
        // Backward-compatible envelope: { jobs }, plus collection-v1 `items` (the closed
        // render IR's list shape), the page (`total` is ALL matching jobs, not the page
        // length) and `asOf` = when the gateway read the rows.
        const { items, total, offset, limit, hasMore } = result.data;
        return { jobs: items, items, total, offset, limit, hasMore, asOf };
      }
      return sendResult(reply, result);
    },
  );

  /**
   * Get a single job by ID with evidence bundles and timeline.
   * Returns 404 when not found (previously returned 200 with { error: "not_found" }).
   */
  app.get<{ Params: { jobId: string } }>("/api/jobs/:jobId", async (req, reply) => {
    // Object-authorized like /execution (F3): admin, kernel operator or recorded buyer.
    const gate = gateJobRead(req, req.params.jobId);
    if (!gate.ok) {
      return refuseJobRead(reply, gate, { error: "JOB_NOT_FOUND", message: `job '${req.params.jobId}' not found` });
    }
    const result = await facade.getById(req.params.jobId);
    if (result.success) {
      const { evidenceBundles, ...job } = result.data;
      // Preserve backward-compat shape: { job, evidence }
      return { job, evidence: evidenceBundles };
    }
    return sendResult(reply, result);
  });

  /**
   * Product read model for one job (PX-6): JobExecutionDTO from @pcc/spec.
   * Four independent axes (execution, evidence, verification, settlement), each
   * naming its source; nothing is inferred across axes, and a source that cannot be
   * read is reported `unavailable`, never defaulted.
   *
   * Behind the job read family's gate (gateJobRead): identity is checked before the job is
   * read, so no refusal depends on whether the job exists. No credential is 401, and a
   * credential without a proven wallet is 403 identity_unverified. Then only an admin, or a
   * proven wallet that is the job's kernel operator or recorded buyer, reads it. Anyone else
   * gets the same 404 as a missing job, whatever TENANT_ENFORCE says.
   */
  app.get<{ Params: { jobId: string } }>("/api/jobs/:jobId/execution", async (req, reply) => {
    const asOf = new Date().toISOString();
    const gate = gateJobRead(req, req.params.jobId);
    if (!gate.ok) {
      return refuseJobRead(reply, gate, { error: "not_found", message: `job '${req.params.jobId}' not found` });
    }
    const { job } = gate;
    const store = getStore();

    const sources = loadJobExecutionSources(job, store.repos as unknown as JobExecutionRepos, store.db, {
      onReadError: (source, error) =>
        req.log.warn({ jobId: req.params.jobId, source, err: error }, "job execution read model: source read failed"),
    });
    reply.header("cache-control", "no-store");
    return buildJobExecutionDTO(sources, asOf);
  });

  /**
   * The parameters a job was created with are read by its buyer and the administrator; for
   * everybody else (the machine's operator too) the job doesn't exist.
   */
  app.get<{ Params: { jobId: string } }>("/api/jobs/:jobId/parameters", async (req, reply) => {
    const asOf = new Date().toISOString();
    const { jobId } = req.params;
    const gate = gateJobBuyerRead(req, jobId);
    if (!gate.ok) return refuseJobRead(reply, gate, { error: "not_found", message: `job '${jobId}' not found` });
    try {
      const dto = buildJobParametersDTO(gate.job, gate.as, getStore(), asOf);
      reply.header("cache-control", "no-store");
      return dto;
    } catch (error) {
      req.log.error({ jobId, err: error }, "job parameters read model: source read failed");
      return refuseJobRead(reply, { ok: false, kind: "unavailable" });
    }
  });

  /**
   * A job's results (readings by evidence bundle) are read by its buyer, by the operator of the
   * machine that produced them, and by the administrator; for everybody else the job doesn't
   * exist. Each reading keeps its source: device, simulated or unknown.
   */
  app.get<{ Params: { jobId: string } }>("/api/jobs/:jobId/results", async (req, reply) => {
    const asOf = new Date().toISOString();
    const { jobId } = req.params;
    const gate = gateJobRead(req, jobId);
    if (!gate.ok) return refuseJobRead(reply, gate, { error: "not_found", message: `job '${jobId}' not found` });
    try {
      const dto = buildJobResultsDTO(gate.job, gate.as, getStore(), asOf);
      reply.header("cache-control", "no-store");
      return dto;
    } catch (error) {
      req.log.error({ jobId, err: error }, "job results read model: source read failed");
      return refuseJobRead(reply, { ok: false, kind: "unavailable" });
    }
  });

  /**
   * Update job status (and optional progress).
   * Security: validates status against allowlist AND verifies the caller: the operator of the
   * job's machine with its proof, or the administrator. The submitter does not move the status.
   */
  app.patch<{ Params: { jobId: string }; Body: { status: string; progress?: number } }>(
    "/api/jobs/:jobId/status",
    async (req, reply) => {
      const { status, progress } = req.body;

      // Validate against the canonical allowlist (prevents status injection),
      // tolerating documented input aliases (e.g. "running" → "in_progress").
      const canonicalStatus = normalizeJobStatus(status);
      if (!canonicalStatus) {
        return reply.code(400).send({
          error: "invalid_status",
          message: `Status must be one of: ${JOB_STATUSES.join(", ")}`,
        });
      }

      // The job's kernel operator (its own principal, proven wallet) or the admin moves its status
      // (refuseKernelAction "operate", the rule of the kernel's other running routes). Anyone
      // else is answered as for a job that does not exist.
      const authority = authorityOf(req);
      if (!authority.admin) {
        const job = getRepos().jobs.findById(req.params.jobId);
        if (!job) return reply.code(404).send({ error: "not_found" });
        const refusal = refuseKernelAction(req, authority, job.kernelId, "operate");
        if (refusal) {
          if (refusal.status === 503) return reply.code(503).send(refusal.body);
          return reply.code(404).send({ error: "not_found" });
        }
      }

      const result = await facade.updateStatus(
        req.params.jobId,
        canonicalStatus,
        progress,
      );
      if (result.success) return { job: result.data };
      return sendResult(reply, result);
    },
  );
}
