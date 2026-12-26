/**
 * Operator support messaging — in-gateway communication channel.
 *
 * Operators send messages (with optional diagnostic retrieval codes)
 * directly from pcc-node. Admin sees all threads and can reply.
 * Operators poll for replies.
 *
 *   POST /api/operator/support              — send a support message (the kernel's operator)
 *   GET  /api/operator/support              — list all threads (admin)
 *   GET  /api/operator/support/mine         — operator checks their thread (the kernel's operator)
 *   GET  /api/operator/support/:threadId    — get a specific thread (admin, or the kernel's operator)
 *   POST /api/operator/support/:threadId/reply — reply to a thread (admin, or the kernel's operator)
 *   PATCH /api/operator/support/:threadId   — update thread status (admin)
 *
 * A thread belongs to its kernel. "The kernel's operator" is the "operate" rule of
 * auth/kernel-authority.ts: the kernel's own principal (the key its daemon runs with), a wallet
 * proven to be its operator, or the admin. The admin is the gateway admin secret, an admin-scoped
 * key, or a proven wallet listed in BROKER_OPERATORS. Anybody else gets the answer of a thread or
 * kernel that does not exist. The sender's network address is served to the admin only.
 */

import { addressKeyOf } from "../middleware/address-key.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { v4 as uuidv4 } from "uuid";
import { AUTHENTICATION_REQUIRED, authorityOf, isAnonymous, refuseKernelAction, refuseKernelRead, SUPPORT_READ_NEEDS_OPERATOR_PROOF } from "../auth/kernel-authority.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { isBrokerOperator } from "../middleware/security-hardening.js";

// Discord webhook for #bug-reports notifications
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL ?? "";

async function notifyDiscord(thread: SupportThread, msg: Message): Promise<void> {
  if (!DISCORD_WEBHOOK_URL) return;

  const priorityEmoji: Record<string, string> = {
    urgent: "🔴",
    high: "🟠",
    normal: "🟡",
    low: "⚪",
  };

  const emoji = priorityEmoji[thread.priority] ?? "⚪";
  const logsNote = msg.retrievalCode
    ? `\n📎 Logs attached: \`${msg.retrievalCode}\``
    : "";

  const content = [
    `${emoji} **New support message** from \`${thread.kernelName || thread.kernelId}\``,
    `> ${msg.text.slice(0, 300)}${msg.text.length > 300 ? "..." : ""}`,
    logsNote,
    `Thread: \`${thread.id}\` | Priority: **${thread.priority}** | Platform: ${thread.systemInfo?.platform ?? "unknown"}`,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const res = await fetch(DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Operator text never pings @everyone, @here, a role or a user.
      body: JSON.stringify({ content, username: "PCC Support", allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) {
      console.error(`Discord webhook failed: ${res.status}`);
    }
  } catch (err) {
    // Non-fatal — don't break support flow if Discord is down
    console.error(`Discord webhook error: ${err}`);
  }
}

interface Message {
  id: string;
  from: "operator" | "admin";
  text: string;
  timestamp: string;
  retrievalCode?: string; // attached diagnostic retrieval code
}

interface SupportThread {
  id: string;
  kernelId: string;
  kernelName: string;
  operatorIp: string;
  operatorId?: string;     // Authenticated caller's operator ID (for ownership checks)
  subject: string;
  status: "open" | "in-progress" | "resolved" | "closed";
  priority: "low" | "normal" | "high" | "urgent";
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  systemInfo?: {
    platform?: string;
    nodeVersion?: string;
    daemonRunning?: boolean;
    gatewayReachable?: boolean;
  };
}

// In-memory store — same pattern as diagnostic-logs
const MAX_THREADS = 200;
const threads: SupportThread[] = [];

function findThread(threadId: string): SupportThread | undefined {
  return threads.find((t) => t.id === threadId);
}

function findThreadByKernel(kernelId: string): SupportThread | undefined {
  // Find most recent open thread for this kernel
  return [...threads]
    .reverse()
    .find((t) => t.kernelId === kernelId && t.status !== "closed");
}

function inferPriority(text: string): SupportThread["priority"] {
  const lower = text.toLowerCase();
  if (
    lower.includes("crash") ||
    lower.includes("data loss") ||
    lower.includes("urgent") ||
    lower.includes("production down")
  ) {
    return "urgent";
  }
  if (
    lower.includes("error") ||
    lower.includes("fail") ||
    lower.includes("broken") ||
    lower.includes("not working")
  ) {
    return "high";
  }
  if (lower.includes("slow") || lower.includes("warning") || lower.includes("help")) {
    return "normal";
  }
  return "low";
}

const THREAD_NOT_FOUND = { error: "thread not found" };
const KERNEL_NOT_FOUND = { error: "kernel_not_found", message: "No kernel with this id is registered." };
const ADMIN_REQUIRED = { error: "admin_required", message: "This support view is for the gateway admin." };

/** The gateway admin: its secret, an admin-scoped key, or a proven wallet listed as a broker operator. */
function isSupportAdmin(req: FastifyRequest): boolean {
  const a = authorityOf(req);
  return a.admin || isAdminCaller(req) || isBrokerOperator(a.provenWallet);
}

/**
 * Null when the caller may take `action` on the kernel; otherwise the refusal. Creating a thread
 * and answering in it take "operate" (the kernel's own key posts its diagnostics); reading a thread
 * takes "read" (a proven operator wallet or the admin), because a key that only names a wallet
 * proves nothing. A kernel the caller may not act on answers like a kernel that is not registered.
 */
function refuseKernelOperator(req: FastifyRequest, kernelId: string, action: "operate" | "read"): { status: number; body: Record<string, string> } | null {
  const a = authorityOf(req);
  if (isAnonymous(a)) return { status: 401, body: AUTHENTICATION_REQUIRED };
  const refused = refuseKernelAction(req, a, kernelId, action);
  if (!refused) return null;
  return refused.status === 403 ? { status: 404, body: KERNEL_NOT_FOUND } : refused;
}

/**
 * Null when the caller may read the kernel's threads. A caller who may run the kernel but hasn't
 * proven its operator learns what is missing (403); anybody else gets the answer of a thread
 * that does not exist.
 */
function refuseThreadRead(req: FastifyRequest, kernelId: string): { status: number; body: Record<string, string> } | null {
  const refused = refuseKernelRead(req, authorityOf(req), kernelId, SUPPORT_READ_NEEDS_OPERATOR_PROOF);
  if (!refused) return null;
  return refused.status === 404 ? { status: 404, body: THREAD_NOT_FOUND } : refused;
}

/** A thread as its operator sees it: everything but the sender's network address. */
function forOperator(t: SupportThread): Omit<SupportThread, "operatorIp"> {
  const { operatorIp: _ip, ...rest } = t;
  return rest;
}

export async function supportMessageRoutes(app: FastifyInstance) {
  /**
   * POST /api/operator/support
   *
   * Operator sends a support message. Creates a new thread or appends
   * to an existing open thread for this kernel.
   *
   * Body: {
   *   kernelId: string,
   *   kernelName?: string,
   *   message: string,
   *   subject?: string,
   *   retrievalCode?: string,   // from `pcc-node logs`
   *   systemInfo?: { platform, nodeVersion, daemonRunning, gatewayReachable }
   * }
   */
  app.post<{
    Body: {
      kernelId?: string;
      kernelName?: string;
      message?: string;
      subject?: string;
      retrievalCode?: string;
      systemInfo?: Record<string, unknown>;
    };
  }>("/api/operator/support", async (req, reply) => {
    // Rate limit: 5 support messages per operator per 10 minutes (Discord webhook flood prevention, R5 NEW-04)
    const callerId = (req as any).operatorId ?? (req as any).userId ?? addressKeyOf(req.ip);
    const { checkCallerRate } = await import("../middleware/security-hardening.js");
    if (!checkCallerRate(callerId, "support_create", 5, 600_000)) {
      return reply.code(429).send({
        error: "rate_limited",
        message: "Too many support messages. Try again in 10 minutes.",
      });
    }

    const { kernelId, kernelName, message, subject, retrievalCode, systemInfo } =
      req.body ?? {};

    if (!kernelId) {
      return reply.code(400).send({ error: "kernelId required" });
    }
    // A message joins the kernel's open thread as from its operator.
    const refused = refuseKernelOperator(req, String(kernelId), "operate");
    if (refused) return reply.code(refused.status).send(refused.body);
    if (!message) {
      return reply.code(400).send({ error: "message required" });
    }

    const now = new Date().toISOString();
    const msg: Message = {
      id: `msg-${uuidv4().slice(0, 8)}`,
      from: "operator",
      text: message,
      timestamp: now,
      ...(retrievalCode ? { retrievalCode } : {}),
    };

    // Try to append to existing open thread
    let thread = findThreadByKernel(kernelId);

    if (thread) {
      thread.messages.push(msg);
      thread.updatedAt = now;
      if (retrievalCode) {
        // Bump priority if they're attaching logs — they put in effort
        if (thread.priority === "low") thread.priority = "normal";
      }
      // Fire-and-forget Discord notification
      notifyDiscord(thread, msg).catch(() => {});
      return {
        threadId: thread.id,
        messageId: msg.id,
        isNewThread: false,
        timestamp: now,
      };
    }

    // Create new thread
    if (threads.length >= MAX_THREADS) {
      // Evict oldest closed thread, or oldest thread
      const closedIdx = threads.findIndex((t) => t.status === "closed");
      if (closedIdx >= 0) {
        threads.splice(closedIdx, 1);
      } else {
        threads.shift();
      }
    }

    const creatorOperatorId = (req as any).operatorId ?? (req as any).userId;

    thread = {
      id: `thread-${uuidv4().slice(0, 8)}`,
      kernelId,
      kernelName: kernelName ?? kernelId,
      operatorIp: req.ip,
      operatorId: creatorOperatorId,
      subject: subject ?? message.slice(0, 80),
      status: "open",
      priority: inferPriority(message),
      createdAt: now,
      updatedAt: now,
      messages: [msg],
      ...(systemInfo ? { systemInfo: systemInfo as SupportThread["systemInfo"] } : {}),
    };

    threads.push(thread);

    // Fire-and-forget Discord notification
    notifyDiscord(thread, msg).catch(() => {});

    return {
      threadId: thread.id,
      messageId: msg.id,
      isNewThread: true,
      timestamp: now,
    };
  });

  /**
   * GET /api/operator/support
   *
   * List all support threads (admin view). Sorted newest first.
   * Query: ?status=open&limit=50
   */
  app.get<{
    Querystring: { status?: string; limit?: string };
  }>("/api/operator/support", async (req, reply) => {
    if (isAnonymous(authorityOf(req))) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    if (!isSupportAdmin(req)) return reply.code(403).send(ADMIN_REQUIRED);
    const { status, limit: limitStr } = req.query;
    const limit = Math.min(parseInt(limitStr ?? "50", 10) || 50, 200);

    let filtered = [...threads].reverse();
    if (status) {
      filtered = filtered.filter((t) => t.status === status);
    }

    return {
      threads: filtered.slice(0, limit).map((t) => ({
        id: t.id,
        kernelId: t.kernelId,
        kernelName: t.kernelName,
        subject: t.subject,
        status: t.status,
        priority: t.priority,
        messageCount: t.messages.length,
        lastMessage: t.messages[t.messages.length - 1]?.timestamp,
        hasRetrievalCode: t.messages.some((m) => m.retrievalCode),
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
      total: filtered.length,
    };
  });

  /**
   * GET /api/operator/support/mine
   *
   * Operator checks their thread(s) for replies.
   * Query: ?kernelId=xxx
   */
  app.get<{
    Querystring: { kernelId?: string };
  }>("/api/operator/support/mine", async (req, reply) => {
    const { kernelId } = req.query;

    if (!kernelId) {
      return reply.code(400).send({ error: "kernelId query param required" });
    }
    // A caller who may run the kernel learns what is missing (403); anybody else gets 404.
    const authority = authorityOf(req);
    if (isAnonymous(authority)) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    const refused = refuseKernelRead(req, authority, String(kernelId), SUPPORT_READ_NEEDS_OPERATOR_PROOF);
    if (refused) return reply.code(refused.status).send(refused.body);

    const myThreads = threads
      .filter((t) => t.kernelId === kernelId)
      .reverse();

    return {
      threads: myThreads.map((t) => ({
        id: t.id,
        subject: t.subject,
        status: t.status,
        messages: t.messages,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
      total: myThreads.length,
      hasUnreadReplies: myThreads.some((t) => {
        const msgs = t.messages;
        return msgs.length > 0 && msgs[msgs.length - 1].from === "admin";
      }),
    };
  });

  /**
   * GET /api/operator/support/:threadId
   *
   * Get a specific thread with all messages.
   */
  app.get<{
    Params: { threadId: string };
  }>("/api/operator/support/:threadId", async (req, reply) => {
    if (isAnonymous(authorityOf(req))) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    const thread = findThread(req.params.threadId);
    if (!thread) {
      return reply.code(404).send(THREAD_NOT_FOUND);
    }
    if (isSupportAdmin(req)) return { thread };
    const refused = refuseThreadRead(req, thread.kernelId);
    if (refused) return reply.code(refused.status).send(refused.body);
    return { thread: forOperator(thread) };
  });

  /**
   * POST /api/operator/support/:threadId/reply
   *
   * Reply to a thread. Can be used by admin or operator.
   *
   * Body: { message: string, from?: "admin" | "operator", retrievalCode?: string }
   */
  app.post<{
    Params: { threadId: string };
    Body: {
      message?: string;
      from?: "admin" | "operator";
      retrievalCode?: string;
    };
  }>("/api/operator/support/:threadId/reply", async (req, reply) => {
    const { message, retrievalCode } = req.body ?? {};

    if (!message) {
      return reply.code(400).send({ error: "message required" });
    }

    // `from` comes from what the caller proved, never from body.from.
    if (isAnonymous(authorityOf(req))) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    const isAdmin = isSupportAdmin(req);
    const from: "admin" | "operator" = isAdmin ? "admin" : "operator";

    const thread = findThread(req.params.threadId);
    if (!thread) {
      return reply.code(404).send(THREAD_NOT_FOUND);
    }

    // A reply takes what opening the thread takes: a caller who may run the kernel.
    if (!isAdmin) {
      const refused = refuseKernelOperator(req, thread.kernelId, "operate");
      if (refused) return reply.code(refused.status).send(refused.status === 404 ? THREAD_NOT_FOUND : refused.body);
    }

    const now = new Date().toISOString();
    const msg: Message = {
      id: `msg-${uuidv4().slice(0, 8)}`,
      from,
      text: message,
      timestamp: now,
      ...(retrievalCode ? { retrievalCode } : {}),
    };

    thread.messages.push(msg);
    thread.updatedAt = now;

    // Auto-update status based on who replied
    if (from === "admin" && thread.status === "open") {
      thread.status = "in-progress";
    }

    return {
      threadId: thread.id,
      messageId: msg.id,
      timestamp: now,
    };
  });

  /**
   * PATCH /api/operator/support/:threadId
   *
   * Update thread status (admin). Body: { status: "resolved" | "closed" | ... }
   */
  app.patch<{
    Params: { threadId: string };
    Body: { status?: string; priority?: string };
  }>("/api/operator/support/:threadId", async (req, reply) => {
    const { status, priority } = req.body ?? {};
    if (isAnonymous(authorityOf(req))) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    const thread = findThread(req.params.threadId);
    if (!thread) {
      return reply.code(404).send(THREAD_NOT_FOUND);
    }
    // States and priorities are the admin's. The thread's operator learns that; anybody else
    // gets the answer of a thread that does not exist.
    if (!isSupportAdmin(req)) {
      const refused = refuseThreadRead(req, thread.kernelId);
      if (refused) return reply.code(refused.status).send(refused.body);
      return reply.code(403).send(ADMIN_REQUIRED);
    }

    if (status) {
      const valid = ["open", "in-progress", "resolved", "closed"];
      if (!valid.includes(status)) {
        return reply.code(400).send({ error: "invalid status", valid });
      }
      thread.status = status as SupportThread["status"];
    }
    if (priority) {
      const valid = ["low", "normal", "high", "urgent"];
      if (!valid.includes(priority)) {
        return reply.code(400).send({ error: "invalid priority", valid });
      }
      thread.priority = priority as SupportThread["priority"];
    }

    thread.updatedAt = new Date().toISOString();

    return {
      threadId: thread.id,
      status: thread.status,
      priority: thread.priority,
      updatedAt: thread.updatedAt,
    };
  });
}

/** Test helper. */
export function _clearSupportThreadsForTests(): void {
  threads.length = 0;
}
