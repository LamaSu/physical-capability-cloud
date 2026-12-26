import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { streamHub, type StreamEvent } from "./stream-hub.js";
import { isDevelopmentOrigin } from "../middleware/security-hardening.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { resolveSSEAuth } from "./sse-auth.js";
import { endAfterLifetime, sendStreamRefusal, STREAM_RETRY_MS, streamPersonOf, takeStreamSlot } from "./stream-slots.js";

// A broadcast carries no job, so it has no per-record read rule: it reaches only
// the administrator's connections. Every other connection gets the connected
// event and heartbeats.
const clients = new Set<FastifyReply>();

// Streams answer the site's origin; the local development origins only in
// development or test mode.
const ALLOWED_SSE_ORIGINS = { has: (origin: string) => origin === "https://capability.network" || isDevelopmentOrigin(origin) };

export function broadcastNotification(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.raw.write(payload);
    } catch {
      clients.delete(client);
    }
  }

  // Also publish to StreamHub global topic
  const streamEvent: StreamEvent = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    type: event,
    timestamp: new Date().toISOString(),
    topic: { type: "global", id: "*" },
    payload: data,
  };
  streamHub.publish([{ type: "global", id: "*" }], streamEvent);
}

export async function notificationSSE(app: FastifyInstance) {
  app.get("/sse/notifications", async (req: FastifyRequest, reply) => {
    // Auth check MUST happen before reply.raw.writeHead(200, ...).
    // Once 200 is written, headers are flushed and a 401 cannot be sent.
    const auth = await resolveSSEAuth(req);
    if (!auth.authenticated) {
      return reply.status(401).send({ error: "SSE_AUTH_REQUIRED", message: auth.reason });
    }

    // Stream places: per address, per signed-in person and for all callers together. The person
    // is read on a view of the request, so a key minted by a wallet sign-in counts for its
    // wallet, as on the topic streams, and the key's use is counted only once.
    const view = Object.create(req) as typeof req;
    await resolveSSEAuth(view, { forCounting: true });
    const refusal = takeStreamSlot(req, reply, streamPersonOf(view));
    if (refusal) return sendStreamRefusal(reply, refusal);
    const admin = isAdminCaller(req);

    // Strict origin validation (prevents subdomain spoofing)
    const origin = req.headers.origin as string | undefined;
    const allowOrigin = origin && ALLOWED_SSE_ORIGINS.has(origin)
      ? origin : "https://capability.network";

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Credentials": "true",
    });

    reply.raw.write(`retry: ${STREAM_RETRY_MS}\n\n`);
    reply.raw.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
    if (admin) clients.add(reply);
    const lifetime = endAfterLifetime(reply.raw);

    req.raw.on("close", () => {
      clients.delete(reply);
      clearTimeout(lifetime);
    });

    // Keep connection alive with heartbeat
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(`: heartbeat\n\n`);
      } catch {
        clearInterval(heartbeat);
        clients.delete(reply);
      }
    }, 15_000);

    req.raw.on("close", () => clearInterval(heartbeat));

    // Held until the client leaves or the stream's lifetime ends.
    await new Promise<void>((resolve) => req.raw.on("close", () => resolve()));
  });
}
