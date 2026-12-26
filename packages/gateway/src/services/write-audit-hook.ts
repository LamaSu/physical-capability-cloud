/**
 * Gateway-wide write audit: an onResponse hook that logs every POST, PUT, PATCH
 * and DELETE that matched a route to the audit log, so each state-changing call
 * is captured without per-route boilerplate. Individual routes may also log
 * richer events.
 *
 * What a row holds: the route's pattern (never the raw URL or its query text),
 * the status, the duration, and, except on routes that omit the client, the IP
 * and a program name cut to USER_AGENT_MAX characters. A call that matched no
 * route writes nothing. For a request that targets the public telemetry sink the
 * IP and User-Agent are never kept (services/telemetry-privacy.ts).
 *
 * Age: when PCC_WRITE_AUDIT_MAX_AGE_DAYS is set, a job started with the server
 * (startWriteAuditRetention) deletes this hook's rows (event type "http.write") older
 * than that many days, at the start and once an hour, among them the rows of wallet
 * set-up calls (action "wallet_ceremony"). Rows that other services write are not
 * touched. Each pass writes one log line: how many rows went and how old the oldest
 * kept row is. With the setting absent no row is deleted, and one line at the start
 * says so. Between two batches the job gives way to other work; a pass still running
 * when the next hour comes is not joined by a second; a failed pass writes one log
 * line with its reason, and the next hour tries again.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { isTelemetrySinkRequest, isWalletRequest } from "./telemetry-privacy.js";
import { memoryBound } from "../config/memory-bounds.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** The audit omits this route's client IP and user agent. */
    auditOmitsClient?: boolean;
  }
}

const USER_AGENT_MAX = 200;
const RETENTION_INTERVAL_MS = 3_600_000;
const RETENTION_BATCH = 5_000;
const DAY_MS = 86_400_000;

interface RawSqlite {
  prepare(sql: string): { run(...args: unknown[]): { changes?: number }; get(...args: unknown[]): unknown };
}

/** The configured age in days, or null when none is set. A malformed value is refused by name. */
export function writeAuditMaxAgeDays(env: NodeJS.ProcessEnv = process.env): number | null {
  return memoryBound("writeAuditMaxAgeDays", env);
}

/** Deletes this hook's rows older than `maxAgeDays`, in batches. Returns how many went. */
async function auditHandle(handle?: RawSqlite): Promise<RawSqlite> {
  const sqlite = handle ?? ((await import("../db.js")).getStore().db as unknown as { $client?: RawSqlite }).$client;
  if (!sqlite) throw new Error("write audit age job: the store has no SQLite handle");
  return sqlite;
}

/** The time of the oldest row of this hook that is kept, or null when none is. */
function oldestKeptWriteAudit(sqlite: RawSqlite): string | null {
  const row = sqlite.prepare("SELECT MIN(timestamp) AS oldest FROM audit_log WHERE event_type = 'http.write'").get() as
    | { oldest: string | null }
    | undefined;
  return row?.oldest ?? null;
}

export async function pruneWriteAudit(maxAgeDays: number, now = Date.now(), handle?: RawSqlite): Promise<number> {
  const sqlite = await auditHandle(handle);
  const cutoff = new Date(now - maxAgeDays * DAY_MS).toISOString();
  const stmt = sqlite.prepare(
    "DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE event_type = 'http.write' AND timestamp < ? LIMIT ?)",
  );
  let total = 0;
  for (;;) {
    const changes = stmt.run(cutoff, RETENTION_BATCH).changes ?? 0;
    total += changes;
    if (changes < RETENTION_BATCH) return total;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * One pass of the age job: skipped while an earlier pass runs; a failure writes one log
 * line with its reason. `handle` lets a test give a stand-in database.
 */
let passRunning = false;
export async function runWriteAuditPass(maxAgeDays: number, handle?: RawSqlite): Promise<void> {
  if (passRunning) return;
  passRunning = true;
  try {
    const now = Date.now();
    const deleted = await pruneWriteAudit(maxAgeDays, now, handle);
    const oldest = oldestKeptWriteAudit(await auditHandle(handle));
    const age = oldest === null ? "no row is kept" : `the oldest kept row is ${Math.floor((now - Date.parse(oldest)) / DAY_MS)} days old`;
    console.info(`[audit] Write audit age job: ${deleted} rows deleted, ${age}.`);
  } catch (err) {
    console.error(`[audit] write audit age job failed: ${(err as Error).message}`);
  } finally {
    passRunning = false;
  }
}

let retentionStarted = false;
let retentionTimer: ReturnType<typeof setInterval> | null = null;
function ensureRetentionJob(): void {
  if (retentionStarted) return;
  retentionStarted = true;
  let days: number | null;
  try {
    days = writeAuditMaxAgeDays();
  } catch (err) {
    console.error(`[audit] ${(err as Error).message} No write-audit row is deleted.`);
    return;
  }
  if (days === null) {
    console.info("[audit] PCC_WRITE_AUDIT_MAX_AGE_DAYS is not set, so no write-audit row is deleted.");
    return;
  }
  const maxAgeDays = days;
  const run = () => { void runWriteAuditPass(maxAgeDays); };
  run();
  retentionTimer = setInterval(run, RETENTION_INTERVAL_MS);
  retentionTimer.unref();
}

/** Starts the age job with the server; an audited call before it starts it too. Runs once per process. */
export function startWriteAuditRetention(): void {
  ensureRetentionJob();
}

/** Test-only: stop the age job so the next audited call starts it again. */
export function __stopWriteAuditRetention(): void {
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = null;
  retentionStarted = false;
}

export async function writeAuditHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const method = request.method;
  if (method !== "POST" && method !== "PUT" && method !== "DELETE" && method !== "PATCH") return;
  // Only calls that matched a route are recorded.
  const routeUrl = request.routeOptions?.url || undefined;
  if (routeUrl === undefined) return;
  ensureRetentionJob();

  if (isWalletRequest(request.url)) {
    try {
      const { auditService: audit } = await import("./audit-service.js");
      audit.log({
        eventType: "http.write",
        action: "wallet_ceremony",
        metadata: {
          route: routeUrl,
          outcome: reply.statusCode < 400 ? "success" : reply.statusCode < 500 ? "refused" : "error",
          count: 1,
        },
      });
    } catch { /* Audit failures must never affect request handling. */ }
    return;
  }

  const actor = (request as any).operatorId ?? (request as any).apiKeyId ?? (
    request.headers.authorization ? "authenticated" : "anonymous"
  );
  const omitClient = request.routeOptions?.config?.auditOmitsClient === true || isTelemetrySinkRequest(request.url);

  try {
    const { auditService: audit } = await import("./audit-service.js");
    audit.log({
      eventType: "http.write",
      actor,
      resourceType: "http",
      action: method.toLowerCase(),
      metadata: {
        method,
        url: routeUrl,
        statusCode: reply.statusCode,
        duration_ms: Math.round(reply.elapsedTime ?? 0),
      },
      ip: omitClient ? undefined : request.ip,
      userAgent: omitClient ? undefined : request.headers["user-agent"]?.slice(0, USER_AGENT_MAX),
    });
  } catch {
    // Audit failures must never affect request handling
  }
}
