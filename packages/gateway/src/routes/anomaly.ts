/**
 * Anomaly reporting routes.
 *
 * POST /api/anomaly/report              — Agents report detected anomalies
 * GET  /api/anomaly/unresolved          — List unresolved anomalies (filterable)
 * GET  /api/anomaly/by-agent/:agentId   — Anomalies involving a specific agent + trust impact
 * POST /api/anomaly/:anomalyId/resolve  — Mark an anomaly as resolved
 * GET  /api/anomaly/stats               — Aggregate anomaly statistics
 * POST /api/anomaly/protocol-failure    — Specialized endpoint for protocol failures
 */

import { MEMORY_BOUND_SETTINGS, anomalyStoreBytes } from "../config/memory-bounds.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { gateCaller } from "../auth/ws-principal.js";
import { isAdminCaller } from "../auth/admin-caller.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type AnomalySeverity = "info" | "warning" | "critical";

type AnomalyCategory =
  | "protocol_failure"
  | "evidence_mismatch"
  | "consensus_failure"
  | "timeout"
  | "rate_anomaly"
  | "trust_violation";

type RecoveryAction = "retry" | "escalate" | "rollback" | "ignore";

export interface AnomalyReport {
  anomalyId: string;
  severity: AnomalySeverity;
  category: AnomalyCategory;
  description: string;
  targetAgentId?: string;
  jobId?: string;
  evidence?: unknown;
  resolved: boolean;
  resolution?: string;
  createdAt: string;
  resolvedAt?: string;
  /** The principal that filed it (never serialized). */
  reporterId?: string;
  /** For protocol-failure reports */
  protocolFailureDetails?: {
    protocol: string;
    errorCode: string;
    errorMessage: string;
    involvedAgents: string[];
    recoveryAction?: RecoveryAction;
    autoRecovery: boolean;
  };
}

// ---------------------------------------------------------------------------
// In-memory store (same pattern as other gateway routes)
// ---------------------------------------------------------------------------

const anomalyStore = new Map<string, AnomalyReport>();
/** Each kept report's size (its JSON length), and their sum. */
const anomalyBytes = new Map<string, number>();
let heldBytes = 0;

/**
 * Most reports kept in all (the oldest resolved one gives way to a new report), and most
 * unresolved reports one reporter may have open.
 */
export const ANOMALY_STORE_LIMIT = 10_000;
export const ANOMALY_OPEN_PER_REPORTER = 100;
/**
 * Most bytes all kept reports hold together (their JSON length) when PCC_ANOMALY_STORE_MB is not
 * set; the setting is read when the routes register (config/memory-bounds.ts).
 */
export const ANOMALY_STORE_BYTES = MEMORY_BOUND_SETTINGS.anomalyStoreMb.fallback * 1024 * 1024;

const ANOMALY_STORE_FULL = {
  error: "anomaly_store_full",
  message: "The anomaly store has no room for this report until some reports are resolved.",
} as const;

function dropReport(id: string): void {
  heldBytes -= anomalyBytes.get(id) ?? 0;
  anomalyBytes.delete(id);
  anomalyStore.delete(id);
}

/**
 * Keeps the report when its bytes fit beside the others, dropping the oldest resolved reports
 * to make room; open reports stay. Otherwise sends the refusal, changes nothing and answers false.
 */
function keepReport(reply: FastifyReply, report: AnomalyReport): boolean {
  const bytes = Buffer.byteLength(JSON.stringify(report), "utf8");
  const others = heldBytes - (anomalyBytes.get(report.anomalyId) ?? 0);
  let freeable = 0;
  for (const [id, r] of anomalyStore) if (r.resolved && id !== report.anomalyId) freeable += anomalyBytes.get(id) ?? 0;
  if (others - freeable + bytes > bytesLimit) {
    void reply.status(429).send(ANOMALY_STORE_FULL);
    return false;
  }
  for (const [id, r] of anomalyStore) {
    if (heldBytes - (anomalyBytes.get(report.anomalyId) ?? 0) + bytes <= bytesLimit) break;
    if (r.resolved && id !== report.anomalyId) dropReport(id);
  }
  heldBytes += bytes - (anomalyBytes.get(report.anomalyId) ?? 0);
  anomalyBytes.set(report.anomalyId, bytes);
  anomalyStore.set(report.anomalyId, report);
  return true;
}

const ANOMALY_AUTH_REQUIRED = {
  error: "authentication_required",
  message: "Anomaly reports need an API key or a signed-in wallet.",
} as const;

/**
 * A report concerns its reporter, the agent it names when that name is the caller's proven
 * wallet, and the administrator. Only they see its evidence; mayResolve says who resolves it.
 */
function concerns(req: FastifyRequest, report: AnomalyReport): boolean {
  if (isAdminCaller(req)) return true;
  const caller = gateCaller(req);
  if (!caller) return false;
  if (report.reporterId !== undefined && report.reporterId === caller.principal) return true;
  const wallet = caller.authority.provenWallet?.toLowerCase();
  const involved = [report.targetAgentId, ...(report.protocolFailureDetails?.involvedAgents ?? [])];
  return !!wallet && involved.some((a) => typeof a === "string" && a.toLowerCase() === wallet);
}

/** Who resolves a report: its reporter and the administrator, never the agent it accuses. */
function mayResolve(req: FastifyRequest, report: AnomalyReport): boolean {
  if (isAdminCaller(req)) return true;
  const caller = gateCaller(req);
  return !!caller && report.reporterId !== undefined && report.reporterId === caller.principal;
}

/** What a caller sees: never the reporter; the evidence only when the report concerns them. */
function view(req: FastifyRequest, report: AnomalyReport): Omit<AnomalyReport, "reporterId"> {
  const { reporterId: _reporter, ...rest } = report;
  if (concerns(req, report)) return rest;
  const { evidence: _evidence, ...shown } = rest;
  return shown;
}

/** The reporter's principal, or a sent refusal: no caller, or the store is at its bound. */
function admitReport(req: FastifyRequest, reply: FastifyReply): string | null {
  const reporter = gateCaller(req)?.principal ?? null;
  if (!reporter) {
    void reply.status(401).send(ANOMALY_AUTH_REQUIRED);
    return null;
  }
  let open = 0;
  for (const r of anomalyStore.values()) if (!r.resolved && r.reporterId === reporter) open++;
  // A full store makes room by dropping its oldest resolved report; open reports stay.
  if (open < ANOMALY_OPEN_PER_REPORTER && anomalyStore.size >= storeLimit) {
    for (const [id, r] of anomalyStore) {
      if (r.resolved) { dropReport(id); break; }
    }
  }
  if (open >= ANOMALY_OPEN_PER_REPORTER) {
    void reply.status(429).send({
      error: "anomaly_limit",
      message: "The anomaly store holds no more reports from this caller until some are resolved.",
    });
    return null;
  }
  // Full by count, as by bytes (keepReport): the same name, since this caller holds less than its own share.
  if (anomalyStore.size >= storeLimit) {
    void reply.status(429).send(ANOMALY_STORE_FULL);
    return null;
  }
  return reporter;
}

let storeLimit = ANOMALY_STORE_LIMIT;
/** Test helper: change the bound of the whole store. */
export function _setAnomalyStoreLimitForTests(limit: number): void {
  storeLimit = limit;
}

let bytesLimit = ANOMALY_STORE_BYTES;
/** Test helper: change the byte bound of the whole store. */
export function _setAnomalyStoreBytesForTests(limit: number): void {
  bytesLimit = limit;
}

/** Test helper: the bytes all kept reports hold. */
export function _anomalyHeldBytesForTests(): number {
  return heldBytes;
}

/** Test helper: empty the store. */
export function _clearAnomaliesForTests(): void {
  anomalyStore.clear();
  anomalyBytes.clear();
  heldBytes = 0;
}

function generateAnomalyId(): string {
  return `anomaly_${randomBytes(10).toString("hex")}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Determines whether a protocol failure can be auto-recovered. */
function canAutoRecover(
  protocol: string,
  recoveryAction?: RecoveryAction,
): boolean {
  if (recoveryAction === "retry") return true;
  if (recoveryAction === "rollback") return true;
  // Escrow releases and evidence submissions can be retried automatically
  if (protocol === "evidence_submission") return true;
  if (protocol === "escrow_release") return true;
  return false;
}

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export async function anomalyRoutes(app: FastifyInstance) {
  bytesLimit = anomalyStoreBytes();
  /**
   * POST /api/anomaly/report
   *
   * Body: { severity, category, description, targetAgentId?, jobId?, evidence? }
   *
   * Records an anomaly detected by any agent or kernel on the network.
   * Returns: { anomalyId, received: true }
   */
  app.post("/api/anomaly/report", async (req, reply) => {
    const reporterId = admitReport(req, reply);
    if (!reporterId) return reply;
    const body = req.body as {
      severity?: string;
      category?: string;
      description?: string;
      targetAgentId?: string;
      jobId?: string;
      evidence?: unknown;
    };

    if (!body?.severity || !body.category || !body.description) {
      return reply.status(400).send({
        error: "missing_required_fields",
        message: "severity, category, and description are required",
      });
    }

    const validSeverities: AnomalySeverity[] = ["info", "warning", "critical"];
    if (!validSeverities.includes(body.severity as AnomalySeverity)) {
      return reply.status(400).send({
        error: "invalid_severity",
        message: `severity must be one of: ${validSeverities.join(", ")}`,
      });
    }

    const validCategories: AnomalyCategory[] = [
      "protocol_failure",
      "evidence_mismatch",
      "consensus_failure",
      "timeout",
      "rate_anomaly",
      "trust_violation",
    ];
    if (!validCategories.includes(body.category as AnomalyCategory)) {
      return reply.status(400).send({
        error: "invalid_category",
        message: `category must be one of: ${validCategories.join(", ")}`,
      });
    }

    const anomalyId = generateAnomalyId();
    const now = new Date().toISOString();

    const report: AnomalyReport = {
      anomalyId,
      severity: body.severity as AnomalySeverity,
      category: body.category as AnomalyCategory,
      description: body.description,
      targetAgentId: body.targetAgentId,
      jobId: body.jobId,
      evidence: body.evidence,
      resolved: false,
      createdAt: now,
      reporterId,
    };

    if (!keepReport(reply, report)) return reply;

    return { anomalyId, received: true };
  });

  /**
   * GET /api/anomaly/unresolved
   *
   * Query: ?severity=critical&category=protocol_failure&targetId=xxx
   *
   * Lists all unresolved anomalies, with optional filters.
   * Returns: { anomalies: AnomalyReport[] }
   */
  app.get("/api/anomaly/unresolved", async (req) => {
    const query = req.query as Record<string, string>;
    const { severity, category, targetId } = query;

    const results: AnomalyReport[] = [];

    for (const report of anomalyStore.values()) {
      if (report.resolved) continue;
      if (severity && report.severity !== severity) continue;
      if (category && report.category !== category) continue;
      if (targetId && report.targetAgentId !== targetId) continue;
      results.push(report);
    }

    // Newest first
    results.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    return { anomalies: results.map((r) => view(req, r)), count: results.length };
  });

  /**
   * GET /api/anomaly/by-agent/:agentId
   *
   * Returns anomalies where targetAgentId matches, plus a trust impact assessment.
   * Returns: { anomalies: AnomalyReport[], trustImpact: { anomalyCount, shouldDowngrade } }
   */
  app.get<{ Params: { agentId: string } }>(
    "/api/anomaly/by-agent/:agentId",
    async (req) => {
      const { agentId } = req.params;

      const anomalies: AnomalyReport[] = [];

      for (const report of anomalyStore.values()) {
        if (report.targetAgentId === agentId) {
          anomalies.push(report);
        }
      }

      // Newest first
      anomalies.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

      // Trust impact assessment
      const unresolvedCritical = anomalies.filter(
        (a) => !a.resolved && a.severity === "critical",
      ).length;
      const unresolvedWarning = anomalies.filter(
        (a) => !a.resolved && a.severity === "warning",
      ).length;

      const shouldDowngrade = unresolvedCritical >= 1 || unresolvedWarning >= 3;

      return {
        anomalies: anomalies.map((r) => view(req, r)),
        trustImpact: {
          anomalyCount: anomalies.length,
          unresolvedCount: anomalies.filter((a) => !a.resolved).length,
          unresolvedCritical,
          unresolvedWarning,
          shouldDowngrade,
        },
      };
    },
  );

  /**
   * POST /api/anomaly/:anomalyId/resolve
   *
   * Body: { resolution: string }
   *
   * Marks an anomaly as resolved with a resolution note.
   * Returns: { resolved: true }
   */
  app.post<{ Params: { anomalyId: string } }>(
    "/api/anomaly/:anomalyId/resolve",
    async (req, reply) => {
      // Guard static routes
      if (
        req.params.anomalyId === "report" ||
        req.params.anomalyId === "stats" ||
        req.params.anomalyId === "unresolved" ||
        req.params.anomalyId === "protocol-failure" ||
        req.params.anomalyId === "by-agent"
      ) {
        return reply.status(404).send({ error: "not_found" });
      }

      const { anomalyId } = req.params;
      const body = req.body as { resolution?: string };

      if (!body?.resolution) {
        return reply.status(400).send({
          error: "missing_required_fields",
          message: "resolution is required",
        });
      }

      // Those it doesn't concern get the answer of a report that doesn't exist; the agent it
      // accuses reads it but does not resolve it.
      const report = anomalyStore.get(anomalyId);
      if (!report || !concerns(req, report)) {
        return reply.status(404).send({ error: "not_found", anomalyId });
      }
      if (!mayResolve(req, report)) {
        return reply.status(403).send({ error: "not_reporter", message: `Anomaly ${anomalyId} is resolved by its reporter or the administrator.` });
      }

      if (report.resolved) {
        return reply.status(409).send({
          error: "already_resolved",
          message: `Anomaly ${anomalyId} is already resolved`,
          resolvedAt: report.resolvedAt,
        });
      }

      const now = new Date().toISOString();
      if (!keepReport(reply, { ...report, resolved: true, resolution: body.resolution, resolvedAt: now })) return reply;

      return { resolved: true, anomalyId, resolvedAt: now };
    },
  );

  /**
   * GET /api/anomaly/stats
   *
   * Returns aggregate anomaly statistics.
   * Returns: { total, unresolved, bySeverity, byCategory }
   */
  app.get("/api/anomaly/stats", async () => {
    const all = Array.from(anomalyStore.values());

    const bySeverity: Record<AnomalySeverity, number> = {
      info: 0,
      warning: 0,
      critical: 0,
    };

    const byCategory: Record<AnomalyCategory, number> = {
      protocol_failure: 0,
      evidence_mismatch: 0,
      consensus_failure: 0,
      timeout: 0,
      rate_anomaly: 0,
      trust_violation: 0,
    };

    let unresolved = 0;

    for (const report of all) {
      bySeverity[report.severity] = (bySeverity[report.severity] ?? 0) + 1;
      byCategory[report.category] = (byCategory[report.category] ?? 0) + 1;
      if (!report.resolved) unresolved++;
    }

    return {
      total: all.length,
      unresolved,
      resolved: all.length - unresolved,
      bySeverity,
      byCategory,
    };
  });

  /**
   * POST /api/anomaly/protocol-failure
   *
   * Body: { protocol, errorCode, errorMessage, involvedAgents, jobId?, recoveryAction? }
   *
   * Specialized endpoint for protocol-layer failures. Determines if auto-recovery
   * is possible and emits a structured anomaly report.
   * Returns: { anomalyId, autoRecovery: boolean }
   */
  app.post("/api/anomaly/protocol-failure", async (req, reply) => {
    const reporterId = admitReport(req, reply);
    if (!reporterId) return reply;
    const body = req.body as {
      protocol?: string;
      errorCode?: string;
      errorMessage?: string;
      involvedAgents?: string[];
      jobId?: string;
      recoveryAction?: string;
    };

    if (
      !body?.protocol ||
      !body.errorCode ||
      !body.errorMessage ||
      !body.involvedAgents
    ) {
      return reply.status(400).send({
        error: "missing_required_fields",
        message:
          "protocol, errorCode, errorMessage, and involvedAgents are required",
      });
    }

    if (!Array.isArray(body.involvedAgents) || !body.involvedAgents.every((a) => typeof a === "string")) {
      return reply.status(400).send({
        error: "invalid_involved_agents",
        message: "involvedAgents must be a list of agent ids",
      });
    }

    const validProtocols = [
      "evidence_submission",
      "escrow_release",
      "verification_consensus",
      "settlement",
    ];
    if (!validProtocols.includes(body.protocol)) {
      return reply.status(400).send({
        error: "invalid_protocol",
        message: `protocol must be one of: ${validProtocols.join(", ")}`,
      });
    }

    const validRecoveryActions: RecoveryAction[] = [
      "retry",
      "escalate",
      "rollback",
      "ignore",
    ];
    if (
      body.recoveryAction &&
      !validRecoveryActions.includes(body.recoveryAction as RecoveryAction)
    ) {
      return reply.status(400).send({
        error: "invalid_recovery_action",
        message: `recoveryAction must be one of: ${validRecoveryActions.join(", ")}`,
      });
    }

    const autoRecovery = canAutoRecover(
      body.protocol,
      body.recoveryAction as RecoveryAction | undefined,
    );

    // Protocol failures are always at least "warning" severity;
    // settlement and verification consensus failures are "critical"
    const severity: AnomalySeverity =
      body.protocol === "settlement" ||
      body.protocol === "verification_consensus"
        ? "critical"
        : "warning";

    const anomalyId = generateAnomalyId();
    const now = new Date().toISOString();

    const description = `Protocol failure in ${body.protocol}: [${body.errorCode}] ${body.errorMessage}`;

    const report: AnomalyReport = {
      anomalyId,
      severity,
      category: "protocol_failure",
      description,
      targetAgentId: body.involvedAgents[0],
      jobId: body.jobId,
      resolved: false,
      createdAt: now,
      reporterId,
      protocolFailureDetails: {
        protocol: body.protocol,
        errorCode: body.errorCode,
        errorMessage: body.errorMessage,
        involvedAgents: body.involvedAgents,
        recoveryAction: body.recoveryAction as RecoveryAction | undefined,
        autoRecovery,
      },
    };

    if (!keepReport(reply, report)) return reply;

    return { anomalyId, autoRecovery, severity, createdAt: now };
  });
}
