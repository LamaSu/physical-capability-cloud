/**
 * Server-side PostHog analytics for the PCC Gateway.
 *
 * Only active when POSTHOG_API_KEY (or VITE_POSTHOG_KEY) is set in the
 * environment. Uses dynamic ESM import() so the gateway starts cleanly even if
 * posthog-node is not installed.
 *
 * Only declared fields leave the gateway, and only values that fit their kinds. Each event name
 * declares its fields with a kind each (EVENT_KINDS); every other property is dropped, a value
 * that does not fit its kind is dropped, and an event whose name is not declared is not sent. A
 * text value that holds an email, a wallet or an IP address is dropped as well, as a second net.
 * The distinct id is sent only for events whose id is a trace id, a kernel id or a keyed hash
 * (PSEUDONYMOUS_ID_EVENTS) and only when it has a form this server makes; every other event is
 * sent under the gateway's own id, because the caller's actor id can be an email or a wallet.
 */

import { isIP } from "node:net";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let posthog: any = null;

export function initPostHog(): void {
  const apiKey =
    process.env.POSTHOG_API_KEY || process.env.VITE_POSTHOG_KEY;
  if (!apiKey) return;
  // Fire-and-forget async init — gateway stays up even if import fails
  void (async () => {
    try {
      const { PostHog } = await import("posthog-node");
      posthog = new PostHog(apiKey, { host: "https://us.i.posthog.com" });
      console.log("[posthog] Server-side analytics initialised");
    } catch {
      /* posthog-node not installed — silent degrade */
    }
  })();
}

/** The fields a security-monitor fingerprint holds (middleware/security-monitor.ts buildFingerprint); only those in FINGERPRINT_KINDS are sent. */
export const FINGERPRINT = [
  "clientId", "method", "path", "uaClass", "uaLength", "referer", "acceptLanguage",
  "contentType", "cfCountry", "edge", "forwardedHops", "timestamp", "severity",
] as const;

const ONBOARDING_STAGES = ["provision", "discover", "build", "fund", "submit", "settle"] as const;
const OPERATOR_STAGES = [
  "kernel_created", "device_registered", "adapter_ready", "capability_published", "test_job_passed", "verified_run",
] as const;
/**
 * The kind of a declared field. A value that does not fit its field's kind is not sent:
 * - `id`: an id in a form this server makes: a UUID, or a lowercase prefix, `_` or `-`, and 16 to 64 hex digits
 *   (a trace id `tr_<hex>`), or the field's own `form`; a caller's slug or a name with a number does not fit;
 * - `hash`: a keyed hash of 16 hex digits, a transaction hash or Merkle root of 64, or a content id (`Qm…`, `bafy…`, `bafk…`);
 * - `int`: a whole number from `min` to `max`;
 * - `bool`: true or false;
 * - `word`: one of `words`; with `other`, any other value is sent as "other";
 * - `route`: a route pattern as the app declared it, never a caller's path;
 * - `given`: whether a text was given (sent as true or false, never the text);
 * - `length`: the length class of a text ("none", "short" up to 80, "medium" up to 500, "long"), never the text.
 */
export type FieldKind =
  | { kind: "id"; form?: RegExp }
  | { kind: "hash" }
  | { kind: "int"; min: number; max: number }
  | { kind: "bool" }
  | { kind: "word"; words: readonly string[]; other?: true }
  | { kind: "route" }
  | { kind: "given" }
  | { kind: "length" };
type Fields = Readonly<Record<string, FieldKind>>;

const ID: FieldKind = { kind: "id" };
const HASH: FieldKind = { kind: "hash" };
const BOOL: FieldKind = { kind: "bool" };
const ROUTE: FieldKind = { kind: "route" };
const GIVEN: FieldKind = { kind: "given" };
const int = (min: number, max: number): FieldKind => ({ kind: "int", min, max });
const word = (words: readonly string[], other?: true): FieldKind => (other ? { kind: "word", words, other } : { kind: "word", words });
const SEVERITY = word(["low", "medium", "high", "critical"]);
const HTTP_STATUS = int(100, 599);

/** The fingerprint fields that leave the gateway, with their kinds (values built by middleware/security-monitor.ts buildFingerprint). */
const FINGERPRINT_KINDS = {
  clientId: HASH,
  method: word(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "OTHER"]),
  path: ROUTE,
  uaClass: word(["none", "headless", "automation", "ai_agent", "scanner", "http_library", "browser", "other"]),
  uaLength: int(0, 100_000),
  referer: word(["direct", "same_origin", "cross_origin", "invalid"]),
  contentType: word([
    "none", "other", "application/json", "application/x-www-form-urlencoded", "multipart/form-data", "text/plain",
    "text/html", "application/xml", "text/xml", "application/octet-stream",
  ]),
  edge: word(["cloudflare", "railway", "vercel", "none"]),
  forwardedHops: int(0, 64),
  severity: SEVERITY,
} as const satisfies Fields;

const ONBOARDING_KINDS = { trace_id: ID, route: ROUTE, status: HTTP_STATUS } as const satisfies Fields;
/** The feedback id as routes/feedback.ts rid("fb") makes it. */
const FEEDBACK_ID: FieldKind = { kind: "id", form: /^fb-[0-9a-z]{1,12}-[0-9a-z]{1,8}$/ };
const OPERATOR_KINDS = { kernel_id: ID, device_id: ID, capability_id: ID, job_id: ID } as const satisfies Fields;

/**
 * Each event's fields and their kinds. A field cannot be declared without a kind. No field holds
 * free text: where a text was the point, its length class or whether it was given is sent.
 */
export const EVENT_KINDS = {
  job_submitted: {
    kernelId: ID, capabilityType: GIVEN, external: BOOL,
    reason: word([
      "queue_only", "emergency_stop", "policy_unavailable", "not_local", "no_configured_local_kernel", "no_kernel_signer",
      "local_run_not_authorized", "no_device_selected",
    ], true),
  },
  kernel_registered: { kernelId: ID },
  escrow_funded: {},
  marketplace_listing_created: { listingId: ID },
  marketplace_order_placed: { orderId: ID, listingId: ID, quantity: int(1, 1_000_000) },
  api_key_provisioned: { capability: GIVEN, ed25519_keypair_source: word(["byok", "none"]) },
  zk_proof_anchored: { type: word(["merkle_root", "proof"]), merkleRoot: HASH, proofId: GIVEN, txHash: HASH, mock: BOOL },
  feedback_filed: {
    feedback_id: FEEDBACK_ID,
    type: word(["bug", "friction", "idea", "comment", "difficulty", "suggestion"], true),
    http_status: HTTP_STATUS, error_code: GIVEN, trace_id: ID, agent_kind: GIVEN, severity: SEVERITY, log_count: int(0, 1_000),
  },
  attempt_reported: {
    attempt_id: ID, session_id: ID,
    phase: word(["prerequisites", "identify", "intake", "research", "build", "register", "verify", "operate", "publish", "session", "other"], true),
    outcome: word(["ok", "failed", "blocked", "skipped", "budget_stop", "abandoned", "in_progress", "unknown"], true),
    duration_ms: int(0, 7 * 24 * 3_600_000),
    harness: word(["claude-code", "codex", "pcc-hosted", "other"], true),
    device_class: word(["lab_instrument", "robot", "printer", "process_agent", "other"], true),
    tokens_source: word(["self_reported", "harness", "metered", "unknown"], true),
    has_proposal: BOOL,
  },
  agent_report_filed: { report_id: ID, trace_id: ID, agent_kind: GIVEN, last_error_code: GIVEN, confused_about: { kind: "length" } },
  evidence_archived: { cid: HASH, jobId: ID, bundleId: ID, encrypted: BOOL },
  evidence_encrypted: { bundleId: ID, operation: word(["decrypt", "encrypt"]), path: word(["lit_action", "local"]) },
  near_quote_requested: {},
  near_intent_submitted: { quoteId: ID, workflowId: ID, intentId: ID },
  device_registered: { deviceId: ID, kernelId: ID, action: word(["created", "updated"]), capabilitiesRegistered: int(0, 10_000) },
  document_analyzed: { mode: word(["llm", "heuristic"], true) },
  operator_proved: { proofCount: int(0, 10_000), assuranceTier: int(0, 3), autoApproved: BOOL },
  lit_key_provisioned: { kernelId: ID },
  honeypot_triggered: { ...FINGERPRINT_KINDS, honeypotPath: ROUTE },
  attack_detected: {
    ...FINGERPRINT_KINDS,
    attackType: word(["sqli", "xss", "path_traversal", "cmd_injection"]),
    attackSource: word(["url", "query", "body", "header:referer", "header:user-agent", "header:x-forwarded-for", "header:cookie"], true),
    attackLength: int(0, 10_000_000),
  },
  bot_detected: {
    ...FINGERPRINT_KINDS,
    botType: word(["headless", "automation", "stealth_browser", "ai_agent", "known_scanner", "scraper"], true),
  },
  rate_limit_exceeded: { ...FINGERPRINT_KINDS, requestCount: int(0, 10_000_000), windowMs: int(0, 86_400_000) },
  request_fingerprint: { ...FINGERPRINT_KINDS, statusCode: HTTP_STATUS, durationMs: int(0, 3_600_000) },
  ...Object.fromEntries(ONBOARDING_STAGES.map((s) => [`onboarding_${s}`, ONBOARDING_KINDS])),
  ...Object.fromEntries(OPERATOR_STAGES.map((s) => [`operator_${s}`, OPERATOR_KINDS])),
} satisfies Record<string, Fields>;

/** The property names each event may carry (the names of EVENT_KINDS). */
export const EVENT_FIELDS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(EVENT_KINDS).map(([event, fields]) => [event, Object.keys(fields)]),
);

/** The person properties identifyAgent may set (services/funnel-tracker.ts, provision stage), with their kinds. */
export const IDENTIFY_KINDS = { first_stage: word(["provision"]), first_route: ROUTE } as const satisfies Fields;
export const IDENTIFY_FIELDS: readonly string[] = Object.keys(IDENTIFY_KINDS);

/** Events whose distinct id is a trace id, a kernel id or a keyed hash of the client; the id must still fit `id` or `security:<hash>`. */
export const PSEUDONYMOUS_ID_EVENTS: ReadonlySet<string> = new Set<string>([
  "honeypot_triggered", "attack_detected", "bot_detected", "rate_limit_exceeded", "request_fingerprint",
  ...ONBOARDING_STAGES.map((s) => `onboarding_${s}`),
  ...OPERATOR_STAGES.map((s) => `operator_${s}`),
]);

const SERVER_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z]{2,12}[_-][0-9a-f]{16,64})$/;
const HASH_VALUE = /^(?:(?:0x)?[0-9a-fA-F]{64}|[0-9a-f]{16}|Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[ky][a-z2-7]{20,120})$/;
const ROUTE_VALUE = /^(?:unmatched|\/[A-Za-z0-9_\/:.*-]{0,200})$/;
const SECURITY_ID = /^security:(?:[0-9a-f]{16}|invalid|unknown)$/;

/** The value as its kind allows it to leave, or undefined when it does not fit. */
function fitKind(kind: FieldKind, value: unknown): unknown {
  switch (kind.kind) {
    case "id": return typeof value === "string" && (kind.form ?? SERVER_ID).test(value) ? value : undefined;
    case "hash": return typeof value === "string" && HASH_VALUE.test(value) ? value : undefined;
    case "int": return Number.isInteger(value) && (value as number) >= kind.min && (value as number) <= kind.max ? value : undefined;
    case "bool": return typeof value === "boolean" ? value : undefined;
    case "word":
      if (typeof value === "string" && kind.words.includes(value)) return value;
      return kind.other && value !== undefined && value !== null ? "other" : undefined;
    case "route": return typeof value === "string" && ROUTE_VALUE.test(value) ? value : undefined;
    case "given": return typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;
    case "length":
      if (typeof value !== "string" || value.trim().length === 0) return "none";
      return value.length <= 80 ? "short" : value.length <= 500 ? "medium" : "long";
  }
}

/** The distinct id an event is sent under: the caller's only when it is pseudonymous and has a server form. */
function distinctIdFor(event: string, distinctId: string | undefined): string {
  if (!PSEUDONYMOUS_ID_EVENTS.has(event) || !distinctId) return GATEWAY_ID;
  return SERVER_ID.test(distinctId) || SECURITY_ID.test(distinctId) ? distinctId : GATEWAY_ID;
}

/** The gateway's own distinct id. */
const GATEWAY_ID = "pcc-gateway";

/** Only the declared properties that fit their kinds; null when the event is not declared. */
export function declaredProperties(
  event: string,
  properties?: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!Object.prototype.hasOwnProperty.call(EVENT_KINDS, event)) return null;
  return pick(properties, (EVENT_KINDS as Record<string, Fields>)[event]!);
}

// An email address or a 0x wallet address of 40 hex digits (a 64-digit hash is not one) inside a
// value. Bounded quantifiers keep matching linear.
const EMAIL_IN_VALUE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}\.[A-Za-z0-9-]{1,63}/;
const WALLET_IN_VALUE = /(?<![0-9a-fA-F])0[xX][0-9a-fA-F]{40}(?![0-9a-fA-F])/;

/** True when a text value holds an email address, a wallet address or an IP address. */
function holdsPersonalValue(value: string): boolean {
  if (EMAIL_IN_VALUE.test(value) || WALLET_IN_VALUE.test(value)) return true;
  return value.split(/[^0-9A-Fa-f:.]+/).some((token) => token.length >= 7 && isIP(token) !== 0);
}

/**
 * Copies the declared fields whose values fit their kinds. As a second net, a text value that
 * holds an email, a wallet or an IP address is dropped too.
 */
function pick(properties: Record<string, unknown> | undefined, fields: Fields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!properties || typeof properties !== "object") return out;
  for (const field of Object.keys(fields)) {
    if (!Object.prototype.hasOwnProperty.call(properties, field)) continue;
    const value = fitKind(fields[field]!, properties[field]);
    if (value === undefined || (typeof value === "string" && holdsPersonalValue(value))) continue;
    out[field] = value;
  }
  return out;
}

export function trackServerEvent(
  event: string,
  properties?: Record<string, unknown>,
  distinctId?: string,
): void {
  if (!posthog) return;
  try {
    const declared = declaredProperties(event, properties);
    if (!declared) return;
    posthog.capture({
      distinctId: distinctIdFor(event, distinctId),
      event,
      properties: {
        ...declared,
        source: "gateway",
        environment: process.env.NODE_ENV,
      },
    });
  } catch {
    /* never crash on analytics */
  }
}

/**
 * Anchor a PostHog person profile for an agent journey.
 *
 * PostHog funnel *conversion* requires identified events — anonymous
 * `capture()` alone under-counts. The funnel tracker (observability piece 4)
 * calls this once, at the `provision` stage, with distinctId = trace_id so
 * the subsequent `onboarding_*` events drive the funnel chart correctly.
 * Only IDENTIFY_FIELDS are sent as person properties.
 *
 * No-op (silent) when posthog-node is not installed / POSTHOG_API_KEY unset.
 */
export function identifyAgent(
  distinctId: string,
  properties?: Record<string, unknown>,
): void {
  if (!posthog) return;
  try {
    posthog.identify({
      distinctId,
      properties: {
        ...pick(properties, IDENTIFY_KINDS),
        kind: "agent_journey",
        source: "gateway",
        environment: process.env.NODE_ENV,
      },
    });
  } catch {
    /* never crash on analytics */
  }
}

export function shutdownPostHog(): Promise<void> {
  return posthog?.shutdown?.() ?? Promise.resolve();
}
