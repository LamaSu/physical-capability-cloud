/**
 * A2A Relay Routes — Fastify plugin that turns the Gateway into a message relay.
 *
 * Routes:
 *   POST   /api/a2a/send                — receive A2AMessage, route to recipient WebSocket
 *   GET    /api/a2a/agents              — list connected agents
 *   GET    /api/a2a/conversations/:agentId — conversations for an agent
 *   WS     /ws/a2a?agentId=xxx          — agent WebSocket connection
 *
 * The relay keeps a Map of agentId -> WebSocket, queues messages for offline
 * agents (up to 100 per agent), and delivers them on reconnect. What it holds
 * is bounded: the conversations, the messages kept per conversation, the
 * agents with a queue, and the bytes of all kept messages together.
 *
 * Who is who: the host passes `resolvePrincipal`, which turns the request's
 * credential (a real API key or wallet session, looked up by the host) into a
 * stable principal, or null. Without it every route refuses. When the host
 * also passes `nameOwner` and it knows who owns a name (a stored record, such
 * as a wallet or a registered kernel), only that owner holds the name, and a
 * socket another principal opened under it is closed. A name without a
 * recorded owner belongs to the first principal that connects or sends under
 * it, for the life of the process; another principal is refused on the socket
 * (4003) and on REST (403). The sender of every message is a name the caller holds, and
 * a conversation is read only by the holder of one of its participants. A
 * sender who is not a participant of an existing conversation id is filed
 * under a new conversation id, so naming an id never joins it.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type {} from "@fastify/websocket"; // augments FastifyInstance with websocket types
import type { A2AMessage, Conversation } from "./types.js";

interface AgentConnection {
  agentId: string;
  socket: import("ws").WebSocket;
  connectedAt: string;
  role?: string;
  /** The principal that opened this socket. */
  principal?: string;
}

const MAX_QUEUE_PER_AGENT = 100;
/** The newest messages kept in one conversation's history. */
export const MAX_MESSAGES_PER_CONVERSATION = MAX_QUEUE_PER_AGENT;

export interface RelayBounds {
  /** Most conversations kept; the oldest gives way to a new one. */
  maxConversations: number;
  /** Most agents with queued messages; a message for a further offline agent is not queued. */
  maxQueuedAgents: number;
  /** Most bytes (JSON length) of all kept messages, history and queues together. */
  maxHeldBytes: number;
}

export const RELAY_BOUNDS: RelayBounds = {
  maxConversations: 10_000,
  maxQueuedAgents: 10_000,
  maxHeldBytes: 64 * 1024 * 1024,
};

function messageBytes(message: A2AMessage): number {
  return Buffer.byteLength(JSON.stringify(message) ?? "", "utf8");
}

/**
 * State container for the relay. Exported for testing — in production this is
 * encapsulated inside the Fastify plugin lifecycle.
 */
export class RelayState {
  constructor(readonly bounds: RelayBounds = RELAY_BOUNDS) {}
  connections = new Map<string, AgentConnection>();
  /** agentId -> the principal that holds the name */
  owners = new Map<string, string>();
  conversations = new Map<string, Conversation>();
  /** Queued messages for agents that are not currently connected */
  offlineQueue = new Map<string, A2AMessage[]>();
  /** Bytes of every kept message, in histories and queues. */
  heldBytes = 0;

  /**
   * Bind `agentId` to `principal` when nobody holds it yet. True when the
   * principal holds the name afterwards; false when somebody else holds it.
   */
  claim(agentId: string, principal: string): boolean {
    const holder = this.owners.get(agentId);
    if (holder === undefined) {
      this.owners.set(agentId, principal);
      return true;
    }
    return holder === principal;
  }

  /** Bind `agentId` to `principal`, its recorded owner, whoever held it before. */
  bind(agentId: string, principal: string): void {
    this.owners.set(agentId, principal);
  }

  /** True when `principal` holds `agentId`. */
  holds(agentId: string, principal: string): boolean {
    return this.owners.get(agentId) === principal;
  }

  /**
   * Keep the message's conversation id when it is new or the sender takes part
   * in it; otherwise give the message a new conversation id of its own.
   */
  seat(message: A2AMessage): string {
    const convo = this.conversations.get(message.conversationId);
    if (typeof message.conversationId !== "string" || message.conversationId.length === 0
      || (convo && !convo.participants.includes(message.from))) {
      message.conversationId = `conv_${randomUUID()}`;
    }
    return message.conversationId;
  }

  /** Route a message to the recipient. Returns true if delivered immediately. */
  routeMessage(message: A2AMessage): boolean {
    // Track conversation
    this.seat(message);
    this.trackConversation(message);

    const conn = this.connections.get(message.to);
    if (conn && conn.socket.readyState === 1 /* WebSocket.OPEN */) {
      conn.socket.send(JSON.stringify(message));
      return true;
    }

    // Queue for offline delivery, inside the bounds; history gives way to a queued message.
    let queue = this.offlineQueue.get(message.to);
    if (!queue && this.offlineQueue.size >= this.bounds.maxQueuedAgents) return false;
    if (queue && queue.length >= MAX_QUEUE_PER_AGENT) return false;
    const bytes = messageBytes(message);
    if (!this.makeRoom(bytes)) return false;
    if (!queue) {
      queue = [];
      this.offlineQueue.set(message.to, queue);
    }
    queue.push(message);
    this.heldBytes += bytes;
    return false;
  }

  /** Broadcast a message to all connected agents (optionally filtered by role). */
  broadcastMessage(message: A2AMessage, role?: string): void {
    this.seat(message);
    for (const [agentId, conn] of this.connections) {
      if (agentId === message.from) continue;
      if (role && conn.role !== role) continue;
      if (conn.socket.readyState === 1) {
        const targeted = { ...message, to: agentId };
        this.trackConversation(targeted);
        conn.socket.send(JSON.stringify(targeted));
      }
    }
  }

  /** Deliver queued messages when an agent connects. */
  flushQueue(agentId: string): void {
    const queue = this.offlineQueue.get(agentId);
    if (!queue || queue.length === 0) return;

    const conn = this.connections.get(agentId);
    if (!conn || conn.socket.readyState !== 1) return;

    for (const msg of queue) {
      conn.socket.send(JSON.stringify(msg));
      this.heldBytes -= messageBytes(msg);
    }
    this.offlineQueue.delete(agentId);
  }

  /** Get conversations for an agent. */
  getConversationsFor(agentId: string): Conversation[] {
    return [...this.conversations.values()].filter((c) =>
      c.participants.includes(agentId),
    );
  }

  /** List connected agents summary. */
  listAgents(): Array<{ id: string; role?: string; connectedAt: string }> {
    return [...this.connections.values()].map((c) => ({
      id: c.agentId,
      role: c.role,
      connectedAt: c.connectedAt,
    }));
  }

  /**
   * Frees history, oldest conversation first, until `bytes` more fit. False when they can't
   * fit even with no history left (the queues hold the rest).
   */
  private makeRoom(bytes: number): boolean {
    for (const [id, convo] of this.conversations) {
      if (this.heldBytes + bytes <= this.bounds.maxHeldBytes) break;
      this.dropConversation(id, convo);
    }
    return this.heldBytes + bytes <= this.bounds.maxHeldBytes;
  }

  private dropConversation(id: string, convo: Conversation): void {
    for (const m of convo.messages) this.heldBytes -= messageBytes(m);
    this.conversations.delete(id);
  }

  private trackConversation(message: A2AMessage): void {
    const bytes = messageBytes(message);
    let convo = this.conversations.get(message.conversationId);
    // A message too large for the bound is delivered but not kept in history.
    if (bytes > this.bounds.maxHeldBytes) return;
    if (!convo && this.conversations.size >= this.bounds.maxConversations) {
      const [oldestId, oldest] = this.conversations.entries().next().value as [string, Conversation];
      this.dropConversation(oldestId, oldest);
    }
    if (!convo) {
      convo = {
        id: message.conversationId,
        participants: [message.from, message.to],
        messages: [],
        status: "active",
        topic: message.intent.type,
        createdAt: message.timestamp,
        updatedAt: message.timestamp,
      };
      this.conversations.set(message.conversationId, convo);
    }
    if (convo.messages.length >= MAX_MESSAGES_PER_CONVERSATION) {
      const dropped = convo.messages.shift();
      if (dropped) this.heldBytes -= messageBytes(dropped);
    }
    const kept = convo;
    // Make room among the other conversations first, then among this one's oldest messages,
    // so it keeps its newest message.
    this.conversations.delete(message.conversationId);
    let fits = this.makeRoom(bytes);
    while (!fits && kept.messages.length > 0) {
      this.heldBytes -= messageBytes(kept.messages.shift() as A2AMessage);
      fits = this.heldBytes + bytes <= this.bounds.maxHeldBytes;
    }
    this.conversations.set(message.conversationId, kept);
    if (!fits) {
      if (kept.messages.length === 0) this.conversations.delete(message.conversationId);
      return;
    }
    kept.messages.push(message);
    this.heldBytes += bytes;
    convo.updatedAt = message.timestamp;
    if (!convo.participants.includes(message.from)) convo.participants.push(message.from);
    if (!convo.participants.includes(message.to)) convo.participants.push(message.to);
  }
}

/** Turns a request's credential into a stable principal, or null when it proves nobody. */
export type RelayPrincipalResolver = (req: FastifyRequest) => string | null;

/**
 * Who owns an agent name by a stored record: "owner" when the caller does, "other" when
 * somebody else does (or the record could not be read), "unrecorded" when no record names one.
 */
export type RelayNameOwner = (agentId: string, req: FastifyRequest) => "owner" | "other" | "unrecorded";

export interface A2ARelayOptions {
  resolvePrincipal?: RelayPrincipalResolver;
  nameOwner?: RelayNameOwner;
  bounds?: RelayBounds;
}

const AUTH_REQUIRED = {
  error: "authentication_required",
  message: "The agent relay needs a valid API key or a signed-in wallet.",
};

const NAME_HELD = {
  error: "agent_name_held",
  message: "This agent name is held by another caller.",
};

/**
 * Fastify plugin — registers the relay WebSocket and REST routes.
 * Requires @fastify/websocket to be registered on the Fastify instance first.
 */
export async function a2aRelayRoutes(app: FastifyInstance, opts: A2ARelayOptions = {}): Promise<void> {
  const state = new RelayState(opts.bounds ?? RELAY_BOUNDS);

  /** The recorded owner holds its name; others are refused; a name with no record goes to the first. */
  const takeName = (agentId: string, principal: string, req: FastifyRequest): boolean => {
    let recorded: "owner" | "other" | "unrecorded" = "unrecorded";
    if (typeof opts.nameOwner === "function") {
      try {
        recorded = opts.nameOwner(agentId, req);
      } catch {
        recorded = "other";
      }
    }
    if (recorded === "owner") {
      state.bind(agentId, principal);
      return true;
    }
    if (recorded === "other") return false;
    return state.claim(agentId, principal);
  };

  // Expose state for testing via decoration
  app.decorate("a2aRelayState", state);

  // No resolver means no way to tell who calls: every route refuses.
  const principalOf = (req: FastifyRequest): string | null => {
    if (typeof opts.resolvePrincipal !== "function") return null;
    try {
      const p = opts.resolvePrincipal(req);
      return typeof p === "string" && p.length > 0 ? p : null;
    } catch {
      return null;
    }
  };

  // ── REST: send a message ────────────────────────────────────────
  app.post("/api/a2a/send", async (req: FastifyRequest, reply: FastifyReply) => {
    const principal = principalOf(req);
    if (!principal) return reply.status(401).send(AUTH_REQUIRED);
    const message = req.body as A2AMessage;
    if (!message || !message.id || !message.to || !message.intent
      || typeof message.from !== "string" || message.from.length === 0) {
      return reply.status(400).send({ error: "Invalid A2AMessage" });
    }
    // The sender is a name the caller holds (or takes now, when nobody holds it).
    if (!takeName(message.from, principal, req)) return reply.status(403).send(NAME_HELD);

    // If "to" is "*", it's a broadcast
    if (message.to === "*") {
      const role = (req.query as Record<string, string>).role;
      state.broadcastMessage(message, role);
      return reply.send({ status: "broadcast", recipients: state.connections.size, conversationId: message.conversationId });
    }

    const delivered = state.routeMessage(message);
    return reply.send({ status: delivered ? "delivered" : "queued", conversationId: message.conversationId });
  });

  // ── REST: list connected agents ─────────────────────────────────
  app.get("/api/a2a/agents", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!principalOf(req)) return reply.status(401).send(AUTH_REQUIRED);
    return reply.send({ agents: state.listAgents() });
  });

  // ── REST: get conversations for an agent ────────────────────────
  // Only the holder of the name reads them; anyone else gets the answer of an
  // agent with no conversations.
  app.get(
    "/api/a2a/conversations/:agentId",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const principal = principalOf(req);
      if (!principal) return reply.status(401).send(AUTH_REQUIRED);
      const { agentId } = req.params as { agentId: string };
      if (!state.holds(agentId, principal)) return reply.send({ conversations: [] });
      return reply.send({ conversations: state.getConversationsFor(agentId) });
    },
  );

  // ── WebSocket: agent connection ─────────────────────────────────
  app.get("/ws/a2a", { websocket: true }, (socket: any, req: FastifyRequest) => {
      const { agentId, role } = req.query as { agentId?: string; role?: string };
      if (!agentId) {
        socket.close(4000, "agentId query param required");
        return;
      }

      // The host looks the key or session up; a key that only looks like one proves nobody.
      const principal = principalOf(req);
      if (!principal) {
        socket.close(4001, "Authentication required — provide a valid API key via apiKey query param or Authorization header");
        return;
      }
      if (!takeName(agentId, principal, req)) {
        socket.close(4003, "This agent name is held by another caller");
        return;
      }

      // Register connection (the same principal reconnecting replaces its own socket; a socket
      // another principal opened under the name before its owner came is closed)
      const conn: AgentConnection = {
        agentId,
        socket,
        connectedAt: new Date().toISOString(),
        role,
        principal,
      };
      const previous = state.connections.get(agentId);
      if (previous && previous.principal !== principal) previous.socket.close(4003, "This agent name is held by another caller");
      state.connections.set(agentId, conn);

      // Flush any queued messages
      state.flushQueue(agentId);

      // Handle incoming messages over WebSocket (agents can also send this way)
      socket.on("message", (raw: Buffer | string) => {
        try {
          const data = typeof raw === "string" ? raw : raw.toString("utf-8");
          const message: A2AMessage = JSON.parse(data);
          // Enforce message.from matches authenticated agentId (prevent spoofing)
          if (message.from && message.from !== agentId) {
            socket.send(JSON.stringify({ error: "from_mismatch", message: "message.from must match your authenticated agentId" }));
            return;
          }
          // Stamp the from field with the authenticated agentId
          message.from = agentId;
          state.routeMessage(message);
        } catch {
          // Ignore malformed messages
        }
      });

      // Clean up on disconnect
      socket.on("close", () => {
        // Only remove if this is still the active connection for this agentId
        if (state.connections.get(agentId)?.socket === socket) {
          state.connections.delete(agentId);
        }
      });
    },
  );
}
