import { isFeatureEnabled, featurePaused } from "../services/feature-switches.js";
/**
 * Commentary Streaming Route — POST /api/commentary/stream
 *
 * Returns a text/event-stream where each event is a JSON-encoded
 * CommentaryChunk emitted by the narrator. The route is POST so callers can
 * pass optional body fields (windowMs, since) without URL bloat; the
 * EventSource API forces GET, so the dashboard uses fetch() + a ReadableStream
 * reader instead (see apps/dashboard/public/commentary.html).
 *
 * Auth: protected by the global apiGate. The stream carries only the events
 * the caller may read: the record rule of the telemetry and sensor streams
 * (jobRecordFilterOf), fixed when the stream opens; no credential is 401, an
 * unproven one 403. The model is the server's own; a `model` field is
 * ignored. A window is at least 1500 ms. Each caller holds at most
 * COMMENTARY_STREAMS_PER_CALLER streams, the process COMMENTARY_STREAMS_TOTAL.
 * Missing ANTHROPIC_API_KEY does NOT 5xx — the session emits a friendly
 * `needs_api_key` chunk and continues to surface the caller's events.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  COMMENTARY_MIN_WINDOW_MS,
  COMMENTARY_MODEL,
  startCommentarySession,
  type CommentaryChunk,
  type CommentaryTopic,
} from "../services/commentary-narrator.js";
import { jobRecordFilterOf, refuseJobRead } from "../readmodels/job-read-gate.js";
import { paidCallCallerOf } from "../services/paid-call-budget.js";
import { endAfterLifetime } from "../sse/stream-slots.js";

interface CommentaryBody {
  topic?: string;
  windowMs?: number;
  since?: string;
  historyWindows?: number;
}

interface CommentaryQuery {
  topic?: string;
  windowMs?: string;
  since?: string;
  historyWindows?: string;
}

/** Open commentary streams one caller may hold. */
export const COMMENTARY_STREAMS_PER_CALLER = 2;
/** Open commentary streams in this process: the per-address limit of the topic streams. */
export const COMMENTARY_STREAMS_TOTAL = 20;

const openStreams = new Map<string, number>();
let openStreamsTotal = 0;

/** Test hook: forgets every open stream count. */
export function __resetCommentaryStreamsForTest(): void {
  openStreams.clear();
  openStreamsTotal = 0;
}

const ALLOWED_TOPICS: ReadonlySet<CommentaryTopic> = new Set([
  "jobs",
  "escrows",
  "attestations",
  "all",
]);

function coerceTopic(raw: string | undefined): CommentaryTopic {
  if (!raw) return "all";
  const lower = raw.toLowerCase();
  return ALLOWED_TOPICS.has(lower as CommentaryTopic)
    ? (lower as CommentaryTopic)
    : "all";
}

function coerceWindowMs(raw: number | string | undefined): number {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return COMMENTARY_MIN_WINDOW_MS;
  return Math.min(Math.max(Math.floor(n), COMMENTARY_MIN_WINDOW_MS), 15_000);
}

function coerceHistory(raw: number | string | undefined): number {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return 6;
  return Math.min(Math.max(Math.floor(n), 1), 30);
}

function writeSseChunk(reply: FastifyReply, chunk: CommentaryChunk): boolean {
  try {
    const data = JSON.stringify(chunk);
    reply.raw.write(`event: ${chunk.type}\ndata: ${data}\n\n`);
    return true;
  } catch {
    return false;
  }
}

async function handleStream(req: FastifyRequest, reply: FastifyReply) {
  if (!isFeatureEnabled("commentary")) return reply.code(409).send(featurePaused("commentary"));
  const body = (req.body ?? {}) as CommentaryBody;
  const query = (req.query ?? {}) as CommentaryQuery;

  const topic = coerceTopic(body.topic ?? query.topic);
  const windowMs = coerceWindowMs(body.windowMs ?? query.windowMs);
  const historyWindows = coerceHistory(body.historyWindows ?? query.historyWindows);
  const since = body.since ?? query.since;

  // Which events this caller may hear is fixed before the stream opens.
  const filter = jobRecordFilterOf(req);
  if (!filter.ok) return refuseJobRead(reply, filter);

  const caller = paidCallCallerOf(req);
  const held = openStreams.get(caller) ?? 0;
  if (held >= COMMENTARY_STREAMS_PER_CALLER || openStreamsTotal >= COMMENTARY_STREAMS_TOTAL) {
    return reply.code(429).send({
      error: "too_many_streams",
      message: held >= COMMENTARY_STREAMS_PER_CALLER
        ? `Close one of your ${COMMENTARY_STREAMS_PER_CALLER} open commentary streams first.`
        : "Live commentary is at its stream limit right now. Try again shortly.",
    });
  }
  openStreams.set(caller, held + 1);
  openStreamsTotal++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    openStreamsTotal--;
    const now = (openStreams.get(caller) ?? 1) - 1;
    if (now <= 0) openStreams.delete(caller);
    else openStreams.set(caller, now);
  };

  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  // The stream ends after the lifetime every other stream has; the client asks again.
  const lifetime = endAfterLifetime(reply.raw);
  reply.raw.once("close", () => clearTimeout(lifetime));

  // First handshake chunk so the client knows the route is wired
  reply.raw.write(
    `event: connected\ndata: ${JSON.stringify({
      ts: new Date().toISOString(),
      topic,
      windowMs,
      historyWindows,
    })}\n\n`,
  );

  const session = startCommentarySession(
    { topic, windowMs, historyWindows, keep: filter.keep, caller, ...(since ? { since } as any : {}) },
    (chunk) => {
      const ok = writeSseChunk(reply, chunk);
      if (!ok) session.stop();
    },
  );

  // The response's close is the connection's end; the request's close fires once its body is read.
  reply.raw.on("close", () => {
    session.stop();
    release();
    try { reply.raw.end(); } catch { /* ignore */ }
  });

  // Hold the connection open until the session ends
  await session.done;
  release();
  try { reply.raw.end(); } catch { /* ignore */ }
}

export async function commentaryRoutes(app: FastifyInstance) {
  // POST is canonical (body-based config)
  app.post("/api/commentary/stream", handleStream);
  // GET is convenience (query-based config — lets EventSource work directly in dev)
  app.get("/api/commentary/stream", handleStream);

  // Liveness probe for the route — useful for the dashboard "live indicator"
  app.get("/api/commentary/status", async () => {
    const hasKey = !!process.env.ANTHROPIC_API_KEY;
    return {
      route: "/api/commentary/stream",
      anthropic_configured: hasKey,
      default_model: COMMENTARY_MODEL,
      default_window_ms: COMMENTARY_MIN_WINDOW_MS,
      supported_topics: ["jobs", "escrows", "attestations", "all"],
    };
  });
}
