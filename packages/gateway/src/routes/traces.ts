/**
 * Trace API Routes
 *
 * GET  /api/traces              → recent traces (up to last 50)
 * GET  /api/traces/:traceId     → single trace with full span tree
 * GET  /api/traces/stream       → SSE live trace updates
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { traceCollector } from "../trace-collector.js";
import type { Trace } from "../trace-collector.js";
import { endAfterLifetime, sendStreamRefusal, STREAM_RETRY_MS, takeStreamSlot } from "../sse/stream-slots.js";
import { recordReaderOf, type RecordReader } from "../auth/job-machine-gate.js";

/**
 * A trace is shown to the admin, and to a caller who may read a job one of its spans names
 * (the "job.id" attribute) by the job read rule. A trace that names no job is the admin's.
 */
function mayReadTrace(reader: RecordReader, trace: Trace): boolean {
  if (reader.admin) return true;
  const spans = [trace.rootSpan, ...trace.spans];
  return spans.some((span) => {
    const jobId = span?.attributes?.["job.id"];
    return typeof jobId === "string" && jobId !== "" && reader.mayReadJob(jobId);
  });
}

// Active SSE clients for the live trace stream, each with what it may read.
const traceStreamClients = new Map<FastifyReply, RecordReader>();

// Subscribe to the trace collector and fan-out to SSE clients
traceCollector.subscribe((trace: Trace) => {
  if (traceStreamClients.size === 0) return;
  const payload = `event: trace_update\ndata: ${JSON.stringify(trace)}\n\n`;
  for (const [client, reader] of traceStreamClients) {
    try {
      if (mayReadTrace(reader, trace)) client.raw.write(payload);
    } catch {
      traceStreamClients.delete(client);
    }
  }
});

export async function traceRoutes(app: FastifyInstance) {
  // ── GET /api/traces ─────────────────────────────────────────────────────

  app.get<{ Querystring: { limit?: string } }>("/api/traces", async (req) => {
    const limit = parseInt((req.query as Record<string, string>).limit ?? "50", 10);
    const reader = recordReaderOf(req);
    const traces = traceCollector.getRecentTraces(limit).filter((trace) => mayReadTrace(reader, trace));
    return { traces, total: traces.length };
  });

  // ── GET /api/traces/stream (SSE) ─────────────────────────────────────────
  // NOTE: This route must come BEFORE /api/traces/:traceId so Fastify matches
  // the literal "stream" segment before treating it as a traceId param.

  app.get("/api/traces/stream", async (req, reply) => {
    // SSE connection limit (HIGH-06 fix)
    const refusal = takeStreamSlot(req, reply);
    if (refusal) return sendStreamRefusal(reply, refusal);

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    // The page connects again by itself after the stream's lifetime (sse/stream-slots.ts).
    reply.raw.write(`retry: ${STREAM_RETRY_MS}\n\n`);
    const lifetime = endAfterLifetime(reply.raw);

    // Send recent traces on connect. The stream keeps this reader, so it asks again for each job.
    const reader = recordReaderOf(req, { rememberJobs: false });
    const recent = traceCollector.getRecentTraces(20).filter((trace) => mayReadTrace(reader, trace));
    for (const trace of recent) {
      reply.raw.write(`event: trace_update\ndata: ${JSON.stringify(trace)}\n\n`);
    }

    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ type: "connected" })}\n\n`);

    traceStreamClients.set(reply, reader);

    // Heartbeat
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
        traceStreamClients.delete(reply);
      }
    }, 15_000);

    req.raw.on("close", () => {
      clearTimeout(lifetime);
      clearInterval(heartbeat);
      traceStreamClients.delete(reply);
    });

    // Held until the client leaves or the stream's lifetime ends.
    await new Promise<void>((resolve) => req.raw.on("close", () => resolve()));
  });

  // ── GET /api/traces/:traceId ─────────────────────────────────────────────

  app.get<{ Params: { traceId: string } }>("/api/traces/:traceId", async (req, reply) => {
    const { traceId } = req.params;
    const found = traceCollector.getTrace(traceId);
    const trace = found && mayReadTrace(recordReaderOf(req), found) ? found : undefined;
    if (!trace) {
      return reply.code(404).send({ error: "trace_not_found", traceId });
    }
    return { trace };
  });
}
