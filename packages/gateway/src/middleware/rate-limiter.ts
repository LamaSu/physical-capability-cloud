/**
 * Global rate limiter middleware — Fastify plugin.
 *
 * Counts every path except the health checks, per network and per minute, in one of two
 * allowances that never touch each other:
 *
 * - the files of the pages: 3,000 a minute. A file of the pages is a GET or HEAD that the
 *   dashboard's static handler or its page fallback answers, decided by the matched route:
 *   server.ts marks the static routes and the fallback with PAGE_FILE_MARK. A first visit to
 *   one page loads dozens of files, so they would otherwise use up the allowance of the API.
 * - everything else: 200 a minute. The API, /mcp, the stream routes, the sockets,
 *   /.well-known/, every other method, and addresses that only look like a file
 *   (/api/x.css, /mcp/x.js, /sse/x.png, /.well-known/x.json).
 *
 * A call outside the files of the pages whose key (`Authorization: Bearer pcc_…`) the server
 * proved a short while ago (proven-keys.ts) counts for that key instead: 600 a minute, from any
 * address, and its calls never touch the address's count. A key the server doesn't know (yet)
 * counts for its address and is refused there before anything is looked up; when the gate then
 * proves it, that call is given back to the address.
 *
 * All have the same upper size, sweep and refusal (429 with Retry-After), and the
 * RateLimit-* headers name the allowance that counted the call. Route-specific limits
 * (provisioning, SIWE verify, SSE, etc.) are handled by the more granular limiters in
 * security-hardening.ts.
 *
 * The IP is Fastify's `req.ip` counted by `addressKeyOf` (an IPv6 caller by its /64), which follows `trustedProxySetting()` below: the
 * gateway trusts exactly as many X-Forwarded-For hops as there are real proxies
 * in front of it, so an entry the caller writes into that header is never used.
 * With PCC_OUTER_PROXY the outermost proxy is also trusted only from its own
 * networks, so a caller who reaches an inner proxy directly is counted by its
 * own address.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { isWalletRequest } from "../services/telemetry-privacy.js";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { addressKeyOf, MAX_COUNTED_ADDRESSES, setCounted } from "./address-key.js";
import { CLOUDFLARE_NETWORKS } from "./cloudflare-networks.js";
import { isKeyProven, onKeyProven, presentedKeyHash, sweepProvenKeys } from "./proven-keys.js";

const WINDOW_MS = 60_000; // 1 minute
const MAX_REQUESTS = 200; // per IP per window
const MAX_PAGE_FILE_REQUESTS = 3_000; // files of the pages, per IP per window
const MAX_PROVEN_KEY_REQUESTS = 600; // per proven key per window, from any address

/**
 * The route config key that puts a route in the allowance of the files of the pages. Its value
 * is `true` (every GET and HEAD of the route is a file) or a function of the path (for the page
 * fallback, which answers unmatched paths: true where it answers with a page or a file).
 */
export const PAGE_FILE_MARK = "pccPageFile";
export type PageFileMark = true | ((path: string) => boolean);

declare module "fastify" {
  interface FastifyContextConfig {
    /** The rate limiter counts this route's GET and HEAD as files of the pages (PAGE_FILE_MARK). */
    pccPageFile?: PageFileMark;
  }
}

const MAX_PROXY_HOPS = 8;

/**
 * The value for Fastify's `trustProxy`: how many proxies stand in front of the
 * gateway, read from PCC_TRUSTED_PROXY_HOPS (a whole number, 0 to 8). Fastify
 * then takes the client address that the last of those proxies appended, and
 * ignores every X-Forwarded-For entry to the left of it.
 *
 * Production has to set it: without it the gateway does not start, because no
 * default is right for every deployment. Outside production an unset value is 0
 * (the socket address). With PCC_OUTER_PROXY it is a function that also checks
 * the outermost proxy's address (proxyTrustOf below).
 */
export function trustedProxySetting(env: NodeJS.ProcessEnv = process.env): number | ((address: string, hop: number) => boolean) {
  return proxyTrustOf(env).trust;
}

function proxyHopsOf(env: NodeJS.ProcessEnv): number {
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

/** How the gateway trusts the proxies in front of it, as the start reports it. */
export interface ProxyTrust {
  /** Proxies counted in front of the gateway (PCC_TRUSTED_PROXY_HOPS). */
  hops: number;
  /** Whether the outermost counted proxy is trusted only from the networks of PCC_OUTER_PROXY. */
  outerChecked: boolean;
  /** The value for Fastify's `trustProxy`. */
  trust: number | ((address: string, hop: number) => boolean);
}

/** The three forms of PCC_OUTER_PROXY, as a refusal names them. */
const OUTER_PROXY_FORMS =
  "Give `cloudflare`, the outer proxy's networks separated by commas (such as 192.0.2.0/24, 2001:db8::/32), or `any` alone (the outermost proxy trusted by its place alone, right only where nothing but that proxy can reach the one behind it).";

/** Whether PCC_OUTER_PROXY is the word `any` alone. */
function isOuterProxyAny(raw: string): boolean {
  return raw.trim().toLowerCase() === "any";
}

/**
 * Reads PCC_OUTER_PROXY: the word `cloudflare` and/or networks (`192.0.2.0/24, 2001:db8::/32`),
 * separated by commas (`any` alone is handled by proxyTrustOf, never here). Refuses, by the setting's name and the entry's place, anything that is
 * not one of those; never falls back to trusting by place alone.
 */
export function outerProxyNetworksOf(raw: string): BlockList {
  const list = new BlockList();
  const entries = raw.split(",").map((e) => e.trim()).filter((e) => e !== "");
  if (entries.length === 0) {
    throw new Error("PCC_OUTER_PROXY is set but names no network: give `cloudflare` or networks such as 192.0.2.0/24, or unset it.");
  }
  entries.forEach((entry, i) => {
    if (entry.toLowerCase() === "cloudflare") {
      for (const network of CLOUDFLARE_NETWORKS) addNetwork(list, network);
      return;
    }
    if (entry.toLowerCase() === "any") {
      throw new Error(`PCC_OUTER_PROXY entry ${i + 1} cannot be read: \`any\` stands alone, never beside \`cloudflare\` or a network.`);
    }
    if (!entry.includes("/") && !entry.includes(".") && !entry.includes(":")) {
      throw new Error(`PCC_OUTER_PROXY entry ${i + 1} is not a known word: the words are \`cloudflare\` and, alone, \`any\`.`);
    }
    if (!addNetwork(list, entry)) {
      throw new Error(`PCC_OUTER_PROXY entry ${i + 1} cannot be read as a network (address/prefix, such as 192.0.2.0/24 or 2001:db8::/32).`);
    }
  });
  return list;
}

function addNetwork(list: BlockList, network: string): boolean {
  const match = /^([^/\s]+)\/(\d{1,3})$/.exec(network);
  if (!match) return false;
  const [, address = "", prefixText = ""] = match;
  const prefix = Number(prefixText);
  if (isIPv4(address) && prefix <= 32) list.addSubnet(address, prefix, "ipv4");
  else if (isIPv6(address) && prefix <= 128) list.addSubnet(address, prefix, "ipv6");
  else return false;
  return true;
}

/** Whether `address` (IPv4, IPv6, or IPv4 in its IPv6 form) lies in `list`. */
export function inNetworks(list: BlockList, address: string): boolean {
  const bare = address.trim().split("%", 1)[0] ?? "";
  if (isIPv4(bare)) return list.check(bare, "ipv4");
  // BlockList checks an IPv4 address in its IPv6 form (::ffff:a.b.c.d, ::ffff:hhhh:hhhh) against the IPv4 networks.
  return isIPv6(bare) && list.check(bare, "ipv6");
}

/**
 * The proxies in front of the gateway. With PCC_OUTER_PROXY the outermost counted proxy is
 * trusted only when its own address, as the proxy behind it reported it, lies in those networks;
 * otherwise that address is the caller's. A call through every proxy is then counted by the
 * visitor's address. These settings decide how calls are counted, not who may call.
 */
export function proxyTrustOf(env: NodeJS.ProcessEnv = process.env): ProxyTrust {
  const hops = proxyHopsOf(env);
  const outer = env.PCC_OUTER_PROXY;
  if (outer === undefined) {
    if (hops >= 2 && env.NODE_ENV === "production") {
      throw new Error(`PCC_OUTER_PROXY is not set: production with PCC_TRUSTED_PROXY_HOPS of 2 or more needs it. ${OUTER_PROXY_FORMS}`);
    }
    return { hops, outerChecked: false, trust: hops };
  }
  if (hops < 2) {
    throw new Error("PCC_OUTER_PROXY needs PCC_TRUSTED_PROXY_HOPS of 2 or more: it checks the outermost of several proxies; unset it with fewer.");
  }
  if (isOuterProxyAny(outer)) return { hops, outerChecked: false, trust: hops };
  const networks = outerProxyNetworksOf(outer);
  const outerHop = hops - 1;
  // Fastify calls this from the socket (hop 0) leftwards through X-Forwarded-For.
  const trust = (address: string, hop: number) => hop < outerHop || (hop === outerHop && inNetworks(networks, address));
  return { hops, outerChecked: true, trust };
}

/** What the start logs about the proxies: how many are counted, and whether the outer one is checked. */
export function logProxyTrust(log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }, t: ProxyTrust): void {
  log.info({ proxiesCounted: t.hops, outerProxyChecked: t.outerChecked }, "[proxy] Proxies counted in front of the gateway");
  if (t.hops >= 2 && !t.outerChecked) {
    log.warn({ proxiesCounted: t.hops }, "[proxy] The outer proxy is trusted by its place alone; PCC_OUTER_PROXY limits it to its networks.");
  }
}

const HEALTH_PATHS = new Set(["/api/health", "/health"]);

const ipCounts = new Map<string, { count: number; windowStart: number }>();
const pageFileCounts = new Map<string, { count: number; windowStart: number }>();
const provenKeyCounts = new Map<string, { count: number; windowStart: number }>();
/** Networks counted at once; the oldest goes first when full. Lowered only by tests. */
let countedCap = MAX_COUNTED_ADDRESSES;
/** The two allowances per window. Lowered only by tests. */
let apiLimit = MAX_REQUESTS;
let pageFileLimit = MAX_PAGE_FILE_REQUESTS;
let provenKeyLimit = MAX_PROVEN_KEY_REQUESTS;

// Cleanup stale entries every 2 minutes
setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS * 2;
  sweepProvenKeys();
  for (const counts of [ipCounts, pageFileCounts, provenKeyCounts]) {
    for (const [ip, entry] of counts) {
      if (entry.windowStart < cutoff) counts.delete(ip);
    }
  }
}, 120_000);

/** Whether the matched route marks this call as a file of the pages (GET and HEAD only). */
function isPageFile(req: FastifyRequest, path: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const mark = req.routeOptions?.config?.[PAGE_FILE_MARK];
  if (mark === true) return true;
  return typeof mark === "function" && mark(path) === true;
}

async function rateLimiterImpl(app: FastifyInstance) {
  const limit = async (req: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    const path = req.url.split("?")[0];
    // Health checks stay exempt from accounting, but still advertise the
    // policy so automated clients see consistent headers on every response.
    if (HEALTH_PATHS.has(path)) {
      reply.header("RateLimit-Limit", String(apiLimit));
      reply.header("RateLimit-Remaining", String(apiLimit));
      reply.header("RateLimit-Reset", String(Math.ceil(WINDOW_MS / 1_000)));
      return;
    }

    const pageFile = isPageFile(req, path);
    const keyHash = pageFile ? null : presentedKeyHash(req);
    const provenKey = keyHash !== null && isKeyProven(keyHash, now);
    const counts = pageFile ? pageFileCounts : provenKey ? provenKeyCounts : ipCounts;
    const max = pageFile ? pageFileLimit : provenKey ? provenKeyLimit : apiLimit;

    // One network counts once (an IPv6 caller by its /64), a proven key by its hash; each map has an upper size.
    const ip = provenKey ? keyHash : addressKeyOf(req.ip);
    let entry = counts.get(ip);

    if (!entry || now - entry.windowStart > WINDOW_MS) {
      entry = { count: 0, windowStart: now };
      setCounted(counts, ip, entry, countedCap);
    }

    entry.count++;
    if (keyHash !== null && !provenKey) {
      const counted = entry;
      // Never below zero; a window that has turned since is a fresh entry and stays untouched.
      onKeyProven(req, () => { counted.count = Math.max(0, counted.count - 1); });
    }

    const resetSeconds = Math.max(
      1,
      Math.ceil((entry.windowStart + WINDOW_MS - now) / 1_000),
    );
    const remaining = Math.max(0, max - entry.count);

    reply.header("RateLimit-Limit", String(max));
    reply.header("RateLimit-Remaining", String(remaining));
    reply.header("RateLimit-Reset", String(resetSeconds));

    if (entry.count > max) {
      reply.header("Retry-After", String(resetSeconds));
      if (isWalletRequest(req.url)) return reply.status(429).send({ error: "rate_limited" });
      return reply.status(429).send({
        error: "rate_limited",
        message: pageFile
          ? `Too many page files (${max}/min). Try again later.`
          : provenKey
            ? `Too many requests for this key (${max}/min). Try again later.`
            : `Too many requests (${max}/min). Try again later.`,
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
  pageFileCounts.clear();
  provenKeyCounts.clear();
  provenKeyLimit = MAX_PROVEN_KEY_REQUESTS;
  countedCap = MAX_COUNTED_ADDRESSES;
  apiLimit = MAX_REQUESTS;
  pageFileLimit = MAX_PAGE_FILE_REQUESTS;
}

/** Test-only: a small cap of counted networks, so its eviction can be seen through the limiter. */
export function __setRateLimitCountedCapForTest(cap: number): void {
  countedCap = cap;
}

/** Test-only: smaller allowances (API, files of the pages, proven key), so each refusal can be reached quickly. */
export function __setRateLimitMaxForTest(api: number, pageFiles: number, provenKey: number = MAX_PROVEN_KEY_REQUESTS): void {
  apiLimit = api;
  pageFileLimit = pageFiles;
  provenKeyLimit = provenKey;
}
