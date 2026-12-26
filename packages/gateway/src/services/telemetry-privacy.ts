import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Privacy rules for the gateway-wide sinks that see every request: the write-audit
 * hook and the Fastify request logger. The request logger records, for every route,
 * the method, the route pattern, the status and the duration (requestLogSerializer).
 *
 * Anyone can post to the public telemetry sink (`/api/feedback`), and a query string, a path segment or a
 * User-Agent can carry a token or an email. So for a request that targets the
 * sink, or merely imitates it (`/api/feedback//token-abc`, `/api/%66eedback`),
 * these sinks record only the registered route path, or the canonical sink path
 * when no route matched, and never the caller's IP, User-Agent or raw URL.
 */

/** The public telemetry sink's path. Any request path that begins with it is treated as the sink. */
export const TELEMETRY_SINK_PATH = "/api/feedback";

/** The request path alone: no query or fragment, percent-decoded where possible, lower-cased, repeated slashes collapsed. */
export function canonicalRequestPath(rawUrl: string): string {
  const path = rawUrl.split(/[?#]/, 1)[0] ?? "";
  return decodePathEscapes(path).toLowerCase().replace(/\/{2,}/g, "/");
}

/**
 * Percent-decodes a path. A malformed escape anywhere must not keep the rest from
 * decoding, or `/api/%66eedback/%E0%A4%A/…` would escape the sink rules (#458
 * round 4). So when the whole path doesn't decode, each run of escapes is decoded
 * on its own, and a run that still fails keeps only its ASCII escapes decoded.
 */
function decodePathEscapes(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-7][0-9a-fA-F])/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      }
    });
  }
}

/** Whether a request targets, or imitates, the public telemetry sink. */
export function isTelemetrySinkRequest(rawUrl: string): boolean {
  return canonicalRequestPath(rawUrl).startsWith(TELEMETRY_SINK_PATH);
}

/** Wallet ceremony requests and lookalikes never expose URL parameters to sinks. */
export function isWalletRequest(rawUrl: string): boolean {
  let path = rawUrl.replace(/^[A-Z]+\s+/, "");
  if (/^https?:\/\//i.test(path)) {
    try { path = new URL(path).pathname; } catch { return false; }
  }
  const canonical = canonicalRequestPath(path);
  return canonical === "/api/wallets" || canonical.startsWith("/api/wallets/");
}

/** Sensitive sinks record a route template; other URLs retain the existing logging policy. */
export function auditableUrl(rawUrl: string, routeUrl: string | undefined): string {
  if (isWalletRequest(rawUrl)) return routeUrl || "/api/wallets";
  return isTelemetrySinkRequest(rawUrl) ? (routeUrl || TELEMETRY_SINK_PATH) : rawUrl;
}

interface LoggedRequest {
  method?: string;
  url?: string;
  routeOptions?: { url?: string };
  /** Present on a request and never logged. */
  ip?: string;
  hostname?: string;
  headers?: Record<string, unknown>;
  socket?: { remotePort?: number } | null;
}

interface LoggedReply {
  statusCode?: number;
  request?: LoggedRequest;
}

/** What the request log names a request that matched no registered route: a fixed word, never its path. */
export const UNROUTED = "(unrouted)";

/**
 * The route a request log line names: the registered route pattern (`/api/jobs/:id`), never
 * the raw URL, so no query text and no record id from a path reaches the log. A request that
 * matched no route is named by a fixed value: the sensitive prefix it imitates, or UNROUTED.
 */
export function loggedRoute(rawUrl: string, routeUrl: string | undefined): string {
  if (routeUrl && routeUrl !== "*") return routeUrl;
  if (isWalletRequest(rawUrl)) return "/api/wallets";
  if (isTelemetrySinkRequest(rawUrl)) return TELEMETRY_SINK_PATH;
  return UNROUTED;
}

/**
 * The request log keeps the method and the route pattern of every request. No query text,
 * no caller address, port, host or header is logged. The rate limits read the caller's
 * address from the request itself, so they are not affected.
 */
export function requestLogSerializer(req: LoggedRequest): Record<string, unknown> {
  return { method: req.method, url: loggedRoute(req.url ?? "", req.routeOptions?.url) };
}

/** The "request completed" line: status, method and route pattern (Fastify adds responseTime, the duration). */
export function replyLogSerializer(reply: LoggedReply): Record<string, unknown> {
  const req = reply.request;
  return {
    statusCode: reply.statusCode,
    ...(req ? { method: req.method, url: loggedRoute(req.url ?? "", req.routeOptions?.url) } : {}),
  };
}

/** Fastify's default not-found message, "Route GET:/raw/url?query not found". */
const NOT_FOUND_MESSAGE = /^Route ([A-Z]+):.* not found$/s;

/**
 * pino logMethod hook: Fastify's default not-found handler writes the raw URL into its message.
 * The message is rewritten to carry the method only.
 */
function logMethod(this: unknown, args: unknown[], method: (...a: unknown[]) => void): void {
  const last = args.length - 1;
  const message = args[last];
  if (typeof message === "string") {
    const match = NOT_FOUND_MESSAGE.exec(message);
    if (match) args[last] = `Route ${match[1]}:${UNROUTED} not found`;
  }
  method.apply(this, args);
}

/** The gateway's logger options (server.ts): pino at its default level, with the route-only serializers. */
export const GATEWAY_LOGGER_OPTIONS = {
  serializers: { req: requestLogSerializer, res: replyLogSerializer },
  hooks: { logMethod },
};

/**
 * onRequest hook: an unrouted sensitive-path lookalike gets a fixed 404
 * here, before Fastify's default not-found handler can log
 * "Route <method>:<raw url> not found" with the caller's path in it.
 */
export async function telemetryLookalikeHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.is404 && (isTelemetrySinkRequest(request.url) || isWalletRequest(request.url))) {
    await reply.code(404).send({ error: "not_found" });
  }
}
