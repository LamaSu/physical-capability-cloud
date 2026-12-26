/**
 * Security Hardening Plugin — Structural security fixes.
 *
 * Registers: CORS restriction, body limits, SSE connection caps,
 * telemetry emit restriction, and security response headers.
 *
 * Separate from security-monitor.ts (event-night detection/telemetry)
 * to avoid merge conflicts during parallel development.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { isIrBindablePath } from "../mcp/dashboard-ir.js";
import { PAID_CALL_LIMITS, PAID_CALL_WINDOW_MS, __resetPaidCallBudgetForTest } from "../services/paid-call-budget.js";
import { projectIrRead } from "../mcp/dashboard-ir-read-projection.js";
import { addressKeyOf, MAX_COUNTED_ADDRESSES, setCounted } from "./address-key.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Static HTML served at an alias, so its CSP follows the actual file. */
    cspStaticHtmlPath?: string;
    /** Gateway-rendered HTML with executable inline scripts. */
    cspInlineScripts?: boolean;
    /** Route owns its CSP, including script and framing restrictions. */
    cspOwnPolicy?: boolean;
  }
}

// ── CORS Allowlist ──────────────────────────────────────────────────────────

/** The site's own origins: allowed to make credentialed requests in every mode. */
const SITE_ORIGINS = new Set([
  "https://capability.network",
  "https://lamasu.github.io",   // GitHub Pages landing site — feedback form POSTs to /api/feedback
]);

/** Local development origins: allowed only when NODE_ENV is development or test. */
const DEVELOPMENT_ORIGINS = new Set([
  "http://localhost:5173",      // Vite dev server
  "http://localhost:3200",      // Local gateway
  "http://127.0.0.1:5173",
  "http://127.0.0.1:3200",
]);

/** Whether `origin` is a local development origin and the gateway runs in development or test mode. */
export function isDevelopmentOrigin(origin: string): boolean {
  const mode = process.env.NODE_ENV;
  return (mode === "development" || mode === "test") && DEVELOPMENT_ORIGINS.has(origin);
}

/** Whether `origin` may make credentialed requests in the current mode. */
export function isAllowedOrigin(origin: string): boolean {
  return SITE_ORIGINS.has(origin) || isDevelopmentOrigin(origin);
}

const ALLOWED_ORIGINS = { has: isAllowedOrigin };

/**
 * Strict CORS origin validator.
 * Returns the origin if it's in our allowlist, false otherwise.
 */
export function corsOriginValidator(
  origin: string | undefined,
  cb: (err: Error | null, allow: boolean | string) => void,
) {
  // No origin = same-origin request (e.g., curl, server-to-server) → allow
  if (!origin) return cb(null, true);

  if (ALLOWED_ORIGINS.has(origin)) {
    return cb(null, origin);
  }

  // Reject unknown origins for credentialed requests
  return cb(null, false);
}

/** The gateway's CORS options before row 37, unchanged: the credentialed allowlist above. */
export const CORS_ALLOWLIST_OPTIONS = Object.freeze({
  origin: corsOriginValidator,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-PCC-API-Key", "X-PCC-Session", "X-Request-ID"],
  maxAge: 86400, // Cache preflight for 24h
});

/** Credential-less READ access for the governed GenUI view (row 37; operator item 109(b)).
 *  The IR kit fetches PCC's public read routes with credentials:"omit"
 *  (mcp/dashboard-ir-browser-entry.ts) from the MCP App domain or a host's sandbox origin
 *  (which can even be the opaque "null"). So it needs `Access-Control-Allow-Origin` and
 *  NOTHING else:
 *  - never Allow-Credentials, so no cookie-authenticated response is ever readable cross-origin;
 *  - GET only.
 *  "*" is safe here because these routes are public and the response is never credentialed. */
export const CORS_IR_READ_OPTIONS = Object.freeze({
  origin: "*",
  credentials: false,
  methods: ["GET"],
  allowedHeaders: ["Accept"],
  maxAge: 86400,
});

/** The marker corsDelegator puts on a GET it grants the credential-less wildcard: the IR path. */
const IR_CORS_READ = Symbol.for("pcc.irCorsReadPath");

/** onSend hook (registered at the ROOT, so it wraps every route). A response to a GET that
 *  received the CORS wildcard is replaced by the server-side IR projection: only the fields the
 *  closed IR reads (projectIrRead). The raw body's other fields (operator addresses, precise
 *  locations, physical addresses) never reach a cross-origin script (astra #562 r1 F1).
 *  - A non-200 response becomes "{}": the view only needs the status.
 *  - An unparseable payload also becomes "{}": fail closed, never the raw bytes.
 *  - Unmarked requests (allowlisted origins, no Origin, everything else) are untouched. */
export async function irCorsReadProjection(
  req: { method: string },
  reply: { statusCode: number; header: (name: string, value: string) => unknown },
  payload: unknown,
): Promise<unknown> {
  const path = (req as unknown as Record<symbol, unknown>)[IR_CORS_READ];
  if (typeof path !== "string" || req.method !== "GET") return payload;
  reply.header("content-type", "application/json; charset=utf-8");
  if (reply.statusCode === 503 && payload === '{"error":"wallet_link_unavailable"}') return payload;
  if (reply.statusCode !== 200) return "{}";
  let body: unknown;
  try {
    body = JSON.parse(typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : "");
  } catch {
    return "{}";
  }
  return JSON.stringify(projectIrRead(path, body));
}

/** Per-request CORS options for @fastify/cors's `delegator`. Every request gets
 *  CORS_ALLOWLIST_OPTIONS exactly as before, with ONE exception: an Origin outside the
 *  allowlist making a GET (or the CORS preflight for a GET) of a route the closed IR can bind to
 *  (isIrBindablePath). That gets CORS_IR_READ_OPTIONS. Methods other than GET, routes outside
 *  the IR bind registry, reserved routes and encoded or dotted paths keep the allowlist (so an
 *  unknown origin gets no CORS headers at all). */
export function corsDelegator(
  req: { headers: Record<string, string | string[] | undefined>; method: string; url: string },
  cb: (err: Error | null, options: typeof CORS_ALLOWLIST_OPTIONS | typeof CORS_IR_READ_OPTIONS) => void,
): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const preflightForGet = req.method === "OPTIONS" && req.headers["access-control-request-method"] === "GET";
    if ((req.method === "GET" || preflightForGet) && isIrBindablePath(path)) {
      // Mark the GET: its response must be the server-side IR projection (irCorsReadProjection),
      // never the raw body (astra #562 r1 F1).
      if (req.method === "GET") (req as unknown as Record<symbol, unknown>)[IR_CORS_READ] = path;
      return cb(null, CORS_IR_READ_OPTIONS);
    }
  }
  return cb(null, CORS_ALLOWLIST_OPTIONS);
}

// ── SSE Connection Limiter ──────────────────────────────────────────────────

const sseConnectionsPerIp = new Map<string, number>();
const MAX_SSE_PER_IP = 20;

export function canOpenSSE(ip: string): boolean {
  ip = addressKeyOf(ip);
  const count = sseConnectionsPerIp.get(ip) ?? 0;
  return count < MAX_SSE_PER_IP;
}

export function trackSSEOpen(ip: string): void {
  ip = addressKeyOf(ip);
  const count = sseConnectionsPerIp.get(ip) ?? 0;
  sseConnectionsPerIp.set(ip, count + 1);
}

export function trackSSEClose(ip: string): void {
  ip = addressKeyOf(ip);
  const count = sseConnectionsPerIp.get(ip) ?? 0;
  if (count <= 1) {
    sseConnectionsPerIp.delete(ip);
  } else {
    sseConnectionsPerIp.set(ip, count - 1);
  }
}

// Cleanup stale entries every 5 minutes
setInterval(() => {
  for (const [ip, count] of sseConnectionsPerIp) {
    if (count <= 0) sseConnectionsPerIp.delete(ip);
  }
}, 300_000);

// ── API Key Provisioning Rate Limiter ───────────────────────────────────────

const provisionAttempts = new Map<string, { count: number; windowStart: number }>();
const PROVISION_LIMIT = 5;       // max provisions per IP
const PROVISION_WINDOW_MS = 3600_000; // 1 hour

export function canProvision(ip: string): boolean {
  ip = addressKeyOf(ip);
  const now = Date.now();
  const entry = provisionAttempts.get(ip);

  if (!entry || now - entry.windowStart > PROVISION_WINDOW_MS) {
    setCounted(provisionAttempts, ip, { count: 1, windowStart: now });
    return true;
  }

  if (entry.count >= PROVISION_LIMIT) {
    return false;
  }

  entry.count++;
  return true;
}

// ── SIWE Verify Rate Limiter ────────────────────────────────────────────────
// Prevents unthrottled SIWE signature replay / brute force on /api/auth/verify.
// 30 attempts per IP per minute is generous for legit users, tight for attackers.

const siweVerifyAttempts = new Map<string, { count: number; windowStart: number }>();
const SIWE_VERIFY_LIMIT = 30;
const SIWE_VERIFY_WINDOW_MS = 60_000; // 1 minute

export function canSiweVerify(ip: string): boolean {
  ip = addressKeyOf(ip);
  const now = Date.now();
  const entry = siweVerifyAttempts.get(ip);
  if (!entry || now - entry.windowStart > SIWE_VERIFY_WINDOW_MS) {
    setCounted(siweVerifyAttempts, ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= SIWE_VERIFY_LIMIT) return false;
  entry.count++;
  return true;
}

// ── Anonymous A2A discovery limiter ──────────────────────────────────────────
// POST /a2a/tasks/send lets UNAUTHENTICATED callers run the discovery skill
// (pcc-discover / discover_capability) so a third-party host can find PCC
// capabilities with no PCC credential on it at all (coord #1667). The reads are
// the same ones behind the already-public GET /api/capabilities*, so the data
// exposure is nil — but every tasks/send stores a task in the gateway's
// in-memory a2aTasks map until TTL prune. Public must not mean unbounded, or
// anonymous discovery becomes a way to fill gateway memory. 60/min/IP is far
// more than a polling agent needs and far less than a memory-fill needs.

const anonA2aDiscoverAttempts = new Map<string, { count: number; windowStart: number }>();
const ANON_A2A_DISCOVER_LIMIT = 60;
const ANON_A2A_DISCOVER_WINDOW_MS = 60_000; // 1 minute

export function canAnonA2aDiscover(ip: string): boolean {
  ip = addressKeyOf(ip);
  const now = Date.now();
  const entry = anonA2aDiscoverAttempts.get(ip);
  if (!entry || now - entry.windowStart > ANON_A2A_DISCOVER_WINDOW_MS) {
    setCounted(anonA2aDiscoverAttempts, ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= ANON_A2A_DISCOVER_LIMIT) return false;
  entry.count++;
  return true;
}

/** Test hook — clears the anonymous-discovery window so suites don't bleed into each other. */
export function __resetAnonA2aDiscoverForTest(): void {
  anonA2aDiscoverAttempts.clear();
}

// Bounds onboarding-chat messages per address. Every POST counts, including
// refused messages; each model call is counted again in the paid-call budget.
const onboardChatAttempts = new Map<string, { count: number; windowStart: number }>();
const ONBOARD_CHAT_LIMIT = 20;
const ONBOARD_CHAT_WINDOW_MS = 600_000;

export function canOnboardChat(ip: string): boolean {
  ip = addressKeyOf(ip);
  const now = Date.now();
  const entry = onboardChatAttempts.get(ip);
  if (!entry || now - entry.windowStart > ONBOARD_CHAT_WINDOW_MS) {
    setCounted(onboardChatAttempts, ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= ONBOARD_CHAT_LIMIT) return false;
  entry.count++;
  return true;
}

// The onboarding chat's model calls are counted in the shared paid-call budget
// (services/paid-call-budget.ts): each model call, for the caller and for the
// process. These names stay for the routes and tests that read them.
export const ONBOARD_CHAT_GLOBAL_LIMIT = PAID_CALL_LIMITS.onboard_chat;
export const ONBOARD_CHAT_GLOBAL_WINDOW_MS = PAID_CALL_WINDOW_MS;

/** Test hook — clears the per-address window and the chat's paid-call counts. */
export function __resetOnboardChatForTest(): void {
  onboardChatAttempts.clear();
  __resetPaidCallBudgetForTest("onboard_chat");
}

// Cleanup stale onboarding-chat entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of onboardChatAttempts) {
    if (now - entry.windowStart > ONBOARD_CHAT_WINDOW_MS) {
      onboardChatAttempts.delete(ip);
    }
  }
}, 120_000);

// Cleanup stale SIWE entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of siweVerifyAttempts) {
    if (now - entry.windowStart > SIWE_VERIFY_WINDOW_MS) {
      siweVerifyAttempts.delete(ip);
    }
  }
}, 120_000);

// ── Broker / dispatcher role check ──────────────────────────────────────────
//
// BROKER_OPERATORS env var (comma-separated wallet addresses or operator IDs)
// lists callers that are allowed to assign work to OTHER operators (e.g. assign
// a request node to a specific kernel operator). Everyone else can only act on
// their own behalf.
//
// Set in Railway: BROKER_OPERATORS=0xabc...,broker@example.com

export function isBrokerOperator(operatorId: string | undefined | null): boolean {
  if (!operatorId) return false;
  const raw = process.env.BROKER_OPERATORS ?? "";
  const set = new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return set.has(operatorId.toLowerCase());
}

// ── Generic per-caller rate limiter ─────────────────────────────────────────
//
// Used for any endpoint that needs throttling beyond the SIWE/provision specific
// limiters. Tracks per (operatorId, endpointKey) tuple.

const callerRateMap = new Map<string, { count: number; windowStart: number }>();
let maxCountedCallers = MAX_COUNTED_ADDRESSES;

/** Test hook: clears the per-caller windows and sets their upper size (the default when omitted). */
export function __resetCallerRateForTest(limits?: { maxCallers?: number }): void {
  callerRateMap.clear();
  maxCountedCallers = limits?.maxCallers ?? MAX_COUNTED_ADDRESSES;
}

/** Test hook: how many caller windows are kept right now. */
export function __callerRateCountForTest(): number {
  return callerRateMap.size;
}

export function checkCallerRate(
  operatorId: string,
  endpointKey: string,
  limit: number,
  windowMs: number,
): boolean {
  const key = `${operatorId}::${endpointKey}`;
  const now = Date.now();
  const entry = callerRateMap.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    setCounted(callerRateMap, key, { count: 1, windowStart: now }, maxCountedCallers);
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

// Cleanup stale rate-limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of callerRateMap) {
    if (now - entry.windowStart > 3_600_000) callerRateMap.delete(key);
  }
}, 300_000);

// Cleanup stale entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of provisionAttempts) {
    if (now - entry.windowStart > PROVISION_WINDOW_MS) {
      provisionAttempts.delete(ip);
    }
  }
}, 600_000);

// ── Security Response Headers ───────────────────────────────────────────────

// Static HTML with executable inline scripts. The React SPA shell (including
// /index.html) needs no inline script permission.
export const INLINE_SCRIPT_HTML_PATHS = new Set([
  "/commentary.html",
  "/driver-capture.html",
  "/driver.html",
  "/install.html",
  "/landing.html",
  "/onboard.html",
  "/operator-capture.html",
  "/operator-status.html",
  "/operator.html",
  "/order.html",
  "/pizza-llm-agent-prompt.html",
  "/pizza-llm-bootstrap.html",
  "/pizza-observability.html",
  "/pizza-onboard-driver.html",
  "/pizza-onboard-shop.html",
  "/pizza-onboard-user.html",
  "/ui-kit/v1/shell.html",
  "/ui-kit/v1/example-manifests/demo-snapshot.html",
]);

export async function securityHeaders(app: FastifyInstance) {
  app.addHook("onSend", async (req: FastifyRequest, reply: FastifyReply) => {
    // Prevent clickjacking
    reply.header("X-Frame-Options", "DENY");
    // Prevent MIME type sniffing
    reply.header("X-Content-Type-Options", "nosniff");
    // XSS protection (legacy but still useful)
    reply.header("X-XSS-Protection", "1; mode=block");
    // Referrer policy
    reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    // Permissions policy (disable dangerous browser features)
    reply.header(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), payment=(self)",
    );
    // HSTS (enforce HTTPS) — 1 year, include subdomains
    if (process.env.NODE_ENV === "production") {
      reply.header(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains; preload",
      );
    }
    // Only explicitly opted-in routes may supply their own policy. Other route
    // headers cannot weaken the global CSP; all other security headers still apply.
    if (req.routeOptions.config.cspOwnPolicy === true && reply.hasHeader("Content-Security-Policy")) return;

    // Content Security Policy
    const htmlPath = req.routeOptions.config.cspStaticHtmlPath ?? req.url.split("?")[0]!;
    const inlineScripts = process.env.NODE_ENV !== "production" || (
      (req.routeOptions.config.cspInlineScripts === true || INLINE_SCRIPT_HTML_PATHS.has(htmlPath)) &&
      String(reply.getHeader("content-type") ?? "").startsWith("text/html")
    );
    reply.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        inlineScripts ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",   // inline styles used by dashboard
        "img-src 'self' data: https:",
        "font-src 'self' https://fonts.gstatic.com",
        // The dashboard may read Base Sepolia's public RPC (the /fund page's chain reads), and no other chain's.
        "connect-src 'self' https://capability.network https://*.posthog.com https://*.sentry.io wss://capability.network https://sepolia.base.org",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; "),
    );
  });
}

// ── Telemetry Emit Restriction ──────────────────────────────────────────────

/** Only allow telemetry emit from operators/admins, not arbitrary users */
export function isTelemetryEmitAllowed(req: FastifyRequest): boolean {
  // Must have an API key (not just a session)
  const apiKeyId = (req as any).apiKeyId;
  const operatorId = (req as any).operatorId;

  // Only operators with API keys can emit telemetry
  return !!(apiKeyId && operatorId);
}

// ── Body Size Limits ────────────────────────────────────────────────────────

/** Recommended Fastify body limit options */
export const BODY_LIMIT_OPTIONS = {
  bodyLimit: 1_048_576, // 1 MB default
};

/** Routes that need larger body limits (file uploads, etc.) */
export const LARGE_BODY_ROUTES = new Set([
  "/api/relay/*/camera/frame",
  "/api/evidence/upload",
]);
