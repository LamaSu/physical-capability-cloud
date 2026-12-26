/**
 * One budget for every call this server makes to a paid service: a language model, an image
 * comparison model, an embedding service.
 *
 * reservePaidCall counts one call before it is made, for the caller and for the whole process,
 * in the same synchronous step, so calls that start together cannot overshoot. A loop that makes
 * several calls reserves each one by itself. When either count is full nothing is called, and the
 * refusal says how many seconds remain until the window that is full opens again.
 *
 * Limits are per hour and per process. A place keeps the limit it already had (the onboarding
 * chat 60, device identification 120); a place that had none takes the smallest existing one, the
 * onboarding chat's 60. One caller gets at most a quarter of a place's hour, the share device
 * identification already gave one address (30 of 120), so others still get theirs.
 *
 * The caller is what the request proved, never what it says: the admin, a proven wallet, an API
 * key record, a wallet session, and otherwise the connecting address (an IPv6 address by its /64).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isIPv4, isIPv6 } from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HashFallbackProvider, type EmbeddingProvider } from "@pcc/tool-index";
import { authorityOf } from "../auth/kernel-authority.js";

export const PAID_CALL_WINDOW_MS = 3_600_000;

/** The onboarding chat's hourly limit, the smallest that existed before this budget. */
const SMALLEST_EXISTING_HOURLY_LIMIT = 60;

export const PAID_CALL_LIMITS = {
  /** The onboarding chat's existing limit: now each model call counts, not each message. */
  onboard_chat: 60,
  /** Device identification's existing limit. */
  identify_device: 120,
  /** The analysis of an onboarding description: had none. */
  onboard_analysis: SMALLEST_EXISTING_HOURLY_LIMIT,
  /** Live commentary narration: had none. */
  commentary: SMALLEST_EXISTING_HOURLY_LIMIT,
  /** Comparing two photos with an image model: had none. */
  photo_compare: SMALLEST_EXISTING_HOURLY_LIMIT,
  /** Embedding a query or a record with a paid embedding service: had none. */
  embeddings: SMALLEST_EXISTING_HOURLY_LIMIT,
  /** The model that plans the steps of a request: had none. */
  request_planner: SMALLEST_EXISTING_HOURLY_LIMIT,
} as const;

export type PaidCallScope = keyof typeof PAID_CALL_LIMITS;

/** One caller's part of a place's hour: a quarter, as device identification's 30 of 120. */
export const PAID_CALL_CALLER_SHARE = 4;

export function paidCallCallerLimit(scope: PaidCallScope): number {
  return Math.max(1, Math.floor(PAID_CALL_LIMITS[scope] / PAID_CALL_CALLER_SHARE));
}

/** Callers remembered per process; past it, closed windows go first, then the oldest. */
const MAX_TRACKED_CALLERS = 20_000;

interface CallWindow {
  count: number;
  windowStart: number;
}

const serverWindows = new Map<PaidCallScope, CallWindow>();
const callerWindows = new Map<string, CallWindow>();

export type PaidCallDecision =
  | { ok: true; scope: PaidCallScope }
  | { ok: false; scope: PaidCallScope; full: "caller" | "server"; retryAfterSeconds: number };

const open = (w: CallWindow | undefined, now: number): w is CallWindow =>
  w !== undefined && now - w.windowStart <= PAID_CALL_WINDOW_MS;

const secondsUntilOpen = (w: CallWindow, now: number) =>
  Math.max(1, Math.ceil((w.windowStart + PAID_CALL_WINDOW_MS - now) / 1000));

function trackCaller(key: string, window: CallWindow, now: number): void {
  if (!callerWindows.has(key) && callerWindows.size >= MAX_TRACKED_CALLERS) {
    for (const [k, w] of callerWindows) {
      if (!open(w, now)) callerWindows.delete(k);
    }
    if (callerWindows.size >= MAX_TRACKED_CALLERS) {
      const oldest = callerWindows.keys().next().value;
      if (oldest !== undefined) callerWindows.delete(oldest);
    }
  }
  callerWindows.set(key, window);
}

/**
 * Counts one paid call for `caller` in `scope`, or refuses without counting. Synchronous: the
 * check and the count happen in one step.
 */
export function reservePaidCall(scope: PaidCallScope, caller: string, now: number = Date.now()): PaidCallDecision {
  const server = serverWindows.get(scope);
  const callerKey = `${scope}\u0000${caller}`;
  const own = callerWindows.get(callerKey);
  if (open(server, now) && server.count >= PAID_CALL_LIMITS[scope]) {
    return { ok: false, scope, full: "server", retryAfterSeconds: secondsUntilOpen(server, now) };
  }
  if (open(own, now) && own.count >= paidCallCallerLimit(scope)) {
    return { ok: false, scope, full: "caller", retryAfterSeconds: secondsUntilOpen(own, now) };
  }
  if (open(server, now)) server.count++;
  else serverWindows.set(scope, { count: 1, windowStart: now });
  if (open(own, now)) own.count++;
  else trackCaller(callerKey, { count: 1, windowStart: now }, now);
  return { ok: true, scope };
}

/** The caller a paid call is counted for, from what the request proved. */
export function paidCallCallerOf(req: FastifyRequest): string {
  const authority = authorityOf(req);
  if (authority.admin) return "admin";
  if (authority.provenWallet) return `wallet:${authority.provenWallet.toLowerCase()}`;
  if (authority.apiKeyId) return `key:${authority.apiKeyId}`;
  if (authority.sessionIdentity) return `session:${authority.sessionIdentity}`;
  return `address:${addressKeyOf(req.ip)}`;
}

/**
 * The connecting address as one caller: an IPv4 address itself (an IPv4-mapped IPv6 address
 * included), an IPv6 address by its /64, the block one network usually holds.
 */
export function addressKeyOf(ip: string): string {
  const mapped = ip.toLowerCase().startsWith("::ffff:") ? ip.slice(7) : null;
  if (mapped !== null && isIPv4(mapped)) return mapped;
  if (!isIPv6(ip)) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...front, ...new Array(8 - front.length - back.length).fill("0"), ...back] : front;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** Thrown inside a call path when the budget refuses; the route turns it into the 429. */
export class PaidCallRefused extends Error {
  constructor(public readonly decision: Extract<PaidCallDecision, { ok: false }>) {
    super(`paid call refused: ${decision.scope} is full until ${decision.retryAfterSeconds}s from now`);
    this.name = "PaidCallRefused";
  }
}

/** Reserves one call or throws PaidCallRefused. */
export function reservePaidCallOrThrow(scope: PaidCallScope, caller: string): void {
  const decision = reservePaidCall(scope, caller);
  if (!decision.ok) throw new PaidCallRefused(decision);
}

/** The default refusal body: names the place, never the caller. */
export function paidCallRefusalBody(decision: Extract<PaidCallDecision, { ok: false }>): Record<string, unknown> {
  return {
    error: "paid_call_budget",
    message:
      decision.full === "caller"
        ? `Your share of ${decision.scope} calls for this hour is used. Try again in ${decision.retryAfterSeconds} seconds.`
        : `${decision.scope} is busy right now. Try again in ${decision.retryAfterSeconds} seconds.`,
    scope: decision.scope,
    retry_after_seconds: decision.retryAfterSeconds,
  };
}

/** Sends 429 with a Retry-After header; `body` replaces the default body when a route has its own. */
export function sendPaidCallRefusal(
  reply: FastifyReply,
  decision: Extract<PaidCallDecision, { ok: false }>,
  body?: Record<string, unknown>,
) {
  reply.header("retry-after", String(decision.retryAfterSeconds));
  return reply.code(429).send(body ?? paidCallRefusalBody(decision));
}

/**
 * For a route that makes one paid call: reserves it for the request's caller, or sends the 429
 * and returns false.
 */
export function spendPaidCall(req: FastifyRequest, reply: FastifyReply, scope: PaidCallScope): boolean {
  const decision = reservePaidCall(scope, paidCallCallerOf(req));
  if (decision.ok) return true;
  sendPaidCallRefusal(reply, decision);
  return false;
}

/** The caller of the request a handler wrapped by paidCallsAs is serving. */
const requestCaller = new AsyncLocalStorage<string>();

/** Who a call made outside any request (a build at boot) is counted for. */
const NO_REQUEST_CALLER = "server";

/**
 * Wraps a route handler so that paid calls made deep inside it (through countPaidEmbeddings)
 * are counted for the request's caller, and a PaidCallRefused thrown by one of them becomes
 * the 429 with Retry-After.
 */
export function paidCallsAs<Req extends FastifyRequest, Result>(
  handler: (req: Req, reply: FastifyReply) => Promise<Result>,
): (req: Req, reply: FastifyReply) => Promise<Result | FastifyReply> {
  return async (req, reply) => {
    try {
      return await requestCaller.run(paidCallCallerOf(req), () => handler(req, reply));
    } catch (err) {
      if (err instanceof PaidCallRefused) return sendPaidCallRefusal(reply, err.decision);
      throw err;
    }
  };
}

/**
 * An embedding provider whose every request to the service is counted under `embeddings`,
 * for the caller of the request being served (paidCallsAs), before it is made: a batch that
 * embeds a whole tool index counts as one call, and so does each query. The free local hash
 * provider is returned as it is; any other provider counts.
 */
export function countPaidEmbeddings(provider: EmbeddingProvider): EmbeddingProvider {
  if (provider instanceof HashFallbackProvider) return provider;
  return {
    name: provider.name,
    dim: provider.dim,
    embed: async (texts) => {
      if (texts.length > 0) reservePaidCallOrThrow("embeddings", requestCaller.getStore() ?? NO_REQUEST_CALLER);
      return provider.embed(texts);
    },
  };
}

/**
 * The longest caller text sent to a paid service: the onboarding chat's limit for one
 * message, the limit that existed for free text before a model.
 */
export const PAID_TEXT_MAX_CHARS = 8_000;

/**
 * For a route that embeds caller input: when the embedding service is a paid one, refuses a
 * text longer than PAID_TEXT_MAX_CHARS (400) and counts the call (429 when full). Returns true
 * when it sent a refusal. A free local embedding is neither counted nor limited here.
 */
export function refusePaidEmbedding(req: FastifyRequest, reply: FastifyReply, paid: boolean, text?: string): boolean {
  if (refuseLongPaidText(reply, paid, text)) return true;
  return paid && !spendPaidCall(req, reply, "embeddings");
}

/**
 * When the service is a paid one, refuses a text longer than PAID_TEXT_MAX_CHARS with 400 and
 * returns true; counts nothing.
 */
export function refuseLongPaidText(reply: FastifyReply, paid: boolean, text?: string): boolean {
  if (!paid || typeof text !== "string" || text.length <= PAID_TEXT_MAX_CHARS) return false;
  reply.code(400).send({
    error: "text_too_long",
    message: `Keep the text under ${PAID_TEXT_MAX_CHARS} characters.`,
    max_chars: PAID_TEXT_MAX_CHARS,
  });
  return true;
}

/** Test hook: clears one place's counts, or every place's. */
export function __resetPaidCallBudgetForTest(scope?: PaidCallScope): void {
  if (scope === undefined) {
    serverWindows.clear();
    callerWindows.clear();
    return;
  }
  serverWindows.delete(scope);
  const prefix = `${scope}\u0000`;
  for (const key of callerWindows.keys()) if (key.startsWith(prefix)) callerWindows.delete(key);
}
