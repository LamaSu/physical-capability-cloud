/**
 * PipelineTelemetryService — tracks pipeline execution lifecycle events.
 *
 * Every stage of a physical capability job (discovery → quote → negotiation →
 * contract → escrow → execution → evidence → verification → settlement → delivery)
 * emits a structured TelemetryEvent. Events are stored in a per-job ring buffer
 * and published to StreamHub for live SSE streaming.
 */

import { randomBytes } from "node:crypto";
import { streamHub } from "./sse/stream-hub.js";
import { Sentry } from "./sentry.js";
import { trace } from "@opentelemetry/api";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PipelinePhase =
  | "discovery"
  | "quote_request"
  | "quote_response"
  | "negotiation"
  | "contract_build"
  | "escrow_fund"
  | "job_submit"
  | "job_accepted"
  | "job_started"
  | "evidence_capture"
  | "evidence_encrypt"
  | "evidence_archive"
  | "verification_request"
  | "verification_result"
  | "settlement_claim"
  | "settlement_complete"
  | "delivery_dispatch"
  | "delivery_pickup"
  | "delivery_complete"
  | "operator_register"
  | "operator_verify"
  | "dht_query";

export type TelemetryStatus = "started" | "completed" | "failed" | "skipped";

export interface TelemetryEvent {
  id: string;
  jobId: string;
  timestamp: string;
  phase: PipelinePhase;
  status: TelemetryStatus;
  duration_ms?: number;
  metadata: Record<string, unknown>;
  level: "info" | "warn" | "error" | "debug";
  source: string;
}

export interface ActiveJobSummary {
  jobId: string;
  currentPhase: PipelinePhase;
  startedAt: string;
  eventCount: number;
  lastUpdated: string;
}

export interface TelemetryStats {
  totalJobs: number;
  activeJobs: number;
  avgDuration_ms: number;
  successRate: number;
  totalEvents: number;
  byPhase: Record<PipelinePhase, { total: number; failed: number }>;
  /** Events per minute: the kept events of the last ten minutes by the clock, averaged over the minutes that have any. */
  eventsPerMinute: number;
  /** Jobs whose oldest events were dropped at the per-job limit; their counts and rate cover only the kept events. */
  cutOffJobs: string[];
}

/** The window of eventsPerMinute, in minutes. */
export const RATE_WINDOW_MINUTES = 10;

/**
 * The pipeline statistics over the given timelines. Every statistics answer (all jobs, or
 * only the jobs a caller may read) is computed here, so both use one window and one count.
 */
export function statsOverTimelines(
  timelines: Iterable<{ jobId: string; events: readonly TelemetryEvent[]; cutOff: boolean }>,
  nowMs: number = Date.now(),
): TelemetryStats {
  const byPhase = Object.fromEntries(PIPELINE_PHASES.map((p) => [p, { total: 0, failed: 0 }])) as TelemetryStats["byPhase"];
  let totalJobs = 0, activeJobs = 0, totalDuration = 0, durationCount = 0, successCount = 0, completedOrFailed = 0, totalEvents = 0;
  const now = Math.floor(nowMs / 60_000);
  const buckets = new Map<number, number>();
  const cutOffJobs: string[] = [];
  for (const { jobId, events: evts, cutOff } of timelines) {
    if (evts.length === 0) continue;
    totalJobs++;
    totalEvents += evts.length;
    if (cutOff) cutOffJobs.push(jobId);
    const last = evts[evts.length - 1]!;
    if (last.status === "started") activeJobs++;
    if (last.status === "completed") { successCount++; completedOrFailed++; }
    if (last.status === "failed") completedOrFailed++;
    for (const evt of evts) {
      if (byPhase[evt.phase]) {
        byPhase[evt.phase].total++;
        if (evt.status === "failed") byPhase[evt.phase].failed++;
      }
      if (evt.duration_ms !== undefined) { totalDuration += evt.duration_ms; durationCount++; }
      const minute = Math.floor(Date.parse(evt.timestamp) / 60_000);
      if (Number.isFinite(minute) && now - minute >= 0 && now - minute < RATE_WINDOW_MINUTES) buckets.set(minute, (buckets.get(minute) ?? 0) + 1);
    }
  }
  const filled = [...buckets.values()];
  return {
    totalJobs,
    activeJobs,
    avgDuration_ms: durationCount > 0 ? totalDuration / durationCount : 0,
    successRate: completedOrFailed > 0 ? successCount / completedOrFailed : 0,
    totalEvents,
    byPhase,
    eventsPerMinute: filled.length > 0 ? filled.reduce((a, b) => a + b, 0) / filled.length : 0,
    cutOffJobs,
  };
}

// ---------------------------------------------------------------------------
// Phase ordering for pipeline visualizer
// ---------------------------------------------------------------------------

export const PIPELINE_PHASES: PipelinePhase[] = [
  "discovery",
  "quote_request",
  "quote_response",
  "negotiation",
  "contract_build",
  "escrow_fund",
  "job_submit",
  "job_accepted",
  "job_started",
  "evidence_capture",
  "evidence_encrypt",
  "evidence_archive",
  "verification_request",
  "verification_result",
  "settlement_claim",
  "settlement_complete",
  "delivery_dispatch",
  "delivery_pickup",
  "delivery_complete",
  "operator_register",
  "operator_verify",
  "dht_query",
];

// ---------------------------------------------------------------------------
// Ring buffer helper
// ---------------------------------------------------------------------------

const MAX_EVENTS_PER_JOB = 500;
const MAX_JOBS = 200;

function makeId(): string {
  return randomBytes(6).toString("hex");
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class PipelineTelemetryService {
  /** jobId → ordered list of events (newest last) */
  private events = new Map<string, TelemetryEvent[]>();
  /** Track insertion order for eviction */
  private jobOrder: string[] = [];
  /** Jobs whose oldest events were dropped at MAX_EVENTS_PER_JOB */
  private cutOff = new Set<string>();

  // ── Public API ────────────────────────────────────────────────────────────

  emit(
    jobId: string,
    phase: PipelinePhase,
    status: TelemetryStatus,
    options: {
      duration_ms?: number;
      metadata?: Record<string, unknown>;
      level?: TelemetryEvent["level"];
      source?: string;
    } = {},
  ): TelemetryEvent {
    const event: TelemetryEvent = {
      id: makeId(),
      jobId,
      timestamp: new Date().toISOString(),
      phase,
      status,
      duration_ms: options.duration_ms,
      metadata: options.metadata ?? {},
      level: options.level ?? (status === "failed" ? "error" : "info"),
      source: options.source ?? "gateway",
    };

    // Store in per-job buffer
    this._addEvent(jobId, event);

    // Publish to StreamHub so SSE clients receive it live
    streamHub.publish(
      [
        { type: "job", id: jobId },
        { type: "global", id: "*" },
      ],
      {
        id: event.id,
        type: "telemetry_event",
        timestamp: event.timestamp,
        topic: { type: "job", id: jobId },
        payload: event,
      },
    );

    // Add a Sentry breadcrumb for every telemetry event so the trace waterfall
    // in Sentry shows the pipeline phase progression alongside spans.
    Sentry.addBreadcrumb({
      category: "pcc.pipeline",
      message: `[${jobId}] ${phase} → ${status}`,
      level: event.level === "error" ? "error" : event.level === "warn" ? "warning" : "info",
      data: {
        jobId,
        phase,
        status,
        duration_ms: event.duration_ms,
        source: event.source,
      },
      timestamp: new Date(event.timestamp).getTime() / 1000,
    });

    // Attach this pipeline event to whatever OTel span is currently active.
    // Zero new spans — this just adds a named event to the enclosing facade or A2A span.
    const activeSpan = trace.getActiveSpan();
    if (activeSpan) {
      activeSpan.addEvent(`pipeline.${phase}`, {
        "pipeline.status": status,
        "pipeline.job_id": jobId,
        "pipeline.duration_ms": event.duration_ms ?? 0,
        "pipeline.source": event.source,
      });
    }

    return event;
  }

  getTimeline(jobId: string): TelemetryEvent[] {
    return this.events.get(jobId) ?? [];
  }

  getActiveJobs(): ActiveJobSummary[] {
    const summaries: ActiveJobSummary[] = [];

    for (const [jobId, evts] of this.events.entries()) {
      if (evts.length === 0) continue;
      const last = evts[evts.length - 1];
      // Consider "active" if the last event is started or was recent (within 1 hour)
      const lastMs = new Date(last.timestamp).getTime();
      const isRecent = Date.now() - lastMs < 60 * 60 * 1000;
      const isStarted = last.status === "started";
      if (isStarted || isRecent) {
        summaries.push({
          jobId,
          currentPhase: last.phase,
          startedAt: evts[0].timestamp,
          eventCount: evts.length,
          lastUpdated: last.timestamp,
        });
      }
    }

    return summaries.sort(
      (a, b) => new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime(),
    );
  }

  getAllJobIds(): string[] {
    return [...this.events.keys()];
  }

  /** Whether the job's oldest events were dropped at the per-job limit. */
  isCutOff(jobId: string): boolean {
    return this.cutOff.has(jobId);
  }

  /** The statistics over the given jobs (all kept jobs when none are given). */
  getStats(jobIds: readonly string[] = this.getAllJobIds()): TelemetryStats {
    return statsOverTimelines(jobIds.map((jobId) => ({ jobId, events: this.getTimeline(jobId), cutOff: this.cutOff.has(jobId) })));
  }

  // ── Private ────────────────────────────────────────────────────────────

  private _addEvent(jobId: string, event: TelemetryEvent): void {
    let buf = this.events.get(jobId);
    if (!buf) {
      // Evict oldest job if at capacity
      if (this.events.size >= MAX_JOBS && this.jobOrder.length > 0) {
        const oldest = this.jobOrder.shift()!;
        this.events.delete(oldest);
        this.cutOff.delete(oldest);
      }
      buf = [];
      this.events.set(jobId, buf);
      this.jobOrder.push(jobId);
    }

    buf.push(event);
    if (buf.length > MAX_EVENTS_PER_JOB) {
      buf.shift();
      this.cutOff.add(jobId);
    }
  }
}

/** Singleton shared across the gateway process */
export const pipelineTelemetry = new PipelineTelemetryService();
