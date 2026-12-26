/**
 * Visualizer SSE proxy + replay endpoint.
 *
 * Provides the administrator's fan-out of the global StreamHub topic, scoped
 * to the lifecycle events that drive the substrate visualizer at
 * /visualizer.html.
 *
 * Two surfaces:
 *
 *   GET /api/visualizer/events
 *     Server-Sent Events stream. Each event is a JSON line with shape:
 *       { id, type, ts, topic, payload }
 *     Sends a snapshot of the last 200 events on connect, then live.
 *     Optional ?since=<ISO timestamp> filters the snapshot.
 *
 *   GET /api/visualizer/events.json
 *     One-shot snapshot of the last N events (default 600) as JSON array.
 *     Used to generate the offline fixtures file at
 *     apps/dashboard/public/visualizer-test-fixtures.json.
 *
 * Who may read: the administrator only (auth/admin-caller.ts). The global topic
 * mirrors every job's events, and these carry no per-record read rule here, so
 * the stream and the snapshot belong to the administrator; anybody else gets a
 * named 403 and /visualizer.html falls back to its offline fixtures. A stream
 * takes a place per address and in the total (sse/stream-slots.ts) and ends
 * after its lifetime; the client reconnects.
 *
 * Why a replay window: the demo must survive a brief network drop and
 * support "rewind to a wow moment" via ?since=<ISO>. StreamHub already
 * has a 500-event replay buffer; we expose it.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { streamHub, type StreamEvent } from "../sse/stream-hub.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { endAfterLifetime, sendStreamRefusal, STREAM_RETRY_MS, takeStreamSlot } from "../sse/stream-slots.js";

const ADMIN_ONLY = {
  error: "admin_required",
  message: "The visualizer events are the administrator's: send an admin key.",
} as const;

// Event types the visualizer cares about. Other event types pass
// through but are tagged in the payload for the renderer to ignore.
const VISIBLE_EVENT_TYPES = new Set<string>([
  // Lifecycle
  "connected",
  "kernel_registered",
  "kernel_heartbeat",
  "device_registered",
  "device_status",
  "capability_announced",
  // Discovery + quoting
  "capability_discovered",
  "quote_requested",
  "quote_returned",
  "negotiation_session_created",
  "negotiation_session_committed",
  // Escrow + funding
  "escrow_created",
  "escrow_funded",
  "escrow_released",
  "escrow_disputed",
  // Jobs
  "job_submitted",
  "job_started",
  "job_progress",
  "job_completed",
  "job_failed",
  "protocol_run_start",
  "protocol_step_complete",
  "protocol_run_complete",
  // Evidence + attestation
  "evidence_captured",
  "evidence",
  "milestone",
  "attestation_submitted",
  "drift_alert",
  "sensor_anomaly",
  // Sensor (heavy — sampled by visualizer)
  "sensor_reading",
  // Batch + log (passthrough but tagged)
  "batch_event",
  "process_log",
  "agent_message",
]);

interface VisualizerEvent {
  id: string;
  type: string;
  ts: string;
  topic: { type: string; id: string };
  payload: unknown;
}

function sanitize(event: StreamEvent): VisualizerEvent {
  // Strip any field that could leak sensitive data. The visualizer
  // only ever reads: type, topic, and a small set of payload keys.
  const payload = event.payload as Record<string, unknown> | null | undefined;
  const safePayload: Record<string, unknown> = {};
  if (payload && typeof payload === "object") {
    // Allowlist payload keys we surface to the visualizer.
    const ALLOW = new Set([
      "kernelId", "deviceId", "jobId", "batchId", "runId",
      "capabilityId", "capabilityType", "type", "status", "progress",
      "phase", "step", "stepIndex", "totalSteps",
      "channel", "metric", "value", "severity",
      "amount", "currency", "milestoneCount", "releasedCount",
      "from", "to", "label", "tier", "assuranceTier",
      "evidenceBundleId", "bundleHash",
    ]);
    for (const k of Object.keys(payload)) {
      if (ALLOW.has(k)) safePayload[k] = payload[k];
    }
  }

  return {
    id: event.id,
    type: event.type,
    ts: event.timestamp,
    topic: event.topic ? { type: event.topic.type, id: event.topic.id } : { type: "global", id: "*" },
    payload: safePayload,
  };
}

function snapshotEvents(sinceISO?: string, limit = 200): VisualizerEvent[] {
  // Peek into the StreamHub's global replay buffer. We use the
  // private-ish field via a small adapter to avoid changing
  // stream-hub.ts public API.
  const hub = streamHub as unknown as {
    replayBuffers: Map<string, StreamEvent[]>;
  };
  const globalBuf = hub.replayBuffers.get("global:*") ?? [];

  let events = globalBuf.slice();
  if (sinceISO) {
    const sinceMs = Date.parse(sinceISO);
    if (!Number.isNaN(sinceMs)) {
      events = events.filter((e) => Date.parse(e.timestamp) >= sinceMs);
    }
  }

  // Cap and sanitize.
  if (events.length > limit) {
    events = events.slice(-limit);
  }
  return events
    .filter((e) => VISIBLE_EVENT_TYPES.has(e.type) || e.type === "connected")
    .map(sanitize);
}

// Track open clients so we can broadcast without re-subscribing
// the hub for every connection.
const clients = new Set<FastifyReply>();

function writeSSE(reply: FastifyReply, event: VisualizerEvent): void {
  try {
    reply.raw.write(`event: ${event.type}\n`);
    reply.raw.write(`id: ${event.id}\n`);
    reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
  } catch {
    clients.delete(reply);
  }
}

let hubSubscribed = false;
function ensureHubSubscription(): void {
  if (hubSubscribed) return;
  hubSubscribed = true;
  streamHub.subscribe(
    [{ type: "global", id: "*" }],
    (event: StreamEvent) => {
      if (!VISIBLE_EVENT_TYPES.has(event.type)) return;
      const sanitized = sanitize(event);
      for (const c of clients) writeSSE(c, sanitized);
    },
  );
}

export async function visualizerEvents(app: FastifyInstance): Promise<void> {
  ensureHubSubscription();

  app.get("/api/visualizer/events", async (req: FastifyRequest, reply) => {
    if (!isAdminCaller(req)) return reply.status(403).send(ADMIN_ONLY);
    const { since } = (req.query ?? {}) as { since?: string };
    const refusal = takeStreamSlot(req, reply);
    if (refusal) return sendStreamRefusal(reply, refusal);

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // disable nginx buffering
    });

    // Send a hello so the client knows the stream is alive even
    // before any real events arrive.
    reply.raw.write(`retry: ${STREAM_RETRY_MS}\n\n`);
    reply.raw.write(`: visualizer stream\n\n`);
    reply.raw.write(`event: hello\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);

    // Snapshot — last 200 events filtered by ?since.
    const snapshot = snapshotEvents(since, 200);
    for (const ev of snapshot) writeSSE(reply, ev);

    clients.add(reply);
    const lifetime = endAfterLifetime(reply.raw);

    // Keep-alive comments so intermediaries don't close idle SSE.
    const ka = setInterval(() => {
      try { reply.raw.write(`: ka\n\n`); } catch { clearInterval(ka); clients.delete(reply); }
    }, 15_000);

    req.raw.on("close", () => {
      clearInterval(ka);
      clearTimeout(lifetime);
      clients.delete(reply);
    });

    // Held until the client leaves or the stream's lifetime ends.
    await new Promise<void>((resolve) => req.raw.on("close", () => resolve()));
  });

  app.get("/api/visualizer/events.json", async (req: FastifyRequest, reply) => {
    if (!isAdminCaller(req)) return reply.status(403).send(ADMIN_ONLY);
    const { since, limit } = (req.query ?? {}) as { since?: string; limit?: string };
    const n = Math.max(1, Math.min(2000, Number.parseInt(limit ?? "600", 10) || 600));
    const events = snapshotEvents(since, n);
    reply.header("Cache-Control", "no-cache");
    return { events, count: events.length, capturedAt: new Date().toISOString() };
  });
}
