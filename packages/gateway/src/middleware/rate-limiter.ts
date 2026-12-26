/**
 * Global rate limiter middleware — Fastify plugin.
 *
 * Provides a coarse per-IP rate limit (200 req/min) on every path except the
 * health checks: /api/*, /mcp, the stream routes, static files and unmatched
 * paths alike. Route-specific limits (provisioning, SIWE verify, SSE, etc.) are
 * handled by the more granular limiters in security-hardening.ts.
 *
 * The IP is Fastify's `req.ip` counted by `addressKeyOf` (an IPv6 caller by its /64), which follows `trustedProxySetting()` below: the
 * gateway trusts exactly as many X-Forwarded-For hops as there are real proxies
 * in front of it, so an entry the caller writes into that header is never used.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { isWalletRequest } from "../services/telemetry-privacy.js";
import { addressKeyOf, MAX_COUNTED_ADDRESSES, setCounted } from "./address-key.js";

const WINDOW_MS = 60_000; // 1 minute
const MAX_REQUESTS = 200; // per IP per window

const MAX_PROXY_HOPS = 8;

/**
 * The value for Fastify's `trustProxy`: how many proxies stand in front of the
 * gateway, read from PCC_TRUSTED_PROXY_HOPS (a whole number, 0 to 8). Fastify
 * then takes the client address that the last of those proxies appended, and
 * ignores every X-Forwarded-For entry to the left of it.
 *
 * Production has to set it: without it the gateway does not start, because no
 * default is right for every deployment. Outside production an unset value is 0
 * (the socket address).
 */
export function trustedProxySetting(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PCC_TRUSTED_PROXY_HOPS;
  if (raw === undefined || raw.trim() === "") {
    if (env.NODE_ENV === "production") {
      throw new Error("PCC_TRUSTED_PROXY_HOPS is not set: production needs the number of proxies in front of the gateway (0 to 8).");
    }
    return 0;
  }
  const value = raw.trim();
  if (!/^\d+$/.test(value) || Number(value) > MAX_PROXY_HOPS) {
    throw new Error("PCC_TRUSTED_PROXY_HOPS must be a whole number from 0 to 8.");
  }
  return Number(value);
}

const HEALTH_PATHS = new Set(["/api/health", "/health"]);

const ipCounts = new Map<string, { count: number; windowStart: number }>();
/** Networks counted at once; the oldest goes first when full. Lowered only by tests. */
let countedCap = MAX_COUNTED_ADDRESSES;

// Cleanup stale entries every 2 minutes
setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS * 2;
  for (const [ip, entry] of ipCounts) {
    if (entry.windowStart < cutoff) ipCounts.delete(ip);
  }
}, 120_000);

async function rateLimiterImpl(app: FastifyInstance) {
  const limit = async (req: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    // Health checks stay exempt from accounting, but still advertise the
    // policy so automated clients see consistent headers on every response.
    if (HEALTH_PATHS.has(req.url.split("?")[0])) {
      reply.header("RateLimit-Limit", String(MAX_REQUESTS));
      reply.header("RateLimit-Remaining", String(MAX_REQUESTS));
      reply.header("RateLimit-Reset", String(Math.ceil(WINDOW_MS / 1_000)));
      return;
    }

    // One network counts once (an IPv6 caller by its /64), and the map has an upper size.
    const ip = addressKeyOf(req.ip);
    let entry = ipCounts.get(ip);

    if (!entry || now - entry.windowStart > WINDOW_MS) {
      entry = { count: 0, windowStart: now };
      setCounted(ipCounts, ip, entry, countedCap);
    }

    entry.count++;

    const resetSeconds = Math.max(
      1,
      Math.ceil((entry.windowStart + WINDOW_MS - now) / 1_000),
    );
    const remaining = Math.max(0, MAX_REQUESTS - entry.count);

    reply.header("RateLimit-Limit", String(MAX_REQUESTS));
    reply.header("RateLimit-Remaining", String(remaining));
    reply.header("RateLimit-Reset", String(resetSeconds));

    if (entry.count > MAX_REQUESTS) {
      reply.header("Retry-After", String(resetSeconds));
      if (isWalletRequest(req.url)) return reply.status(429).send({ error: "rate_limited" });
      return reply.status(429).send({
        error: "rate_limited",
        message: `Too many requests (${MAX_REQUESTS}/min). Try again later.`,
      });
    }
  };
  app.addHook("onRequest", limit);
}

// This hook is intentionally global. Fastify encapsulates ordinary registered
// plugins, which would otherwise keep it from applying to sibling API routes.
// Match the established non-encapsulated pattern used by apiGate.
(rateLimiterImpl as any)[Symbol.for("skip-override")] = true;
(rateLimiterImpl as any)[Symbol.for("fastify.display-name")] = "rateLimiter";

export const rateLimiter = rateLimiterImpl;

/** Test-only state reset. */
export function __resetRateLimitState(): void {
  ipCounts.clear();
  countedCap = MAX_COUNTED_ADDRESSES;
}

/** Test-only: a small cap of counted networks, so its eviction can be seen through the limiter. */
export function __setRateLimitCountedCapForTest(cap: number): void {
  countedCap = cap;
}
