/**
 * Scope Checker middleware — API key scope validation against endpoint requirements.
 *
 * Attaches an `onRequest` hook after apiGate in createGateway, before body parsing
 * and route-level onRequest hooks. apiGate has already resolved the principal
 * on authenticated routes: either req.apiKeyId (an API key), or just
 * req.userId with no req.apiKeyId (a SIWE wallet session, which proves identity
 * but carries no scopes). Endpoint scope requirements come from TWO sources that
 * both ALWAYS apply:
 *
 *   - DEFAULT_SCOPE_REQUIREMENTS, the hardcoded built-in rules. These are a
 *     floor: nothing in the endpointScopes table can remove or weaken one.
 *   - The endpointScopes table (cached 5 minutes) — rows ADD requirements on
 *     top of the defaults; they never replace them.
 *
 * For a request, the most-specific matching default rule and the most-specific
 * matching table-row rule are found independently (same matcher, same
 * specificity ordering as before: fewer wildcards = more specific). The caller
 * must satisfy EACH rule that matched — not just one of them.
 *
 * Behaviour:
 *   - Requests without a principal are not checked; a wallet session holds no scopes.
 *   - Wildcard scope ("*") grants access to every endpoint except a write under /api/escrow or
 *     /api/fiat-ramp, which needs the settlement scope or admin (SETTLEMENT_SCOPE).
 *   - MONEY-PATH routes (MONEY_PATH_PREFIXES) are DEFAULT-DENY for MUTATING
 *     methods (POST/PUT/PATCH/DELETE): if NEITHER a default NOR a row rule
 *     matches, access is REFUSED. A new money-moving route is therefore closed
 *     the moment it is added, rather than silently open until someone
 *     remembers a rule. Money-path READS stay open — the dashboard does GET
 *     /api/escrow and no GET requirement covers it; the exposure closed here
 *     is funds MOVEMENT.
 *   - All other routes remain open-by-default when NEITHER layer matches, for a wallet
 *     session and for a key holding a broad role scope (BROAD_SCOPES). A key holding only
 *     narrow scopes is refused there, except on SELF_ROUTES (who it is, its own keys).
 *   - If a requirement exists and the caller lacks all required scopes → 403.
 *
 * Returns 403 with a descriptive error including the required scopes.
 *
 * ── Why the default-deny is for narrow keys, and not global ───────
 * Most authenticated routes have no requirement entry, and self-service keys
 * (operator:basic) and wallet sessions use them, so refusing every unlisted
 * route would refuse the dashboard and the published tools. A key that holds
 * only narrow scopes, such as the contributor keys `routes/contributors.ts`
 * issues (["contributor:read","contributor:write","schedule:read","schedule:publish"]),
 * reaches only the routes whose rules name its scopes, plus SELF_ROUTES.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { nonCanonicalTargetReason, NON_CANONICAL_REFUSAL } from "./canonical-request-target.js";
import { getRepos } from "../db.js";
import { parseStoredScopes, SELF_SERVICE_OPERATOR_SCOPE } from "../auth/key-scopes.js";
import { ownIdentityOfKey } from "../auth/api-key-auth.js";
import { SERVER_SPEND_MONEY_PATHS } from "../services/server-spend.js";
export { SELF_SERVICE_OPERATOR_SCOPE, SELF_SERVICE_KEY_SCOPES } from "../auth/key-scopes.js";

// ── The right to settle ──────────────────────────────────────────

/**
 * The right to call the escrow and money-ramp writes. It is its own scope: the operator scope runs
 * a shop and does not carry it, and neither does "*". Only a key made for a wallet the call proved,
 * and that stands on PCC_SETTLEMENT_OPERATORS, receives it (settlementGrantFor); no route lets a
 * caller choose its own scopes. It counts only while that wallet stays on the list
 * (getCallerScopes). Escrow writes that sign on chain still need the admin secret
 * (escrowRelayTarget in routes/escrow.ts); this scope does not replace it.
 */
export const SETTLEMENT_SCOPE = "settlement";
/** The scopes that open a write under SETTLEMENT_WRITE_PREFIXES. */
const MONEY_SCOPES = [SETTLEMENT_SCOPE, "admin"];
/** Where a write moves money for whoever holds the right to settle; "*" does not stand for it here. */
const SETTLEMENT_WRITE_PREFIXES = ["/api/escrow/", "/api/fiat-ramp/"];

/** The setting that lists the wallets whose keys receive the right to settle. */
export const SETTLEMENT_OPERATORS_SETTING = "PCC_SETTLEMENT_OPERATORS";

export type SettlementGrant =
  | { granted: true }
  | { granted: false; reason: "wallet_not_proven" | "setting_unset" | "setting_malformed" | "wallet_not_listed" };

/**
 * Whether a key made now for `provenWallet` receives the right to settle. `provenWallet` is the
 * wallet the call proved (provenOwnerAddress in routes/provision.ts), never one the caller only
 * named. The setting is a comma-separated list of 0x addresses; when it is unset or empty nobody
 * receives the right, and when one entry is not an address nobody does either.
 */
export function settlementGrantFor(provenWallet: string | null): SettlementGrant {
  if (!provenWallet || !/^0x[0-9a-fA-F]{40}$/.test(provenWallet)) return { granted: false, reason: "wallet_not_proven" };
  const entries = (process.env[SETTLEMENT_OPERATORS_SETTING] ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return { granted: false, reason: "setting_unset" };
  if (entries.some((e) => !/^0x[0-9a-fA-F]{40}$/.test(e))) return { granted: false, reason: "setting_malformed" };
  return entries.some((e) => e.toLowerCase() === provenWallet.toLowerCase())
    ? { granted: true }
    : { granted: false, reason: "wallet_not_listed" };
}

// ── Default Scope Requirements ───────────────────────────────────

const DEFAULT_SCOPE_REQUIREMENTS: Array<{
  method: string;
  pattern: string;
  scopes: string[];
}> = [
  // Operator endpoints — manage kernels, submit evidence
  { method: "POST",   pattern: "/api/operator/jobs/*/receipt",       scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "GET",    pattern: "/api/operator/jobs/*/receipt",       scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "POST",   pattern: "/api/kernels/*",                    scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "PUT",    pattern: "/api/kernels/*",                    scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "POST",   pattern: "/api/evidence/*",                   scopes: ["operator", "verifier", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  // Requestor endpoints — browse, submit jobs, build contracts
  { method: "POST",   pattern: "/api/negotiate/*",                  scopes: ["requestor", "operator", "agent", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "POST",   pattern: "/api/jobs/*",                       scopes: ["requestor", "operator", "agent", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "POST",   pattern: "/api/build/*",                      scopes: ["requestor", "operator", "agent", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  // Verifier endpoints — attestations on specific jobs
  { method: "POST",   pattern: "/api/jobs/*/attestations/*",        scopes: ["verifier", "admin"] },
  // Admin endpoints — full access
  // "**", so nested admin routes (/api/admin/observability/…) need admin too (#490).
  { method: "*",      pattern: "/api/admin/**",                     scopes: ["admin"] },
  // Template author endpoints — publish templates
  { method: "POST",   pattern: "/api/templates/*",                  scopes: ["template_author", "operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "PUT",    pattern: "/api/templates/*",                  scopes: ["template_author", "operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  // Capability Kit authors (kits K1) — publish and fork kits
  { method: "POST",   pattern: "/api/kits",                         scopes: ["template_author", "admin"] },
  { method: "POST",   pattern: "/api/kits/*",                       scopes: ["template_author", "admin"] },
  { method: "POST",   pattern: "/api/kits/*/fork",                  scopes: ["template_author", "admin"] },
  { method: "POST",   pattern: "/api/kits/*/bindings",              scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "POST",   pattern: "/api/kits/*/bindings/*/withdraw",   scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  { method: "POST",   pattern: "/api/kits/*/**",                    scopes: ["template_author", "admin"] },
  // Auditor endpoints — read-only audit and compliance access
  { method: "GET",    pattern: "/api/audit/*",                      scopes: ["auditor", "admin"] },
  { method: "GET",    pattern: "/api/compliance/*",                 scopes: ["auditor", "operator", "admin", SELF_SERVICE_OPERATOR_SCOPE] },
  // ── Money path — WRITES move funds: the right to settle or the administrator (MONEY_SCOPES).
  // Neither the operator scope nor a "*" key opens them (see SETTLEMENT_WRITE_PREFIXES). Reads
  // stay without a rule so the dashboard can list them; deleting is the administrator's.
  { method: "POST",   pattern: "/api/escrow/**",                    scopes: MONEY_SCOPES },
  { method: "PUT",    pattern: "/api/escrow/**",                    scopes: MONEY_SCOPES },
  { method: "PATCH",  pattern: "/api/escrow/**",                    scopes: MONEY_SCOPES },
  { method: "DELETE", pattern: "/api/escrow/**",                    scopes: ["admin"] },
  { method: "POST",   pattern: "/api/fiat-ramp/**",                 scopes: MONEY_SCOPES },
  { method: "PUT",    pattern: "/api/fiat-ramp/**",                 scopes: MONEY_SCOPES },
  { method: "PATCH",  pattern: "/api/fiat-ramp/**",                 scopes: MONEY_SCOPES },
  { method: "DELETE", pattern: "/api/fiat-ramp/**",                 scopes: ["admin"] },
  // Spends of the server's own funds (services/server-spend.ts): the administrator's, or a caller's
  // for an order of its own, which the route decides from what the caller has proven.
  { method: "*",      pattern: "/api/faucet/**",                    scopes: ["admin"] },
  { method: "POST",   pattern: "/api/protocol/**",                  scopes: ["admin"] },
  { method: "POST",   pattern: "/api/settlement/submit",            scopes: ["admin"] },
  { method: "POST",   pattern: "/api/settlement/flush",             scopes: ["admin"] },
  { method: "POST",   pattern: "/api/settlement/release",           scopes: ["admin"] },
  { method: "POST",   pattern: "/api/settlement/resolve-dispute",   scopes: ["admin"] },
  { method: "POST",   pattern: "/api/capture/anchor",               scopes: ["admin"] },
  { method: "POST",   pattern: "/api/zk/anchor-starknet",           scopes: ["admin"] },
  { method: "POST",   pattern: "/api/verification/subnet-submit",   scopes: ["admin"] },
  // A signed-in wallet provisions for a kernel it operates; the route checks the operator and the spend limits.
  { method: "POST",   pattern: "/api/lit/provision",                scopes: ["operator", "admin", SELF_SERVICE_OPERATOR_SCOPE, "wallet-session"] },
];

export const DEFAULT_SCOPE_RULES = Object.freeze(DEFAULT_SCOPE_REQUIREMENTS.map((rule) =>
  Object.freeze({ ...rule, scopes: Object.freeze([...rule.scopes]) }),
));

/**
 * Route prefixes where a MISSING requirement means DENY rather than allow.
 *
 * Anything under these prefixes moves money or authorises movement of money, so
 * an unlisted route here is a bug, not an intentionally-public endpoint. Keep
 * this list and the money-path requirements above in sync.
 */
const MONEY_PATH_PREFIXES = ["/api/escrow/", "/api/fiat-ramp/", "/api/settlement/", ...SERVER_SPEND_MONEY_PATHS];

/** Methods that can move funds. Default-deny applies to these only. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function isMoneyPath(path: string): boolean {
  return MONEY_PATH_PREFIXES.some((p) => path === p.slice(0, -1) || path.startsWith(p));
}

/** A write that needs the right to settle or the administrator, whatever else the key holds. */
function isSettlementWrite(method: string, path: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase()) &&
    SETTLEMENT_WRITE_PREFIXES.some((p) => path === p.slice(0, -1) || path.startsWith(p));
}

/**
 * Scopes that carry a broad role. A key holding one keeps the open default on an authenticated route
 * with no rule; a key holding none of them (a contributor, verifier, auditor or template-author key)
 * is refused there, because nothing says such a key needs that route.
 */
const BROAD_SCOPES = new Set(["*", "admin", "operator", SELF_SERVICE_OPERATOR_SCOPE, "requestor", "agent"]);

/** Routes with no rule that every key may call about itself: who it is, and its own keys. */
const SELF_ROUTES: ReadonlyArray<{ method: string; pattern: string }> = [
  { method: "GET", pattern: "/api/auth/validate" },
  { method: "GET", pattern: "/api/auth/keys" },
  { method: "DELETE", pattern: "/api/auth/keys/*" },
  { method: "GET", pattern: "/api/agent/me" },
];

/**
 * True when the key holds scopes and all of them are narrow, and the route is not one of SELF_ROUTES.
 * A key with no scopes at all keeps the open default: keys stored with an empty list predate scopes.
 * Nobody is worse off with a key than without one: what the gate lets through without a credential
 * (isPublicRoute with this method) is open to a narrow key too.
 */
async function refusesNarrowKey(callerScopes: string[], method: string, url: string): Promise<boolean> {
  if (callerScopes.length === 0 || callerScopes.some((s) => BROAD_SCOPES.has(s))) return false;
  // Loaded when first needed: api-gate.ts reaches this module back through auth/siwe-auth.ts.
  // An offer's detail read is the gate's one public read that it authenticates as a private read once a
  // key is presented; it keeps the refusal.
  const { isPublicRoute, isOfferDetailRead } = await import("./api-gate.js");
  if (isPublicRoute(url, method) && !isOfferDetailRead(url, method)) return false;
  return !SELF_ROUTES.some((r) => matchRoute(method, url, r.method, r.pattern));
}

// ── Scope Cache ──────────────────────────────────────────────────

interface ScopeRequirement {
  method: string;  // HTTP method or "*"
  pattern: string; // route pattern with optional wildcards
  scopes: string[];
}

/**
 * Rows loaded from the endpointScopes table. These ADD to
 * DEFAULT_SCOPE_REQUIREMENTS — they never replace it. Empty until the DB has
 * rows (or is not ready yet), in which case only the defaults apply.
 */
let scopeCache: ScopeRequirement[] = [];
/** When the governance rows were last loaded SUCCESSFULLY; 0 means never. A failed read never sets it. */
let lastScopeCacheLoad = 0;
const SCOPE_CACHE_TTL = 300_000; // 5 minutes

/**
 * Refreshes `scopeCache` from the governance table.
 *
 * `scopeCache` holds ONLY the table's rows — never the hardcoded defaults.
 * DEFAULT_SCOPE_REQUIREMENTS is consulted unconditionally in the request hook
 * below, so a row can only ADD a requirement, never remove or weaken one.
 * The previous version swapped the defaults out entirely the moment the table
 * had any row — and the governance seed always writes some — which silently
 * dropped every built-in rule (kernels, evidence, negotiate, jobs, build,
 * admin, templates, audit, compliance) the moment that seed ran.
 */
function refreshScopeCache(): boolean {
  try {
    const rows = getRepos().governance.findAllEndpointScopes();
    scopeCache = rows.map((r) => ({
      method: r.method,
      pattern: r.routePattern,
      scopes: Array.isArray(r.requiredScopes) ? r.requiredScopes : [],
    }));
    lastScopeCacheLoad = Date.now();
    return true;
  } catch {
    // A failed read is never "fresh": the next request retries, and until a read succeeds the hook
    // refuses scoped keys (it cannot know which table rows apply), instead of treating the routes those
    // rows cover as unmatched. Neither an empty cache nor an old snapshot is served as current.
    return false;
  }
}

/** True when the governance rows are loaded and within the TTL (reloading them first if needed). */
function ensureScopeCacheReady(): boolean {
  if (lastScopeCacheLoad !== 0 && Date.now() - lastScopeCacheLoad <= SCOPE_CACHE_TTL) return true;
  return refreshScopeCache();
}

/**
 * Test-only: drop the cached rows so the next request re-reads them.
 *
 * The cache is module-level with a 5-minute TTL, so a suite that changes
 * what the governance table returns would otherwise assert against rows
 * loaded by an earlier test in the same file.
 */
export function __resetScopeCacheForTests(): void {
  scopeCache = [];
  lastScopeCacheLoad = 0;
}

// ── Route Matching ───────────────────────────────────────────────

/**
 * Convert a route pattern with wildcards to a regex.
 * "**" matches any sequence of path segments (including slashes).
 * "*" matches a single path segment (no slashes).
 */
function patternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  // Single pass with an alternation, so a replacement's OUTPUT is never
  // re-scanned by a later pass.
  //
  // The previous implementation chained two replaces:
  //     .replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*")
  // The second pass saw the "*" inside the ".*" the first pass had just
  // written and rewrote it to ".[^/]*", so "**" matched exactly one character
  // followed by a single segment — it could never cross a slash. "**" has
  // therefore never behaved as its docstring describes. Caught by the
  // money-path rules below, which are the first "**" patterns in this table.
  // A ":name" segment (the route syntax the governance rows use) matches exactly one non-empty
  // segment, as Fastify routes it; before, it was matched as literal text and never matched a path.
  const reStr = escaped.replace(/\*\*|\*|(?<=\/):[A-Za-z_][A-Za-z0-9_]*(?=\/|$)/g, (m) =>
    (m === "**" ? ".*" : m === "*" ? "[^/]*" : "[^/]+"));
  return new RegExp(`^${reStr}(?:\\?.*)?$`);
}

/** Wildcards in a pattern ("**", "*" and ":name" segments); fewer means more specific. */
function wildcardCount(pattern: string): number {
  return (pattern.match(/\*/g) ?? []).length + (pattern.match(/(?<=\/):[A-Za-z_][A-Za-z0-9_]*(?=\/|$)/g) ?? []).length;
}

/**
 * Returns true if the requirement matches the incoming request's method + URL.
 */
function matchRoute(
  reqMethod: string,
  reqUrl: string,
  ruleMethod: string,
  rulePattern: string,
): boolean {
  const path = reqUrl.split("?")[0];

  // Method check: "*" is a wildcard
  const methodMatches =
    ruleMethod === "*" || ruleMethod.toUpperCase() === reqMethod.toUpperCase();
  if (!methodMatches) return false;

  return patternToRegex(rulePattern).test(path);
}

/**
 * Most-specific matching rule in `rules` for this request, or undefined.
 * Specificity ranks by wildcard count — fewer wildcards = more specific —
 * the same ordering the single merged list used before defaults and table
 * rows were split into two lists checked independently (see the header).
 */
function firstMatch(
  rules: ScopeRequirement[],
  reqMethod: string,
  reqUrl: string,
): ScopeRequirement | undefined {
  const sorted = [...rules].sort((a, b) => wildcardCount(a.pattern) - wildcardCount(b.pattern));
  for (const rule of sorted) {
    if (matchRoute(reqMethod, reqUrl, rule.method, rule.pattern)) return rule;
  }
  return undefined;
}

// ── Scope Extraction ─────────────────────────────────────────────

/**
 * Extract scopes from the API key record; missing or unreadable scopes grant nothing.
 */
/**
 * What a rule names to admit a signed-in wallet without a key (the governance read rows). It is
 * matched only for such a caller; a key that lists it holds nothing by it.
 */
const WALLET_SESSION_SCOPE = "wallet-session";

export function getCallerScopes(req: FastifyRequest): string[] {
  if (!req.apiKeyId) return [];

  try {
    const keyRecord = getRepos().apiKeys.findById(req.apiKeyId);
    if (!keyRecord) return [];

    const scopes = parseStoredScopes(keyRecord.scopes).filter((s) => s !== WALLET_SESSION_SCOPE);
    // The right to settle counts only while the wallet the key holds by proof stands on
    // PCC_SETTLEMENT_OPERATORS: taking a wallet off the list, or clearing it, ends the right at once.
    if (scopes.includes(SETTLEMENT_SCOPE) && !settlementGrantFor(ownIdentityOfKey(keyRecord)).granted) {
      return scopes.filter((s) => s !== SETTLEMENT_SCOPE);
    }
    return scopes;
  } catch {
    // Non-fatal
  }

  return [];
}

/**
 * True only when the caller's API key lists the literal "admin" scope. The wildcard "*" does NOT count:
 * self-service keys hold only operator:basic. A caller without an API key is never an admin here.
 * The TMP task route's admin exception uses it (#6182).
 */
export function hasAdminScope(req: FastifyRequest): boolean {
  return getCallerScopes(req).includes("admin");
}

// ── Fastify Plugin ───────────────────────────────────────────────

const DOCS_URL = "https://capability.network/whitepaper.md";

/** Sends the 403 insufficient_scope refusal for a matched rule the caller fails. */
function denyMatchedRule(
  reply: FastifyReply,
  required: string[],
  callerScopes: string[],
  hasApiKey: boolean,
) {
  const base = `This endpoint requires one of the following scopes: ${required.join(", ")}.`;
  const message = hasApiKey
    ? `${base} Your API key has: ${callerScopes.join(", ") || "none"}.`
    : `${base} This route needs an API key — a wallet session alone carries no scopes.`;
  return reply.status(403).send({
    error: "insufficient_scope",
    message,
    required_scopes: required,
    caller_scopes: callerScopes,
    docs: DOCS_URL,
  });
}

async function scopeCheckerImpl(app: FastifyInstance) {
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    // A target the router would route differently is never judged (N105): scope rules match the raw
    // url, so it must equal the routed path. The server-level guard refuses it first; this is the backstop.
    if (nonCanonicalTargetReason(req.url) !== null) return reply.status(400).send(NON_CANONICAL_REFUSAL);
    if (!req.url.startsWith("/api/")) return;

    const rowsReady = ensureScopeCacheReady();

    // Public requests have no principal; a wallet session holds no scopes.
    if (!req.apiKeyId && req.userId == null) return;
    const hasApiKey = !!req.apiKeyId;
    const callerScopes = getCallerScopes(req);

    // "*" opens every route except a write that moves money (isSettlementWrite): there the key is
    // judged by the rules like any other, and "*" names neither settlement nor admin.
    const settlementWrite = isSettlementWrite(req.method, req.url.split("?")[0]);
    if (callerScopes.includes("*") && !settlementWrite) return;

    // Admin routes always need the admin scope, whatever the scope table holds (#490): an
    // endpoint_scopes row can add a requirement to an admin route, never weaken this one. Every
    // method, reads included. It needs no table, so it runs before the governance-load check below.
    if (req.url.split("?")[0].startsWith("/api/admin/") && !callerScopes.includes("admin")) {
      return reply.status(403).send({
        error: "insufficient_scope",
        message: "Admin routes need the admin scope.",
        required_scopes: ["admin"],
        caller_scopes: callerScopes,
        docs: DOCS_URL,
      });
    }

    // Fail closed: without the governance rows the checker cannot know which requirements apply to a
    // principal, so it refuses rather than judging against the defaults alone.
    if (!rowsReady) {
      return reply.status(503).send({
        error: "scope_requirements_unavailable",
        message: "Endpoint scope requirements could not be loaded. Try again shortly.",
      });
    }

    // DEFAULT_SCOPE_REQUIREMENTS is consulted UNCONDITIONALLY, and a table
    // row is matched separately against scopeCache — so a row can only ADD a
    // requirement (via matchedRow below) and never remove or weaken the one
    // in matchedDefault.
    let matchedDefault = firstMatch(DEFAULT_SCOPE_REQUIREMENTS, req.method, req.url);
    // Consent issuance needs authentication, but no default operator scope. Governance rows still apply.
    if (req.method === "POST" && req.url.split("?")[0] === "/api/kernels/registration-challenges" &&
        matchedDefault?.method === "POST" && matchedDefault.pattern === "/api/kernels/*") {
      matchedDefault = undefined;
    }
    const matchedRow = firstMatch(scopeCache, req.method, req.url);

    // The caller must satisfy EACH rule that matched — not just one of them.
    const matchingScopes = hasApiKey ? callerScopes : [WALLET_SESSION_SCOPE];
    for (const matched of [matchedDefault, matchedRow]) {
      if (!matched) continue;
      const hasScope = matched.scopes.some((s) => matchingScopes.includes(s));
      if (hasScope) continue;
      if (settlementWrite && hasApiKey && callerScopes.includes("*")) {
        return reply.status(403).send({
          error: "insufficient_scope",
          reason: "wildcard_not_settlement",
          message:
            `This write moves money and needs one of the following scopes: ${matched.scopes.join(", ")}. ` +
            "A key with \"*\" does not carry the right to settle; only a key made after a wallet sign-in, for a wallet on the settlement list, does.",
          required_scopes: matched.scopes,
          caller_scopes: callerScopes,
          docs: DOCS_URL,
        });
      }
      return denyMatchedRule(reply, matched.scopes, callerScopes, hasApiKey);
    }

    // Neither a default nor a row rule matched.
    //   - Money path → DENY. An unlisted route under /api/escrow, /api/fiat-ramp
    //     or /api/settlement is an oversight, and defaulting it open is how funds
    //     movement ended up reachable by any authenticated key.
    //   - Everything else → allow, preserving existing behaviour (see the header
    //     note on why the global flip is a separate, sweep-gated change).
    if (!matchedDefault && !matchedRow) {
      const path = req.url.split("?")[0];
      if (!isMoneyPath(path) || !MUTATING_METHODS.has(req.method.toUpperCase())) {
        if (!hasApiKey || !(await refusesNarrowKey(callerScopes, req.method, req.url))) return;
        return reply.status(403).send({
          error: "insufficient_scope",
          reason: "no_scope_rule",
          message:
            `This route has no scope rule, so a key limited to ${callerScopes.join(", ") || "no scopes"} cannot call it. ` +
            "Use a key with the operator scope, or sign in with your wallet.",
          required_scopes: ["operator", SELF_SERVICE_OPERATOR_SCOPE, "admin"],
          caller_scopes: callerScopes,
          docs: DOCS_URL,
        });
      }

      return reply.status(403).send({
        error: "insufficient_scope",
        message:
          "This money-path endpoint has no scope requirement configured and is " +
          "therefore denied by default. If this route is legitimate, add an " +
          "explicit requirement for it.",
        required_scopes: MONEY_SCOPES,
        caller_scopes: callerScopes,
        docs: DOCS_URL,
      });
    }

    // At least one rule matched and the caller satisfied every one of them.
    return;
  });
}

// scopeChecker must run as a NON-ENCAPSULATED plugin so its onRequest hook
// applies to sibling route plugins registered against the parent app. Without
// these symbols Fastify isolates the hook to this plugin's own scope — and
// since no routes are registered inside it, the hook fired for NOTHING and the
// entire scope/RBAC layer was inert.
//
// This is the identical defect fixed for apiGate in T1.5 (2026-04-29, see
// api-gate.ts and apigate-encapsulation.test.ts); the same fix was never
// applied here. idempotency, rate-limiter, tenant-context and trace-id all set
// this symbol — scope-checker was the one middleware that did not.
//
// Caught empirically: every deny-case in scope-checker-money-path.test.ts
// returned 200 instead of 403 because the hook never ran.
//
// Equivalent to wrapping with fastify-plugin(fn) without adding the dep.
(scopeCheckerImpl as unknown as Record<symbol, unknown>)[Symbol.for("skip-override")] = true;
(scopeCheckerImpl as unknown as Record<symbol, unknown>)[
  Symbol.for("fastify.display-name")
] = "scopeChecker";

export const scopeChecker = scopeCheckerImpl;
