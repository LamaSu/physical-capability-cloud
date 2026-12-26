/**
 * DHT WebSocket Routes — makes the gateway a DHT bootstrap node.
 *
 * - GET /ws/dht                — WebSocket endpoint for DHT peer connections
 * - GET /api/dht/query         — REST fallback for querying capabilities
 * - POST /api/dht/announce     — DISABLED: answers 501 to every request (DHT_ANNOUNCE_DISABLED_REFUSAL)
 * - GET /api/dht/peers         — List connected DHT peers + registry stats
 * - GET /api/dht/metrics       — Snapshot of DHT telemetry counters + recent events
 * - GET /api/dht/events/stream — SSE stream of live DHT metric events
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { CapabilityAnnouncement } from "@pcc/spec";
import { DHTNode, dhtTelemetry, verifyAnnouncementSignature, type AnnouncementVerdict } from "@pcc/dht";
import { schema, eq } from "@pcc/store";
import { pipelineTelemetry } from "../telemetry.js";
import { endAfterLifetime, sendStreamRefusal, STREAM_RETRY_MS, takeStreamSlot } from "../sse/stream-slots.js";
import { getStore } from "../db.js";
import { callerPrincipal, type CallerPrincipal } from "../auth/ws-principal.js";
import { refuseKernelAction } from "../auth/kernel-authority.js";

/** The caller behind each connected /ws/dht peer, looked up when its socket opened. */
const peerCallers = new Map<string, { req: FastifyRequest; caller: CallerPrincipal }>();

const ED25519_PUBLIC_KEY = /^0x[0-9a-fA-F]{64}$/;

/**
 * Admission of an announcement that a /ws/dht peer sends. The kernel must be registered,
 * the DID must be `did:pcc:<kernelId>`, and the signature must verify against the kernel's
 * registered Ed25519 signing key. An announcement that a peer sends as its own must come
 * from the kernel's operator (refuseKernelAction "operate", the rule of the heartbeat), and
 * counts toward that operator's entries. A search result relayed by a peer needs only the
 * kernel's own signature.
 */
export function admitAnnouncement(
  peerId: string,
  a: CapabilityAnnouncement,
  via: "announce" | "query_result",
): AnnouncementVerdict {
  if (a.kernelDid !== `did:pcc:${a.kernelId}`) return { ok: false, reason: "kernel_did_mismatch" };
  let kernel: { signingKeyAlgorithm: string | null; signingKeyPublicKey: string | null } | undefined;
  try {
    kernel = getStore().db
      .select({ signingKeyAlgorithm: schema.shopKernels.signingKeyAlgorithm, signingKeyPublicKey: schema.shopKernels.signingKeyPublicKey })
      .from(schema.shopKernels)
      .where(eq(schema.shopKernels.id, a.kernelId))
      .get();
  } catch {
    return { ok: false, reason: "kernel_read_failed" };
  }
  if (!kernel) return { ok: false, reason: "kernel_not_found" };
  const pub = kernel.signingKeyPublicKey;
  if (kernel.signingKeyAlgorithm !== "ed25519" || !pub || !ED25519_PUBLIC_KEY.test(pub)) {
    return { ok: false, reason: "kernel_signing_key_missing" };
  }
  if (!verifyAnnouncementSignature(a, pub.slice(2).toLowerCase())) return { ok: false, reason: "bad_signature" };
  if (via === "query_result") return { ok: true, owner: peerId };
  const peer = peerCallers.get(peerId);
  if (!peer) return { ok: false, reason: "peer_unknown" };
  if (refuseKernelAction(peer.req, peer.caller.authority, a.kernelId, "operate")) {
    return { ok: false, reason: "not_kernel_operator" };
  }
  return { ok: true, owner: peer.caller.principal };
}

/**
 * POST /api/dht/announce is disabled (board N43, gate half).
 *
 * The handler below stores and gossips a caller-chosen kernelId, DID, endpoints and TTL, with no check
 * that the caller owns the kernel. It was dead while apiGate treated "/api/dht/" as public for every
 * method: apiGate skipped the route, never set req.apiKeyId or req.userId, and the handler answered
 * 401 to everyone. N43 makes "/api/dht/" public for GET and HEAD, so apiGate now authenticates the
 * POST. A caller that passes the earlier hooks would reach the handler and could announce ANY
 * kernel, poisoning the registry. Until an announcement is bound to its kernel's owner (the design
 * of WP-A 8dbb8e3b), the route's onRequest hook answers callers that reach it with this 501, before
 * body parsing. apiGate and scopeChecker run as earlier onRequest hooks: a caller with no credentials
 * gets apiGate's 401, and a limited API key may receive a scope refusal before the route's 501.
 */
export const DHT_ANNOUNCE_DISABLED_REFUSAL = {
  error: "not_implemented",
  code: "DHT_ANNOUNCE_DISABLED",
  message: "DHT announce is disabled until an announcement is bound to the owner of its kernel.",
} as const;

let gatewayDHTNode: DHTNode | null = null;

/** Get or create the gateway's DHT node (singleton) */
function getGatewayDHTNode(): DHTNode {
  if (!gatewayDHTNode) {
    gatewayDHTNode = new DHTNode({
      identity: {
        did: "did:pcc:gateway",
        publicKey: "",
        endpoints: [
          {
            transport: "websocket-relay",
            url: "wss://capability.network/ws/dht",
            priority: 1,
          },
        ],
      },
      bootstrapNodes: [], // Gateway IS the bootstrap; don't self-connect
      port: 0, // Don't listen on a separate port; use Fastify's WS
      defaultTTL: 5,
      queryTimeoutMs: 5000,
      admit: admitAnnouncement,
    });
  }
  return gatewayDHTNode;
}

/** The gateway node's registry, or null before the routes are registered (tests read entry expiry). */
export function getGatewayDHTRegistryForTests() {
  return gatewayDHTNode?.getRegistry() ?? null;
}

export async function dhtWebSocketRoutes(app: FastifyInstance) {
  const dhtNode = getGatewayDHTNode();

  // Start the node (pruning timer, etc.)
  await dhtNode.start();

  // ── WebSocket endpoint: the key or session is looked up; a key that only looks like one is closed ──
  app.get("/ws/dht", { websocket: true }, (socket: any, req: FastifyRequest) => {
    const caller = callerPrincipal(req);
    if (!caller) {
      socket.close(4001, "Authentication required for DHT peer connections");
      return;
    }

    const peerId = dhtNode.handleConnection(socket);
    peerCallers.set(peerId, { req, caller });
    socket.on("close", () => peerCallers.delete(peerId));
  });

  // ── REST: query capabilities ───────────────────────────────────────
  app.get("/api/dht/query", async (req) => {
    const q = req.query as Record<string, string>;
    const filter = {
      type: q.type,
      materials: q.materials ? q.materials.split(",") : undefined,
      maxPrice: q.maxPrice ? parseFloat(q.maxPrice) : undefined,
      limit: q.limit ? parseInt(q.limit, 10) : undefined,
    };

    const results = await dhtNode.query(filter);
    pipelineTelemetry.emit("pipeline-" + Date.now(), "dht_query", "completed", { metadata: { type: filter.type, resultCount: results.length } });
    return { results, count: results.length };
  });

  // ── REST: announce capabilities (DISABLED: DHT_ANNOUNCE_DISABLED_REFUSAL) ──
  app.post("/api/dht/announce", {
    // For requests that pass the earlier apiGate and scopeChecker onRequest hooks, this refusal runs
    // before any content-type parser reads the body. Returning reply ends the request stage, so the
    // handler below never runs: nothing is stored or gossiped. It remains for the owner-bound redesign.
    onRequest: async (_req, reply) => reply.code(501).send(DHT_ANNOUNCE_DISABLED_REFUSAL),
  }, async (req, reply) => {
    // Legacy authentication check; it does not bind the caller to the announced kernel.
    const apiKeyId = (req as any).apiKeyId;
    const operatorId = (req as any).operatorId;
    const userId = (req as any).userId;
    if (!apiKeyId && !userId) {
      return reply.status(401).send({ error: "Authentication required for DHT announcements" });
    }

    const announcement = req.body as any;
    if (!announcement || !announcement.kernelId || !announcement.capabilities) {
      return reply.status(400).send({ error: "kernelId and capabilities required" });
    }
    // Store in the registry directly
    const registry = dhtNode.getRegistry();
    registry.store({
      kernelDid: announcement.kernelDid ?? `did:pcc:${announcement.kernelId}`,
      kernelId: announcement.kernelId,
      capabilities: announcement.capabilities,
      endpoints: announcement.endpoints ?? [],
      ttlSeconds: announcement.ttlSeconds ?? 300,
      timestamp: new Date().toISOString(),
      signature: announcement.signature ?? "",
    });
    // Broadcast to connected DHT peers
    dhtNode.announce({
      kernelDid: announcement.kernelDid ?? `did:pcc:${announcement.kernelId}`,
      kernelId: announcement.kernelId,
      capabilities: announcement.capabilities,
      endpoints: announcement.endpoints ?? [],
      ttlSeconds: announcement.ttlSeconds ?? 300,
      timestamp: new Date().toISOString(),
      signature: announcement.signature ?? "",
    });
    return { announced: true, kernelId: announcement.kernelId };
  });

  // ── REST: peer info + stats ────────────────────────────────────────
  app.get("/api/dht/peers", async () => {
    return {
      peers: dhtNode.getPeers(),
      stats: dhtNode.getRegistry().stats(),
      totalAnnouncements: dhtNode.getRegistry().size,
    };
  });

  // ── REST: telemetry metrics snapshot ──────────────────────────────
  app.get("/api/dht/metrics", async () => {
    return {
      metrics: dhtTelemetry.getMetrics(),
      recentEvents: dhtTelemetry.getRecentEvents().slice(-50),
    };
  });

  // ── SSE: live DHT event stream (auth + connection limit) ────────────
  app.get("/api/dht/events/stream", async (req, reply: FastifyReply) => {
    // "/api/dht/" is a public read for apiGate, which then resolves nobody: look the credential up here.
    if (!callerPrincipal(req)) {
      return reply.status(401).send({ error: "Authentication required for DHT event stream" });
    }

    // SSE connection limit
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

    // Send the current metrics snapshot on connect
    const snapshot = JSON.stringify({
      type: "snapshot",
      metrics: dhtTelemetry.getMetrics(),
    });
    reply.raw.write(`event: snapshot\ndata: ${snapshot}\n\n`);

    // Forward live metric events to this SSE client
    const onMetric = (event: import("@pcc/dht").DHTMetricEvent) => {
      try {
        reply.raw.write(`event: metric\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        // Client disconnected; cleanup handled by req.raw.on("close")
      }
    };
    dhtTelemetry.on("metric", onMetric as (...args: unknown[]) => void);

    // Heartbeat to keep the connection alive through proxies
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);

    req.raw.on("close", () => {
      clearTimeout(lifetime);
      clearInterval(heartbeat);
      dhtTelemetry.removeListener("metric", onMetric as (...args: unknown[]) => void);
    });

    // Held until the client leaves or the stream's lifetime ends.
    await new Promise<void>((resolve) => req.raw.on("close", () => resolve()));
  });

  // Clean up on shutdown
  app.addHook("onClose", async () => {
    peerCallers.clear();
    await dhtNode.stop();
    gatewayDHTNode = null;
  });
}
