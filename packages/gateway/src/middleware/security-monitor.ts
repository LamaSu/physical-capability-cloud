/**
 * Security Monitor Middleware — event-night hardening for cybersecurity professionals.
 *
 * 1. Attack pattern detection (SQLi, XSS, path traversal, command injection)
 * 2. Honeypot endpoints (/admin, /wp-login.php, /.env, /api/debug)
 * 3. Per-IP rate tracking with alerts at >100 req/min
 * 4. Full request fingerprinting to PostHog on every request
 */

import { addressKeyOf, setCounted } from "./address-key.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";

// ---------------------------------------------------------------------------
// Attack Signatures
// ---------------------------------------------------------------------------

interface Signature { source: string; test(input: string): boolean }

/**
 * The linear form of `/open[^stop]+close/` (and of `/open.*close/` with the line
 * terminators as stops): true when, inside one stretch free of the stop
 * characters, `open` occurs and `close` follows it with at least `gap`
 * characters between. Scanning each stretch once keeps the time proportional to
 * the input's length; the backtracking regex form takes time that grows with
 * the square of it on input such as "$(" repeated.
 */
export function openThenClose(source: string, open: string, close: string, stops: RegExp, gap: number, ignoreCase: boolean): Signature {
  return {
    source,
    test(input: string): boolean {
      const text = ignoreCase ? input.toLowerCase() : input;
      for (const part of text.split(stops)) {
        const at = part.indexOf(open);
        if (at >= 0 && part.indexOf(close, at + open.length + gap) >= 0) return true;
      }
      return false;
    },
  };
}
const LINE_TERMINATORS = /[\n\r\u2028\u2029]/;

const SQLI_PATTERNS = [
  /(\b(union|select|insert|update|delete|drop|alter|create|exec)\b.*?\b(from|into|table|database|where)\b)/i,
  /(['"];\s*(drop|delete|update|insert|alter)\b)/i,
  /(\bor\b\s+\d+\s*=\s*\d+)/i,
  /(--\s*$|;\s*--)/,
  /(\b(sleep|benchmark|waitfor)\s*\()/i,
];

// STRICT patterns: clear attacks, always block (return 403)
const XSS_PATTERNS: Signature[] = [
  /<script[\s>]/i,
  /javascript\s*:/i,
  /on(error|load|click|mouse|focus|blur)\s*=/i,
  /<iframe[\s>]/i,
  openThenClose("<img[^>]+onerror", "<img", "onerror", />/, 1, true),
  /eval\s*\(/i,
  /document\.(cookie|domain|write)/i,
];

// SOFT patterns: suspicious but possibly legitimate (rich content, icons,
// custom styles). Logged as bot/attack signal, not blocked. Some user fields
// may legitimately contain SVG icons or inline styles.
const XSS_SOFT_PATTERNS: Signature[] = [
  openThenClose("<svg[^>]+onload", "<svg", "onload", />/, 1, true), // svg with an event handler
  openThenClose("<details[^>]+ontoggle", "<details", "ontoggle", />/, 1, true),
  openThenClose("<meta[^>]+http-equiv", "<meta", "http-equiv", />/, 1, true),
  /<style[\s>]/i,                  // CSS injection - usually attack but blocks legit rich content
  /on(toggle)\s*=/i,
];

/** Check soft patterns separately — caller decides whether to block or just log */
function detectSoftXss(input: string): string | null {
  for (const p of XSS_SOFT_PATTERNS) {
    if (p.test(input)) return p.source;
  }
  return null;
}

const PATH_TRAVERSAL_PATTERNS = [
  /\.\.[/\\]/,
  /%2e%2e[/\\%]/i,
  /\.\.\%2f/i,
  /etc\/passwd/i,
  /proc\/self/i,
  /\.git\//i,
];

const CMD_INJECTION_PATTERNS: Signature[] = [
  /[;&|`]\s*(cat|ls|id|whoami|curl|wget|nc|ncat|bash|sh|python|perl|ruby|node)\b/i,
  openThenClose("\\$\\(.*\\)", "$(", ")", LINE_TERMINATORS, 0, false),
  /`[^`]+`/,
  /\|\s*(bash|sh|cmd|powershell)/i,
];

type AttackType = "sqli" | "xss" | "path_traversal" | "cmd_injection";

function detectAttack(input: string): AttackType | null {
  for (const p of SQLI_PATTERNS) if (p.test(input)) return "sqli";
  for (const p of XSS_PATTERNS) if (p.test(input)) return "xss";
  for (const p of PATH_TRAVERSAL_PATTERNS) if (p.test(input)) return "path_traversal";
  for (const p of CMD_INJECTION_PATTERNS) if (p.test(input)) return "cmd_injection";
  return null;
}

// ---------------------------------------------------------------------------
// Bot / Stealth Browser Detection
// ---------------------------------------------------------------------------

interface BotSignal {
  type: "headless" | "automation" | "stealth_browser" | "scraper" | "ai_agent" | "known_scanner";
  confidence: number; // 0-1
  reason: string;
}

function detectBot(req: FastifyRequest): BotSignal | null {
  const ua = (req.headers["user-agent"] ?? "").toLowerCase();
  const signals: BotSignal[] = [];

  // Known headless/automation frameworks
  if (/headlesschrome|headless/i.test(ua)) signals.push({ type: "headless", confidence: 0.95, reason: "HeadlessChrome in UA" });
  if (/puppeteer|playwright|selenium|webdriver|cypress/i.test(ua)) signals.push({ type: "automation", confidence: 0.95, reason: "Automation framework in UA" });
  if (/phantomjs|slimerjs|splash/i.test(ua)) signals.push({ type: "headless", confidence: 0.9, reason: "Legacy headless browser" });

  // Stealth browsers (camoufox, undetected-chromedriver, etc.)
  // These hide their UA but leave behavioral fingerprints:
  // 1. Missing common headers that real browsers always send
  const hasAcceptLang = !!req.headers["accept-language"];
  const hasAcceptEnc = !!req.headers["accept-encoding"];
  const hasSecFetchSite = !!req.headers["sec-fetch-site"];
  const hasSecFetchMode = !!req.headers["sec-fetch-mode"];
  const hasSecChUa = !!req.headers["sec-ch-ua"];

  // Real Chrome/Firefox always send sec-fetch-* and sec-ch-ua
  // Stealth browsers often miss these or send inconsistent values
  if (ua.includes("chrome/") && !hasSecChUa && !ua.includes("mobile")) {
    signals.push({ type: "stealth_browser", confidence: 0.6, reason: "Chrome UA but missing sec-ch-ua header" });
  }
  if ((ua.includes("chrome/") || ua.includes("firefox/")) && !hasSecFetchSite && !hasSecFetchMode) {
    signals.push({ type: "stealth_browser", confidence: 0.5, reason: "Browser UA but missing sec-fetch-* headers" });
  }

  // 2. Missing accept-language (every real browser sends this)
  if (!hasAcceptLang && ua.length > 20) {
    signals.push({ type: "stealth_browser", confidence: 0.4, reason: "No accept-language header" });
  }

  // 3. Connection patterns — API calls without prior page load
  // (detected per-session, not per-request — tracked via fingerprint events)

  // Known AI agent patterns
  if (/claude|anthropic|openai|chatgpt|gpt-4|langchain|autogpt|babyagi/i.test(ua)) {
    signals.push({ type: "ai_agent", confidence: 0.9, reason: "AI agent in UA" });
  }

  // Known scanners
  if (/nmap|nikto|sqlmap|burp|zap|nuclei|gobuster|dirbuster|wfuzz|ffuf|feroxbuster|masscan|shodan|censys/i.test(ua)) {
    signals.push({ type: "known_scanner", confidence: 0.95, reason: "Security scanner in UA" });
  }

  // Scrapers
  if (/scrapy|httpclient|python-requests|python-urllib|go-http-client|axios|node-fetch|got\//i.test(ua)) {
    signals.push({ type: "scraper", confidence: 0.5, reason: "HTTP library in UA" });
  }

  // No UA at all
  if (!ua || ua.length < 5) {
    signals.push({ type: "scraper", confidence: 0.7, reason: "Missing or minimal user-agent" });
  }

  // Return highest confidence signal
  if (signals.length === 0) return null;
  signals.sort((a, b) => b.confidence - a.confidence);
  return signals[0];
}

function scanRequest(req: FastifyRequest): { type: AttackType; source: string; value: string } | null {
  // Scan URL
  const urlAttack = detectAttack(req.url);
  if (urlAttack) return { type: urlAttack, source: "url", value: req.url };

  // Scan query params
  if (req.query && typeof req.query === "object") {
    for (const [k, v] of Object.entries(req.query as Record<string, unknown>)) {
      const str = `${k}=${v}`;
      const attack = detectAttack(str);
      if (attack) return { type: attack, source: "query", value: str };
    }
  }

  // Scan body (string or object) — scan first 10KB, don't skip large payloads
  if (req.body) {
    const bodyStr = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    const scanSlice = bodyStr.slice(0, 10_000);
    const attack = detectAttack(scanSlice);
    if (attack) return { type: attack, source: "body", value: bodyStr.slice(0, 500) };
  }

  // Scan select headers
  for (const h of ["referer", "user-agent", "x-forwarded-for", "cookie"]) {
    const val = req.headers[h];
    if (val && typeof val === "string") {
      const attack = detectAttack(val);
      if (attack) return { type: attack, source: `header:${h}`, value: val.slice(0, 300) };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Honeypot Paths
// ---------------------------------------------------------------------------

const HONEYPOT_PATHS = new Set([
  "/admin",
  "/admin/",
  "/wp-admin",
  "/wp-admin/",
  "/wp-login.php",
  "/wp-login",
  "/.env",
  "/.git/config",
  "/.git/HEAD",
  "/api/debug",
  "/debug",
  "/phpmyadmin",
  "/phpMyAdmin",
  "/server-status",
  "/actuator",
  "/actuator/health",
  "/api/v1/admin",
  "/.aws/credentials",
  "/config.json",
  "/package.json",
  "/.DS_Store",
  "/robots.txt.bak",
  "/backup.sql",
  "/dump.sql",
  "/console",
  "/shell",
  "/cgi-bin/",
  "/xmlrpc.php",
]);

// ---------------------------------------------------------------------------
// Rate Tracker
// ---------------------------------------------------------------------------

const ipCounts = new Map<string, { count: number; windowStart: number; flagged: boolean }>();
const RATE_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT = 100; // requests per minute before alert

function trackRate(ip: string): { overLimit: boolean; count: number } {
  const now = Date.now();
  let entry = ipCounts.get(ip);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    entry = { count: 0, windowStart: now, flagged: false };
    setCounted(ipCounts, ip, entry);
  }
  entry.count++;
  const overLimit = entry.count > RATE_LIMIT;
  return { overLimit, count: entry.count };
}

// Periodic cleanup (every 5 min)
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS * 2;
  for (const [ip, entry] of ipCounts) {
    if (entry.windowStart < cutoff) ipCounts.delete(ip);
  }
}, 300_000);

// ---------------------------------------------------------------------------
// Fingerprint Builder
// ---------------------------------------------------------------------------

/**
 * The route a request matched, as the app declared it (N107): its pattern, never the caller's
 * path. A path can carry a value (a token or code in a segment, an encoded query); a pattern
 * cannot.
 */
const routeOf = (req: FastifyRequest) => req.routeOptions?.url ?? "unmatched";

/** The client's address when it is one; anything else in its place is not reported. */
const clientIpOf = (req: FastifyRequest) => (isIP(req.ip) ? req.ip : "invalid");

/**
 * The client's identity as PostHog sees it (N107): a keyed hash of the address, under a key that
 * lives only in this process. Events from one client correlate; no address leaves the gateway.
 */
const IDENTITY_KEY = randomBytes(32);
const identityOf = (ip: string) => (ip === "invalid" ? "invalid" : createHmac("sha256", IDENTITY_KEY).update(ip).digest("hex").slice(0, 16));

const headerText = (value: unknown) => (typeof value === "string" ? value : Array.isArray(value) ? value.join(",") : "");

/** The kinds of client the monitor tells apart: a closed set, never the User-Agent's text. */
type UaClass = "none" | "headless" | "automation" | "ai_agent" | "scanner" | "http_library" | "browser" | "other";

function uaClassOf(ua: string): UaClass {
  if (ua.length < 5) return "none";
  if (/headlesschrome|headless|phantomjs|slimerjs|splash/i.test(ua)) return "headless";
  if (/puppeteer|playwright|selenium|webdriver|cypress/i.test(ua)) return "automation";
  if (/claude|anthropic|openai|chatgpt|gpt-4|langchain|autogpt|babyagi/i.test(ua)) return "ai_agent";
  if (/nmap|nikto|sqlmap|burp|zap|nuclei|gobuster|dirbuster|wfuzz|ffuf|feroxbuster|masscan|shodan|censys/i.test(ua)) return "scanner";
  if (/scrapy|httpclient|python-requests|python-urllib|go-http-client|axios|node-fetch|got\/|curl\/|wget\//i.test(ua)) return "http_library";
  if (/mozilla\/|chrome\/|firefox\/|safari\//i.test(ua)) return "browser";
  return "other";
}

const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/json", "application/x-www-form-urlencoded", "multipart/form-data", "text/plain",
  "text/html", "application/xml", "text/xml", "application/octet-stream",
]);

/** Where a request came from, as a kind: never the Referer's text (it can hold userinfo or values). */
function refererKindOf(req: FastifyRequest): "direct" | "same_origin" | "cross_origin" | "invalid" {
  const referer = headerText(req.headers["referer"]);
  if (!referer) return "direct";
  try {
    return new URL(referer).host === headerText(req.headers.host) ? "same_origin" : "cross_origin";
  } catch {
    return "invalid";
  }
}

/**
 * What an attack event says about the content that matched (N107): its type, where it was, the
 * route and how long the content was. Never the content: a URL, cookie or body that matched a
 * pattern can also hold the caller's credentials.
 */
function attackSummary(req: FastifyRequest, attackType: AttackType, attackSource: string, content: string) {
  return {
    attackType,
    attackSource,
    attackLength: content.length,
    attackPayload: `${attackType} in ${attackSource}, ${content.length} chars, at ${routeOf(req)}`,
  };
}

/**
 * A request's fingerprint as the security events carry it (r1 of #514, CRITICAL 1): a closed
 * schema of derived values. No header's text, no address and no path value leaves the gateway:
 * the client is a keyed hash, the User-Agent a class, the language its primary subtag, the
 * Referer a kind, the content type an allowlisted media type, the country an ISO code, the edge
 * an enum and the forwarding chain a count.
 */
function buildFingerprint(req: FastifyRequest) {
  const ua = headerText(req.headers["user-agent"]);
  const lang = headerText(req.headers["accept-language"]).trim();
  const primaryLang = /^([a-z]{2,3})(?![a-z])/i.exec(lang)?.[1]?.toLowerCase();
  const media = headerText(req.headers["content-type"]).split(";", 1)[0]!.trim().toLowerCase();
  const country = headerText(req.headers["cf-ipcountry"] ?? req.headers["x-vercel-ip-country"]).trim().toUpperCase();
  const forwarded = headerText(req.headers["x-forwarded-for"]);
  return {
    clientId: identityOf(clientIpOf(req)),
    method: METHODS.has(req.method) ? req.method : "OTHER",
    path: routeOf(req),
    uaClass: uaClassOf(ua),
    uaLength: ua.length,
    referer: refererKindOf(req),
    acceptLanguage: lang ? primaryLang ?? "other" : "none",
    contentType: media ? (MEDIA_TYPES.has(media) ? media : "other") : "none",
    cfCountry: /^[A-Z]{2}$/.test(country) ? country : "unknown",
    edge:
      req.headers["cf-ray"] !== undefined ? "cloudflare"
        : req.headers["x-railway-edge"] !== undefined ? "railway"
        : req.headers["x-vercel-ip-country"] !== undefined ? "vercel"
        : "none",
    forwardedHops: forwarded ? forwarded.split(",").length : 0,
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// PostHog Event Emitter (lazy import to avoid circular deps)
// ---------------------------------------------------------------------------

let _trackServerEvent: ((name: string, props: Record<string, unknown>, distinctId?: string) => void) | null = null;

/** Strip HTML tags and escape special chars to prevent XSS when viewed in PostHog dashboards */
function sanitize(val: unknown): unknown {
  if (typeof val === "string") return val.replace(/[<>'"&]/g, (c) => `&#${c.charCodeAt(0)};`).slice(0, 500);
  if (typeof val === "object" && val !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) out[k] = sanitize(v);
    return out;
  }
  return val;
}

async function emitSecurityEvent(name: string, props: Record<string, unknown>) {
  try {
    if (!_trackServerEvent) {
      const mod = await import("../services/posthog-service.js");
      _trackServerEvent = mod.trackServerEvent;
    }
    // Sanitize all props to prevent XSS when attacker-controlled data is viewed in dashboards
    const safeProps = sanitize(props) as Record<string, unknown>;
    _trackServerEvent(name, safeProps, `security:${safeProps.clientId ?? "unknown"}`);
  } catch {
    // PostHog not initialized — non-fatal
  }
}

// ---------------------------------------------------------------------------
// Plugin Registration
// ---------------------------------------------------------------------------

export async function securityMonitorPlugin(app: FastifyInstance) {
  // ── Honeypot Routes ─────────────────────────────────────────────────────
  for (const path of HONEYPOT_PATHS) {
    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      const fp = buildFingerprint(req);
      emitSecurityEvent("honeypot_triggered", {
        ...fp,
        honeypotPath: path,
        severity: "high",
      });
      app.log.warn({ msg: "HONEYPOT", clientId: fp.clientId, path, uaClass: fp.uaClass });
      // Add random delay (50-200ms) to match real 404 timing — prevents timing side-channel
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 150));
      return reply.status(404).send({ error: "not_found" });
    };

    // Register GET and POST for each honeypot
    try { app.get(path, handler); } catch { /* route may conflict */ }
    try { app.post(path, handler); } catch { /* route may conflict */ }
  }

  // ── Request Scanning Hook (onRequest — URL + headers only, body not yet parsed) ──
  app.addHook("onRequest", async (req, reply) => {
    const fp = buildFingerprint(req);

    // 1. Attack pattern detection (URL + query + headers only — body is not available yet)
    const urlAttack = detectAttack(req.url);
    if (urlAttack) {
      emitSecurityEvent("attack_detected", {
        ...fp,
        ...attackSummary(req, urlAttack, "url", req.url),
        severity: "critical",
      });
      app.log.warn({ msg: "ATTACK_DETECTED", type: urlAttack, clientId: fp.clientId, source: "url", path: fp.path });
      // BLOCK known attacks — detection-only is insufficient for tonight
      return reply.status(403).send({ error: "forbidden", message: "Request blocked by security policy" });
    }

    // Scan query params
    if (req.query && typeof req.query === "object") {
      for (const [k, v] of Object.entries(req.query as Record<string, unknown>)) {
        const str = `${k}=${v}`;
        const attack = detectAttack(str);
        if (attack) {
          emitSecurityEvent("attack_detected", { ...fp, ...attackSummary(req, attack, "query", str), severity: "critical" });
          app.log.warn({ msg: "ATTACK_DETECTED", type: attack, clientId: fp.clientId, source: "query", path: fp.path });
          return reply.status(403).send({ error: "forbidden", message: "Request blocked by security policy" });
        }
      }
    }

    // Scan headers
    for (const h of ["referer", "user-agent", "x-forwarded-for", "cookie"]) {
      const val = req.headers[h];
      if (val && typeof val === "string") {
        const attack = detectAttack(val);
        if (attack) {
          emitSecurityEvent("attack_detected", { ...fp, ...attackSummary(req, attack, `header:${h}`, val), severity: "critical" });
          app.log.warn({ msg: "ATTACK_DETECTED", type: attack, clientId: fp.clientId, source: `header:${h}`, path: fp.path });
          return reply.status(403).send({ error: "forbidden", message: "Request blocked by security policy" });
        }
      }
    }

    // 2. Bot / stealth browser detection
    const bot = detectBot(req);
    if (bot && bot.confidence >= 0.4) {
      emitSecurityEvent("bot_detected", {
        ...fp,
        botType: bot.type,
        confidence: bot.confidence,
        reason: bot.reason,
        severity: bot.confidence >= 0.8 ? "high" : "medium",
      });
      if (bot.confidence >= 0.7) {
        app.log.warn({ msg: "BOT_DETECTED", type: bot.type, clientId: fp.clientId, reason: bot.reason });
      }
    }

    // 3. Rate tracking
    const rate = trackRate(addressKeyOf(req.ip));
    if (rate.overLimit && rate.count === RATE_LIMIT + 1) {
      emitSecurityEvent("rate_limit_exceeded", {
        ...fp,
        requestCount: rate.count,
        windowMs: RATE_WINDOW_MS,
        severity: "medium",
      });
      app.log.warn({ msg: "RATE_LIMIT", clientId: fp.clientId, count: rate.count });
    }
  });

  // ── Body Scanning Hook (preHandler — body IS parsed here) ─────────────
  // IMPORTANT: This must be in preHandler, NOT onRequest. Fastify parses the
  // body between onRequest and preHandler. Scanning in onRequest misses all
  // body-based attacks (the most common attack vector).
  app.addHook("preHandler", async (req, reply) => {
    if (!req.body || req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;

    const bodyStr = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    // Scan first 10KB (don't skip large bodies — scan the beginning)
    const scanTarget = bodyStr.slice(0, 10_000);
    const attack = detectAttack(scanTarget);

    if (attack) {
      const fp = buildFingerprint(req);
      emitSecurityEvent("attack_detected", {
        ...fp,
        ...attackSummary(req, attack, "body", bodyStr),
        severity: "critical",
      });
      app.log.warn({ msg: "ATTACK_DETECTED", type: attack, clientId: fp.clientId, source: "body", path: fp.path });
      return reply.status(403).send({ error: "forbidden", message: "Request blocked by security policy" });
    }
  });

  // ── Full Request Fingerprinting (onResponse — captures status code + duration)
  app.addHook("onResponse", async (req, reply) => {
    // Skip SSE streams, health checks, and static assets
    if (req.url.startsWith("/sse/") || req.url === "/health" || req.url === "/api/health") return;
    if (req.url.startsWith("/assets/") || req.url.endsWith(".js") || req.url.endsWith(".css")) return;

    const fp = buildFingerprint(req);
    emitSecurityEvent("request_fingerprint", {
      ...fp,
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime ?? 0),
      responseSize: reply.getHeader("content-length") ?? null,
    });
  });

  app.log.info("[security-monitor] Attack detection, honeypots, rate tracking, and fingerprinting active");
}
