/**
 * Server-side PostHog analytics for the PCC Gateway.
 *
 * Only active when POSTHOG_API_KEY (or VITE_POSTHOG_KEY) is set in the
 * environment. Uses dynamic ESM import() so the gateway starts cleanly even if
 * posthog-node is not installed.
 *
 * Only declared fields leave the gateway. Each event name has a list of the
 * property names it may carry (EVENT_FIELDS); every other property is dropped,
 * whatever a caller passes, and an event whose name is not declared is not sent. A declared text
 * value that holds an email, a wallet or an IP address is dropped as well.
 * The distinct id is sent only for events whose id is a trace id, a kernel id or
 * a keyed hash (PSEUDONYMOUS_ID_EVENTS); every other event is sent under the
 * gateway's own id, because the caller's actor id can be an email or a wallet.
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

/** The fields every security-monitor event carries (middleware/security-monitor.ts buildFingerprint): derived values only. */
export const FINGERPRINT = [
  "clientId", "method", "path", "uaClass", "uaLength", "referer", "acceptLanguage",
  "contentType", "cfCountry", "edge", "forwardedHops", "timestamp", "severity",
] as const;

const ONBOARDING_STAGES = ["provision", "discover", "build", "fund", "submit", "settle"] as const;
const OPERATOR_STAGES = [
  "kernel_created", "device_registered", "adapter_ready", "capability_published", "test_job_passed", "verified_run",
] as const;
const ONBOARDING_FIELDS = ["trace_id", "route", "status"] as const;
const OPERATOR_FIELDS = ["kernel_id", "device_id", "capability_id", "job_id"] as const;

/**
 * The property names each event may carry. A name, a wallet, an email, a DID or a free-text
 * endpoint is not declared for any event.
 */
export const EVENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  job_submitted: ["kernelId", "capabilityType", "external", "reason"],
  kernel_registered: ["kernelId"],
  escrow_funded: ["amount"],
  marketplace_listing_created: ["listingId", "category", "pricePerUnit", "currency"],
  marketplace_order_placed: ["orderId", "listingId", "quantity", "totalPrice"],
  api_key_provisioned: ["capability", "ed25519_keypair_source"],
  zk_proof_anchored: ["type", "merkleRoot", "proofId", "txHash", "mock"],
  feedback_filed: ["feedback_id", "type", "http_status", "error_code", "trace_id", "agent_kind", "severity", "log_count"],
  attempt_reported: [
    "attempt_id", "session_id", "phase", "outcome", "duration_ms", "harness", "device_class", "tokens_source", "has_proposal",
  ],
  agent_report_filed: ["report_id", "trace_id", "agent_kind", "last_error_code", "confused_about"],
  evidence_archived: ["cid", "jobId", "bundleId", "encrypted"],
  evidence_encrypted: ["bundleId", "operation", "path", "role"],
  near_quote_requested: ["fromChain", "toChain", "fromAsset", "toAsset"],
  near_intent_submitted: ["quoteId", "workflowId", "intentId"],
  device_registered: ["deviceId", "kernelId", "type", "adapterType", "model", "action", "capabilitiesRegistered"],
  document_analyzed: ["mode", "type"],
  operator_registered: ["category"],
  operator_proved: ["proofCount", "assuranceTier", "autoApproved"],
  lit_key_provisioned: ["kernelId"],
  honeypot_triggered: [...FINGERPRINT, "honeypotPath"],
  attack_detected: [...FINGERPRINT, "attackType", "attackSource", "attackLength", "attackPayload"],
  bot_detected: [...FINGERPRINT, "botType", "confidence", "reason"],
  rate_limit_exceeded: [...FINGERPRINT, "requestCount", "windowMs"],
  request_fingerprint: [...FINGERPRINT, "statusCode", "durationMs", "responseSize"],
  ...Object.fromEntries(ONBOARDING_STAGES.map((s) => [`onboarding_${s}`, ONBOARDING_FIELDS])),
  ...Object.fromEntries(OPERATOR_STAGES.map((s) => [`operator_${s}`, OPERATOR_FIELDS])),
};

/** The person properties identifyAgent may set (services/funnel-tracker.ts, provision stage). */
export const IDENTIFY_FIELDS: readonly string[] = ["first_stage", "first_route"];

/** Events whose distinct id is a trace id, a kernel id or a keyed hash of the client, so it is sent as given. */
export const PSEUDONYMOUS_ID_EVENTS: ReadonlySet<string> = new Set<string>([
  "honeypot_triggered", "attack_detected", "bot_detected", "rate_limit_exceeded", "request_fingerprint",
  ...ONBOARDING_STAGES.map((s) => `onboarding_${s}`),
  ...OPERATOR_STAGES.map((s) => `operator_${s}`),
]);

/** The gateway's own distinct id. */
const GATEWAY_ID = "pcc-gateway";

/** Only the declared properties, copied by name; null when the event is not declared. */
export function declaredProperties(
  event: string,
  properties?: Record<string, unknown>,
): Record<string, unknown> | null {
  const fields = Object.prototype.hasOwnProperty.call(EVENT_FIELDS, event) ? EVENT_FIELDS[event] : undefined;
  if (!fields) return null;
  return pick(properties, fields);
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
 * Copies the declared fields by name. A text value that holds an email, a wallet or an IP address
 * is dropped too: some declared fields carry text the caller wrote.
 */
function pick(properties: Record<string, unknown> | undefined, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!properties || typeof properties !== "object") return out;
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(properties, field)) continue;
    const value = properties[field];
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
      distinctId: PSEUDONYMOUS_ID_EVENTS.has(event) && distinctId ? distinctId : GATEWAY_ID,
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
        ...pick(properties, IDENTIFY_FIELDS),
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
