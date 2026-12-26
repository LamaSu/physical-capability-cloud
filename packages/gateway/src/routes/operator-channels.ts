/**
 * Operator channels — generic backend-integration substrate.
 *
 * Any operator of any capability (pizza shop, biolab, machine shop, driver,
 * delivery cooperative, solo human) can attach 0..N "channels" to their
 * operator record. A channel is one way PCC will notify the operator when a
 * job lands, and optionally how PCC will receive structured replies back.
 *
 * What this file deliberately does NOT do:
 *   - It does not name Square, Toast, Twilio, SendGrid, or any specific vendor.
 *   - It does not hardcode any specific message format.
 *   - It does not assume the operator has a tech stack at all.
 *
 * Specificity lives one level up, in the operator's onboarding agent dialogue.
 * The agent (Claude/ChatGPT inside the operator's own session, talking to the
 * person setting things up) is what asks: "What system do you already use to
 * receive orders? Walk me through it." From that conversation, the agent
 * derives a channel record and POSTs it here. PCC the substrate stays neutral
 * about which transports and formats exist — every operator gets to invent
 * their own as long as it fits the channel envelope below.
 *
 * The envelope captures the minimum needed for PCC to deliver a job and (if
 * the operator wants two-way comms) accept structured replies. The envelope
 * intentionally has a `describe` slot — a freeform description the operator's
 * agent uses to remember what it was integrating with. The agent is the one
 * that translates between PCC's job schema and the operator's actual system.
 *
 * Result: zero adapter code per integration. New backend types appear by
 * conversation, not by code change. The platform team never has to ship
 * "Toast support" — the first Toast operator's agent figures it out during
 * onboarding, captures the recipe in the `describe` field, and any later
 * Toast operator gets a head-start by reusing that recipe.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes, createHmac } from "node:crypto";
import { getEmailTransport } from "../services/email-transport.js";
import { checkOutboundUrl, guardedFetch, OutboundError } from "../services/outbound-url-guard.js";
import { schema, sql } from "@pcc/store";
import { getStore } from "../db.js";
import { AUTHENTICATION_REQUIRED, EXPLICIT_CREDENTIAL_REQUIRED, authorityOf, isAnonymous, mayDecide, mayOperate, ownerOf, provenByCookieOnly } from "../auth/kernel-authority.js";
import { isAdminCaller } from "../auth/admin-caller.js";

/**
 * The transport is "what wire does the message go over." It stays small and
 * stable — these are the half-dozen ways one computer can ping another in 2026
 * without inventing a protocol. Everything specific to a vendor lives in the
 * `describe` field, not here.
 */
export type ChannelTransport =
  | "webhook"   // POST JSON to a URL the operator gave us
  | "email"     // SMTP, address provided by operator
  | "sms"       // E.164 phone number
  | "voice"     // outbound call placed by an external voice provider
  | "push"      // a push token (mobile / desktop) supplied by the operator
  | "mqtt"      // a topic on a broker the operator runs
  | "file"      // write to a path / object-store key the operator polls
  | "manual";   // no machine endpoint — the SSE dashboard is the only sink

/**
 * Direction = does PCC just push, or does the operator's system push back too?
 *   out      : PCC → operator only
 *   in-out   : the operator's system will also POST replies / status back
 *   in       : operator's system POSTs unsolicited (e.g. "we are now closed")
 * The in/in-out directions imply a reply URL on the PCC side; we mint it.
 */
export type ChannelDirection = "out" | "in-out" | "in";

/**
 * Availability — when this operator (or this capability) is reachable.
 *
 * Same envelope pattern as the channel layer: a small stable enum + a
 * `describe` slot for everything that doesn't fit the enum. PCC the
 * substrate stays neutral on scheduling complexity. The operator's agent
 * picks the simplest mode that captures their reality and writes a
 * `describe` for anything weird ("the lab is open 9-5 weekdays except
 * Wednesday afternoons when the autoclave runs").
 *
 * Mirrors the design pattern from PR #98's `sla` JSON shape:
 *   - structured enum for the common 80%
 *   - free-form `describe` for the rest
 *   - nullable / never enforced at the substrate level
 *
 * The capabilities table already carries an `availability` JSON column
 * (Record<string, unknown>) — this type is the recommended shape stored
 * inside that column. We do NOT change the column type, keeping the
 * substrate back-compat with everything previously written there.
 */
export type AvailabilityMode =
  | "always"                // 24/7 — most digital capabilities, "make a large pepperoni"
  | "windows"               // explicit allowed time windows + recurrence
  | "cron"                  // POSIX cron expression
  | "manual-claim"          // operator hits "I'm available" / "I'm busy" toggle
  | "delegate-to-agent";    // operator's agent answers "are you free at T?" live

export interface AvailabilityWindow {
  /** ISO-8601 datetime OR "HH:mm" when daysOfWeek is set (recurring). */
  start: string;
  /** ISO-8601 datetime OR "HH:mm" when daysOfWeek is set (recurring). */
  end: string;
  /** 0=Sun ... 6=Sat. Omit for one-shot windows. */
  daysOfWeek?: number[];
  /** IANA timezone, e.g. "America/Los_Angeles". Defaults to top-level timezone. */
  timezone?: string;
}

export interface AvailabilityRecord {
  mode: AvailabilityMode;
  /** For mode: "windows" — list of allowed windows. */
  windows?: AvailabilityWindow[];
  /** For mode: "cron" — standard POSIX cron expression. */
  cron?: string;
  /** Default IANA timezone for any window/cron expression. */
  timezone?: string;
  /** For mode: "delegate-to-agent" — URL the substrate POSTs availability queries to. */
  agentEndpoint?: string;
  /**
   * Free-form description of availability. The operator's agent fills this
   * in during onboarding. PCC does not parse it; downstream agents read it
   * when negotiating a job slot. Example:
   *   "Open 9–5 Pacific Mon–Fri except Wed 2–5pm when the autoclave runs.
   *    For weekends or rush jobs, ping the owner — usually says yes for
   *    +20% rush fee."
   */
  describe?: string;
}

/** Parse the capability `availability` JSON column into a typed record (or null). */
export function parseAvailability(raw: unknown): AvailabilityRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const mode = r.mode;
  if (typeof mode !== "string") return null;
  const valid: AvailabilityMode[] = [
    "always",
    "windows",
    "cron",
    "manual-claim",
    "delegate-to-agent",
  ];
  if (!valid.includes(mode as AvailabilityMode)) return null;
  return {
    mode: mode as AvailabilityMode,
    windows: Array.isArray(r.windows) ? (r.windows as AvailabilityWindow[]) : undefined,
    cron: typeof r.cron === "string" ? r.cron : undefined,
    timezone: typeof r.timezone === "string" ? r.timezone : undefined,
    agentEndpoint: typeof r.agentEndpoint === "string" ? r.agentEndpoint : undefined,
    describe: typeof r.describe === "string" ? r.describe : undefined,
  };
}

/** Inverse of parseAvailability. Strips undefined keys for a clean JSON column write. */
export function serializeAvailability(a: AvailabilityRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { mode: a.mode };
  if (a.windows) out.windows = a.windows;
  if (a.cron) out.cron = a.cron;
  if (a.timezone) out.timezone = a.timezone;
  if (a.agentEndpoint) out.agentEndpoint = a.agentEndpoint;
  if (a.describe) out.describe = a.describe;
  return out;
}

export interface ChannelRecord {
  id: string;
  operatorSlug: string;
  /** Free-form short label shown to humans: "Front counter printer", "Owner's phone". */
  label: string;
  transport: ChannelTransport;
  direction: ChannelDirection;
  /**
   * Endpoint of the channel. Shape depends on transport:
   *   webhook -> {url}
   *   email   -> {address}
   *   sms     -> {phoneE164}
   *   voice   -> {phoneE164, locale?}
   *   push    -> {token, platform}
   *   mqtt    -> {brokerUrl, topic}
   *   file    -> {scheme, path}   // file://, s3://, etc
   *   manual  -> {}
   */
  endpoint: Record<string, unknown>;
  /**
   * Reference into the credential vault. We do not store secrets here — the
   * operator's onboarding agent vaults the credential (OAuth token, HMAC
   * shared secret, API key) and passes us back a handle. Dispatch resolves
   * the handle just-in-time.
   */
  credentialRef?: string;
  /**
   * The plain-English description of how to talk to whatever's on the other
   * end. This is the slot the operator's onboarding agent uses to remember
   * "POST to this URL with this JSON shape" or "send the SMS with the order
   * number first, then the items each on their own line." It is the contract
   * between this operator and PCC, written by the operator's agent. PCC
   * itself does not parse it — the dispatch helper hands it to whatever
   * agent is composing the outbound message.
   *
   * Examples (operator-authored, varied by setup):
   *   "Send SMS in this format: 'PCC #{jobId} | {description} | {priceUSD}'.
   *    I will reply Y / N within 90s."
   *   "POST JSON, top-level keys: order_id, line_items[], deadline_iso. I
   *    will POST back to your reply URL with {order_id, status}."
   *   "Send the photo evidence URL inline — my system fetches it and prints
   *    the receipt with the photo."
   */
  describe: string;
  /** Operator-authored: "what should I do if PCC sends me an evidence request?" etc. */
  replyContract?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ChannelDispatchPayload {
  jobId: string;
  contextRef: string;       // opaque pointer into PCC for the agent to fetch full job
  summary: string;          // one-line human summary so a phone notification renders well
  priceUSD?: number;
  deadlineSec?: number;
}

interface ChannelDispatchResult {
  channelId: string;
  transport: ChannelTransport;
  delivered: boolean;
  /** Provider message id on a real send (e.g. the Resend id). Absent on failure. */
  ref?: string;
  /**
   * Machine-readable failure code when `delivered` is false. Lets the
   * operator's agent and the dashboard distinguish an honest "not configured"
   * (`email_not_configured`) from a transport that isn't wired
   * (`transport_not_implemented`), a bad endpoint (`invalid_endpoint`, which
   * includes a webhook URL that is not an allowed destination), a provider
   * rejection / unreachable or refused destination (`send_failed`), or a
   * `credentialRef` the gateway operator has not allowlisted
   * (`credential_ref_not_allowed`; same code whether or not the secret exists).
   */
  error?: string;
  warning?: string;
}

// In-memory store. The substrate-wide SQLite layer will absorb this; the
// interface above is what survives the migration.
const channels = new Map<string, ChannelRecord>();
const byOperator = new Map<string, Set<string>>();
/** A wallet slug keys its channels in lower case, so one wallet is one operator however it is spelled. */
const slugKey = (slug: string): string => (/^0x[0-9a-fA-F]{40}$/.test(slug.trim()) ? slug.trim().toLowerCase() : slug);

function nowIso(): string {
  return new Date().toISOString();
}

function newId(): string {
  return "ch_" + randomBytes(8).toString("hex");
}

/**
 * Input shape for attaching a channel via either HTTP or A2A skill.
 * Strictly a subset of ChannelRecord — the substrate fills id + timestamps.
 */
export interface ChannelInput {
  label: string;
  transport: ChannelTransport;
  direction?: ChannelDirection;
  endpoint?: Record<string, unknown>;
  credentialRef?: string;
  describe: string;
  replyContract?: string;
  enabled?: boolean;
}

type CodedError = Error & { code: string };

function codedError(code: string, message: string): CodedError {
  return Object.assign(new Error(message), { code });
}

/**
 * Attach-time (and PATCH-time) URL rule for webhook channels (N84).
 *
 * The gateway POSTs to this URL from inside its own network, so a webhook URL
 * is only accepted when it is an https URL (http only when NODE_ENV is "test"
 * or "development") to a public destination: no userinfo, no IP literal in a
 * private/loopback/link-local/metadata range (any spelling), no internal host
 * name. Host names are not resolved here; the send path resolves them and
 * vetoes private answers (see services/outbound-url-guard.ts), and checks the
 * URL again, so records stored before this rule existed are refused too.
 *
 * A webhook with no `endpoint.url` yet is still accepted (the agent may add it
 * later); sendWebhook reports "no endpoint.url". Other transports never dial
 * `endpoint.url`, so it is not checked for them, but PATCH re-checks the merged
 * record when the transport changes to "webhook".
 */
function assertWebhookUrlAllowed(transport: unknown, endpoint: unknown): void {
  if (transport !== "webhook") return;
  const url = endpoint && typeof endpoint === "object" ? (endpoint as { url?: unknown }).url : undefined;
  if (url === undefined || url === null) return;
  const check = checkOutboundUrl(url);
  if (!check.ok) {
    throw codedError(
      "invalid_channel_url",
      `endpoint.url is not an allowed webhook destination (${check.reason}); use a public https URL`,
    );
  }
}

// ── credentialRef allowlist (N84) ────────────────────────────────────────────
//
// `credentialRef` names a secret the gateway holds in its environment as
// PCC_VAULT_<REF>. It used to be honoured for ANY ref a caller named: the
// gateway HMAC-signed the (caller-influenced) webhook body with that secret and
// sent the signature to the caller's URL. That is a signing oracle over every
// vault secret and, through "signed vs unsigned", a secret-existence oracle.
//
// There is no per-operator secret store yet, so a ref is honoured ONLY when the
// gateway operator has listed the pair in PCC_CHANNEL_CREDENTIALS:
//
//     PCC_CHANNEL_CREDENTIALS="tonys-pizza:printer_hmac, lab-7:lab7_signing"
//
// Entries are comma separated "slug:ref". Whitespace is trimmed, the slug is
// compared case-insensitively, and the ref is normalised exactly like the vault
// lookup (upper-cased, anything outside A-Z0-9_ becomes "_"), so the allowlist
// authorises the secret itself and not one spelling of its name. Malformed
// entries are ignored. Unset or blank means NO credentialRef is allowed for
// anyone.
//
// The rule is enforced at attach and PATCH time (400 credential_ref_not_allowed,
// nothing written) AND at send time, so a channel stored before the rule
// existed, or whose allowlist entry was later removed, is neither signed nor
// sent. The failure is identical for a ref that names no variable, one that
// names a variable that is not allowlisted, and one that is allowlisted but has
// no secret configured, so it cannot be used to learn which PCC_VAULT_*
// variables exist.
//
// Known limit, for WP-A (#326): slugs are not yet bound to an owner, so any
// caller who can reach the route can still attach a channel to a slug that HAS
// allowlist entries and obtain signatures for it. Allowlist only pairs whose
// receiver accepts any body PCC signs for that slug. Once the slug owner binding
// lands, a slug's owner can attach only its allowlisted refs; until then this
// operator-configured allowlist is the only gate, which is why it lives in the
// gateway's environment and not in a caller-writable record.

const CHANNEL_CREDENTIALS_ENV = "PCC_CHANNEL_CREDENTIALS";

/** One text for every refusal, so it says nothing about which variables exist. */
const CREDENTIAL_REF_NOT_USABLE =
  "credentialRef is not usable for this operator: it is not allowlisted or not configured on the gateway";

/** Normalises a ref exactly like the vault lookup always has (after trimming). */
function vaultKeyFor(ref: string): string {
  return ref.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/** True only when the gateway operator listed (slug, ref) in PCC_CHANNEL_CREDENTIALS. */
export function isChannelCredentialAllowed(operatorSlug: unknown, credentialRef: unknown): boolean {
  if (typeof operatorSlug !== "string" || typeof credentialRef !== "string") return false;
  const slug = operatorSlug.trim().toLowerCase();
  const wanted = vaultKeyFor(credentialRef);
  // An empty slug or ref never matches: it would otherwise equal an empty
  // entry part ("lab-7:" or " :ref") and authorise a blank ref or slug.
  if (slug === "" || wanted === "") return false;
  const raw = process.env[CHANNEL_CREDENTIALS_ENV];
  if (!raw) return false;
  for (const entry of raw.split(",")) {
    // No colon (or nothing before it) means a malformed entry that matches
    // nothing; without this guard "ab" would read as slug "a", ref "ab".
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    if (entry.slice(0, colon).trim().toLowerCase() === slug && vaultKeyFor(entry.slice(colon + 1)) === wanted) {
      return true;
    }
  }
  return false;
}

/** Throws credential_ref_not_allowed unless the channel names no credential or an allowlisted one. */
function assertCredentialRefAllowed(operatorSlug: string, credentialRef: unknown): void {
  if (credentialRef === undefined || credentialRef === null || credentialRef === "") return;
  if (!isChannelCredentialAllowed(operatorSlug, credentialRef)) {
    throw codedError("credential_ref_not_allowed", CREDENTIAL_REF_NOT_USABLE);
  }
}

/**
 * Programmatic attach — used by HTTP route AND by the A2A `pcc-attach-channel`
 * skill (so an agent doesn't have to make a second HTTP call).
 *
 * Throws on validation failure with a `code` property so callers can branch.
 */
export function attachChannel(operatorSlug: string, input: ChannelInput): ChannelRecord {
  if (!input.transport) {
    throw Object.assign(new Error("transport required"), { code: "invalid_body" });
  }
  if (!input.label) {
    throw Object.assign(new Error("label required"), { code: "invalid_body" });
  }
  if (!input.describe || input.describe.trim().length < 4) {
    throw Object.assign(
      new Error(
        "describe required — say in plain English how PCC should talk to your system. Your onboarding agent should have written this.",
      ),
      { code: "invalid_body" },
    );
  }
  assertWebhookUrlAllowed(input.transport, input.endpoint);
  assertCredentialRefAllowed(operatorSlug, input.credentialRef);
  if ((byOperator.get(slugKey(operatorSlug))?.size ?? 0) >= MAX_CHANNELS_PER_OPERATOR) {
    throw codedError(
      "channel_limit_reached",
      `This operator already has ${MAX_CHANNELS_PER_OPERATOR} channels; remove one before adding another.`,
    );
  }
  const ch: ChannelRecord = {
    id: newId(),
    operatorSlug: slugKey(operatorSlug),
    label: input.label,
    transport: input.transport,
    direction: input.direction ?? "out",
    endpoint: input.endpoint ?? {},
    credentialRef: input.credentialRef,
    describe: input.describe,
    replyContract: input.replyContract,
    enabled: input.enabled ?? true,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  channels.set(ch.id, ch);
  let set = byOperator.get(slugKey(operatorSlug));
  if (!set) { set = new Set(); byOperator.set(slugKey(operatorSlug), set); }
  set.add(ch.id);
  return ch;
}

/** List all channels for an operator. */
export function getChannelsByOperator(operatorSlug: string): ChannelRecord[] {
  const ids = byOperator.get(slugKey(operatorSlug));
  if (!ids) return [];
  return Array.from(ids).map((i) => channels.get(i)).filter((c): c is ChannelRecord => !!c);
}

/**
 * Generic dispatch. PCC does not interpret `describe` — it hands the channel
 * + payload to whatever agent is composing the outbound message and lets the
 * agent produce the wire-format. For machine transports (webhook/mqtt/file)
 * the agent emits a body; we send it.
 *
 * For the demo path we ship a minimal "naive" composer that does the obvious
 * thing per transport. The richer LLM-driven composer is a follow-on and can
 * be swapped in without changing this surface.
 */
export async function dispatchToChannels(
  operatorSlug: string,
  payload: ChannelDispatchPayload,
): Promise<ChannelDispatchResult[]> {
  const ids = byOperator.get(slugKey(operatorSlug));
  if (!ids || ids.size === 0) {
    return [{ channelId: "", transport: "manual", delivered: true, ref: "no-channels-attached" }];
  }
  const results: ChannelDispatchResult[] = [];
  for (const id of ids) {
    const ch = channels.get(id);
    if (!ch || !ch.enabled) continue;
    results.push(await dispatchOne(ch, payload));
  }
  return results;
}

async function dispatchOne(
  ch: ChannelRecord,
  p: ChannelDispatchPayload,
): Promise<ChannelDispatchResult> {
  try {
    switch (ch.transport) {
      case "manual":
        return { channelId: ch.id, transport: "manual", delivered: true };
      case "webhook":
        return await sendWebhook(ch, p);
      case "email":
        return await sendEmail(ch, p);
      case "sms":
      case "voice":
      case "push":
      case "mqtt":
      case "file":
        // These transports have no real provider wired yet. Be honest:
        // delivered=false with a clear code — NOT a fake success. (The old
        // code returned delivered:true + ref "stub:transport-not-wired" here,
        // which told operators a message sent when none did — bug B5.) Each
        // provider is a per-transport follow-on with the same shape as the
        // email path below.
        console.log(
          `[op-channel] ${ch.transport} transport not implemented; would dispatch to ` +
            `operator=${ch.operatorSlug} endpoint=${JSON.stringify(ch.endpoint)} ` +
            `describe="${ch.describe.slice(0, 80)}" payload=${JSON.stringify(p)}`,
        );
        return {
          channelId: ch.id,
          transport: ch.transport,
          delivered: false,
          error: "transport_not_implemented",
          warning: `${ch.transport} transport is not wired yet; nothing was sent`,
        };
    }
  } catch (e) {
    return {
      channelId: ch.id,
      transport: ch.transport,
      delivered: false,
      error: "send_failed",
      warning: (e as Error).message,
    };
  }
}

/**
 * Email dispatch — the wired path (bug B5 fix).
 *
 *   - No `endpoint.address`            → delivered:false, error invalid_endpoint.
 *   - No provider configured           → delivered:false, error email_not_configured
 *                                        (honest: this build env has no key).
 *   - Provider configured + send OK    → delivered:true, ref = provider message id.
 *   - Provider rejects the send        → throws; caught by dispatchOne as send_failed.
 *
 * The transport is resolved through `getEmailTransport()`, the mockable seam:
 * tests inject a fake transport, production reads RESEND_API_KEY from env.
 */
async function sendEmail(
  ch: ChannelRecord,
  p: ChannelDispatchPayload,
): Promise<ChannelDispatchResult> {
  const address = (ch.endpoint as { address?: string }).address;
  if (!address) {
    return {
      channelId: ch.id,
      transport: "email",
      delivered: false,
      error: "invalid_endpoint",
      warning: "email channel has no endpoint.address",
    };
  }
  const transport = getEmailTransport();
  if (!transport) {
    return {
      channelId: ch.id,
      transport: "email",
      delivered: false,
      error: "email_not_configured",
      warning:
        "no email provider configured — set RESEND_API_KEY to enable email delivery; nothing was sent",
    };
  }
  const result = await transport.send({
    to: address,
    subject: emailSubject(p),
    text: emailBody(ch, p),
  });
  return { channelId: ch.id, transport: "email", delivered: true, ref: result.id };
}

/** One-line subject for the notification email. */
function emailSubject(p: ChannelDispatchPayload): string {
  return `PCC job ${p.jobId}: ${p.summary}`.slice(0, 200);
}

/** Plain-text body — the obvious naive composer, same role as sendWebhook's JSON. */
function emailBody(ch: ChannelRecord, p: ChannelDispatchPayload): string {
  const lines = [p.summary, "", `Job: ${p.jobId}`, `Context: ${p.contextRef}`];
  if (typeof p.priceUSD === "number") lines.push(`Price: $${p.priceUSD} USD`);
  if (typeof p.deadlineSec === "number") lines.push(`Respond within: ${p.deadlineSec}s`);
  lines.push("", `— PCC (channel: ${ch.label})`);
  return lines.join("\n");
}

/**
 * Maps a refused or failed guarded send to a dispatch result. Deliberately
 * coarse: a blocked destination, a name that does not resolve and a connection
 * failure all read the same, so the test-send route cannot be used to probe
 * which internal names exist or which internal ports answer, and no address,
 * resolver message or socket error text ever reaches the caller. The precise
 * reason goes to the server log only (JSON-encoded: the slug is caller-chosen).
 */
function webhookFailure(ch: ChannelRecord, e: unknown): ChannelDispatchResult {
  if (!(e instanceof OutboundError)) throw e; // unexpected: dispatchOne reports send_failed
  console.warn(
    `[op-channel] webhook not sent ${JSON.stringify({
      operator: ch.operatorSlug,
      channel: ch.id,
      code: e.code,
      reason: e.reason,
    })}`,
  );
  const base = { channelId: ch.id, transport: "webhook" as const, delivered: false };
  switch (e.code) {
    case "invalid_url":
      return {
        ...base,
        error: "invalid_endpoint",
        warning: "webhook endpoint.url is not an allowed destination; use a public https URL",
      };
    case "redirect_not_followed":
      return { ...base, warning: `HTTP ${e.status} (redirects are not followed; configure the final URL)` };
    case "timeout":
      return { ...base, error: "send_failed", warning: "webhook request timed out" };
    default:
      return { ...base, error: "send_failed", warning: "webhook destination is not reachable or not permitted" };
  }
}

async function sendWebhook(
  ch: ChannelRecord,
  p: ChannelDispatchPayload,
): Promise<ChannelDispatchResult> {
  const url = (ch.endpoint as { url?: unknown }).url;
  if (!url) {
    return {
      channelId: ch.id,
      transport: "webhook",
      delivered: false,
      warning: "no endpoint.url",
    };
  }
  // credentialRef gate: a stored channel whose ref is not allowlisted (or whose
  // secret is not configured) is neither signed nor sent, and the refusal is
  // the same either way. Checked before the body is even built. (The URL is
  // checked again inside guardedFetch, so a record stored before the attach-time
  // rule existed is refused there.)
  let secret: string | undefined;
  if (ch.credentialRef) {
    secret = resolveChannelSecret(ch.operatorSlug, ch.credentialRef);
    if (!secret) return credentialRefRefused(ch);
  }
  const body = JSON.stringify({
    source: "pcc.capability.network",
    sentAt: nowIso(),
    operator: ch.operatorSlug,
    channel: { id: ch.id, label: ch.label, describe: ch.describe },
    job: p,
  });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret) {
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    headers["x-pcc-signature"] = `sha256=${sig}`;
  }
  try {
    // The only network call a channel can trigger: resolve once, refuse any
    // private answer, dial the validated address, never follow a redirect.
    const r = await guardedFetch(String(url), { method: "POST", headers, body });
    const requestId = r.headers["x-request-id"];
    return r.ok
      ? {
          channelId: ch.id,
          transport: "webhook",
          delivered: true,
          ref: (Array.isArray(requestId) ? requestId[0] : requestId) ?? undefined,
        }
      : { channelId: ch.id, transport: "webhook", delivered: false, warning: `HTTP ${r.status}` };
  } catch (e) {
    return webhookFailure(ch, e);
  }
}

/** A stored channel's credentialRef is not usable: nothing was signed, nothing was sent. */
function credentialRefRefused(ch: ChannelRecord): ChannelDispatchResult {
  console.warn(
    `[op-channel] webhook not sent ${JSON.stringify({
      operator: ch.operatorSlug,
      channel: ch.id,
      code: "credential_ref_not_allowed",
    })}`,
  );
  return {
    channelId: ch.id,
    transport: "webhook",
    delivered: false,
    error: "credential_ref_not_allowed",
    warning: CREDENTIAL_REF_NOT_USABLE,
  };
}

/**
 * Vault resolution — the ONLY place a PCC_VAULT_* variable is read, and only
 * for a (slug, ref) pair the gateway operator allowlisted (see the allowlist
 * block above). Returns undefined when the pair is not allowlisted or the
 * secret is unset or empty; callers must treat both identically. The real
 * vault lives in the gatecraft-credentials layer (see ai/research/gatecraft);
 * this env-backed stub keeps the surface stable so the rest of the system can
 * develop against it.
 */
function resolveChannelSecret(operatorSlug: string, ref: string): string | undefined {
  if (!isChannelCredentialAllowed(operatorSlug, ref)) return undefined;
  const secret = process.env[`PCC_VAULT_${vaultKeyFor(ref)}`];
  return secret ? secret : undefined;
}

// ── Who may see and change an operator's channels ──────────────────────────

/** Channels one operator may keep. attachChannel refuses the next one. */
export const MAX_CHANNELS_PER_OPERATOR = 20;
/** Test dispatches one operator may start per window. */
export const MAX_CHANNEL_TESTS_PER_WINDOW = 10;
export const CHANNEL_TEST_WINDOW_MS = 3_600_000;
const channelTests = new Map<string, { count: number; windowStart: number }>();

/** Counts one test dispatch for the operator; false once the window's tests are used up. */
function mayTestChannels(operatorSlug: string, now = Date.now()): boolean {
  const key = operatorSlug.trim().toLowerCase();
  const entry = channelTests.get(key);
  if (!entry || now - entry.windowStart > CHANNEL_TEST_WINDOW_MS) {
    channelTests.set(key, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= MAX_CHANNEL_TESTS_PER_WINDOW) return false;
  entry.count++;
  return true;
}

export interface ChannelRefusal { status: 401 | 403 | 404 | 503; body: Record<string, string> }

export const OPERATOR_NOT_FOUND = {
  error: "operator_not_found",
  message: "No operator with this id has a machine registered here.",
};
const CHANNEL_NOT_FOUND = { error: "not_found", message: "No channel with this id exists." };
/** The refusal to a caller whose key may run the operator's machines but who hasn't proven the operator's wallet. */
export const CHANNELS_NEED_OPERATOR_PROOF = {
  error: "forbidden",
  reason: "operator_proof_required",
  message:
    "Your key may run this operator's machines, but its notification channels need more: the sign-up key the operator was registered with, proof that you control the operator's wallet (wallet sign-in, or a key or session of that signed-in wallet), or the gateway admin secret. A key's operator id that only names the operator is not that proof.",
};

/**
 * Null when the caller may read and change the channels of `operatorSlug`; otherwise the refusal.
 * The operator slug is a kernel's operatorAddress. Allowed: the gateway admin, or a wallet the
 * caller proved that equals the slug and operates at least one registered kernel. A claimed
 * identity (an API key's operator id) is not proof: a caller whose key may run the operator's machines
 * gets 403 with CHANNELS_NEED_OPERATOR_PROOF, so its program can say what is missing (the rule
 * refuseKernelRead has for a kernel's records). Everybody else gets the answer an operator without
 * machines gets, so the answer never tells whether the operator exists.
 */
export function refuseChannelAccess(req: FastifyRequest, operatorSlug: string, write = false): ChannelRefusal | null {
  const a = authorityOf(req);
  if (a.admin || isAdminCaller(req)) return null;
  if (isAnonymous(a)) return { status: 401, body: AUTHENTICATION_REQUIRED };
  const owner = ownerOf(operatorSlug);
  if (owner === null) return { status: 404, body: OPERATOR_NOT_FOUND };
  let kernel: { operatorAddress: string } | undefined;
  try {
    const { shopKernels } = schema;
    kernel = getStore().db
      .select({ operatorAddress: shopKernels.operatorAddress })
      .from(shopKernels)
      .where(sql`lower(trim(${shopKernels.operatorAddress})) = ${owner}`)
      .limit(1)
      .get();
  } catch (err) {
    req.log.warn({ err }, "kernel read for an operator channel check failed");
    return { status: 503, body: { error: "read_failed", message: "The operator's kernels could not be read to check who operates them. Try again shortly." } };
  }
  if (!kernel) return { status: 404, body: OPERATOR_NOT_FOUND };
  if (!mayDecide(a, kernel.operatorAddress)) {
    return mayOperate(a, kernel.operatorAddress)
      ? { status: 403, body: CHANNELS_NEED_OPERATOR_PROOF }
      : { status: 404, body: OPERATOR_NOT_FOUND };
  }
  // Writing endpoints and sending test messages needs a key or bearer session, not the cookie alone.
  if (write && provenByCookieOnly(a)) return { status: 403, body: EXPLICIT_CREDENTIAL_REQUIRED };
  return null;
}

/**
 * The same rule for callers that carry no request, such as the A2A channel skills: the admin, or a
 * proven wallet equal to the slug that operates a registered kernel. A failed kernel read refuses.
 */
export function mayAttachChannelAs(admin: boolean, provenWallet: string | null, operatorSlug: unknown): boolean {
  if (admin) return true;
  const owner = ownerOf(operatorSlug);
  if (owner === null || provenWallet === null || provenWallet.toLowerCase() !== owner) return false;
  try {
    const { shopKernels } = schema;
    const kernel = getStore().db
      .select({ operatorAddress: shopKernels.operatorAddress })
      .from(shopKernels)
      .where(sql`lower(trim(${shopKernels.operatorAddress})) = ${owner}`)
      .limit(1)
      .get();
    return kernel !== undefined && mayDecide({ admin: false, provenWallet, claimed: null } as Parameters<typeof mayDecide>[0], kernel.operatorAddress);
  } catch {
    return false;
  }
}

/**
 * What every answer that attaches a channel says, over HTTP and over A2A alike: channels live in
 * memory only, and the two ways to attach one again after a restart.
 */
export function channelKeptNotice(operatorSlug: string): { kept: string; keptNote: string } {
  return {
    kept: "until the server restarts",
    keptNote: "Notification channels live in the server's memory. After a restart, attach this channel again: " +
      `POST /api/operators/${encodeURIComponent(operatorSlug)}/channels with the same body, ` +
      `or A2A tasks/send with skill pcc-attach-channel and operatorSlug "${operatorSlug}".`,
  };
}

// ── HTTP routes ────────────────────────────────────────────────────────────

export async function operatorChannelsRoutes(app: FastifyInstance): Promise<void> {
  /**
   * POST /api/operators/:slug/channels — add a channel.
   * Called by the operator's onboarding agent after it has had the
   * conversation that produced the channel record. PCC accepts any
   * combination of fields that satisfies the envelope. Kept until the server
   * restarts (memory only); the answer says so.
   */
  app.post<{
    Params: { slug: string };
    Body: ChannelInput;
  }>("/api/operators/:slug/channels", async (req, reply) => {
    const refused = refuseChannelAccess(req, req.params.slug, true);
    if (refused) return reply.status(refused.status).send(refused.body);
    try {
      const ch = attachChannel(req.params.slug, req.body ?? ({} as ChannelInput));
      // Channels live in memory only: the answer says so, so the operator attaches them again after a restart.
      return reply.status(201).send({ channel: ch, ...channelKeptNotice(req.params.slug) });
    } catch (e) {
      const err = e as Error & { code?: string };
      return reply.status(400).send({
        error: err.code ?? "invalid_body",
        message: err.message,
      });
    }
  });

  app.get<{ Params: { slug: string } }>(
    "/api/operators/:slug/channels",
    async (req, reply) => {
      const refused = refuseChannelAccess(req, req.params.slug);
      if (refused) return reply.status(refused.status).send(refused.body);
      const ids = byOperator.get(slugKey(req.params.slug));
      const list = ids ? Array.from(ids).map((i) => channels.get(i)).filter(Boolean) : [];
      return reply.status(200).send({ channels: list });
    },
  );

  app.patch<{
    Params: { id: string };
    Body: Partial<ChannelRecord>;
  }>("/api/operators/channels/:id", async (req, reply) => {
    const ch = channels.get(req.params.id);
    if (!ch) return reply.status(404).send(CHANNEL_NOT_FOUND);
    const refused = refuseChannelAccess(req, ch.operatorSlug, true);
    if (refused) return reply.status(refused.status).send(refused.status === 404 ? CHANNEL_NOT_FOUND : refused.body);
    const patch: Partial<ChannelRecord> = req.body && typeof req.body === "object" ? req.body : {};
    const merged: ChannelRecord = {
      ...ch,
      ...patch,
      id: ch.id,
      operatorSlug: ch.operatorSlug,
      createdAt: ch.createdAt,
      updatedAt: nowIso(),
    };
    // PATCH must not be a way around the attach-time rules: whatever the patch
    // touches is validated on the MERGED record, and nothing is written when
    // it fails. A patch that touches neither field (rename, disable) is never
    // blocked by a stale stored value, so an operator can still switch off a
    // channel that predates the rules; send time refuses it either way.
    try {
      if ("transport" in patch || "endpoint" in patch) {
        assertWebhookUrlAllowed(merged.transport, merged.endpoint);
      }
      if ("credentialRef" in patch) {
        assertCredentialRefAllowed(merged.operatorSlug, merged.credentialRef);
      }
    } catch (e) {
      const err = e as CodedError;
      return reply.status(400).send({ error: err.code, message: err.message });
    }
    channels.set(ch.id, merged);
    return reply.status(200).send({ channel: merged });
  });

  app.delete<{ Params: { id: string } }>(
    "/api/operators/channels/:id",
    async (req, reply) => {
      const ch = channels.get(req.params.id);
      if (!ch) return reply.status(404).send(CHANNEL_NOT_FOUND);
      const refused = refuseChannelAccess(req, ch.operatorSlug, true);
      if (refused) return reply.status(refused.status).send(refused.status === 404 ? CHANNEL_NOT_FOUND : refused.body);
      channels.delete(ch.id);
      byOperator.get(slugKey(ch.operatorSlug))?.delete(ch.id);
      return reply.status(200).send({ deleted: true });
    },
  );

  /**
   * POST /api/operators/:slug/channels/test — fire a synthetic job at every
   * enabled channel so the operator's agent (and the human watching) can
   * verify the integration end-to-end before any real job lands.
   */
  app.post<{ Params: { slug: string } }>(
    "/api/operators/:slug/channels/test",
    async (req, reply) => {
      const refused = refuseChannelAccess(req, req.params.slug, true);
      if (refused) return reply.status(refused.status).send(refused.body);
      if (!mayTestChannels(req.params.slug)) {
        return reply.status(429).send({
          error: "channel_test_limit_reached",
          message: `This operator has used its ${MAX_CHANNEL_TESTS_PER_WINDOW} test dispatches for this hour. Try again later.`,
        });
      }
      const results = await dispatchToChannels(req.params.slug, {
        jobId: "test_" + randomBytes(4).toString("hex"),
        contextRef: "synthetic",
        summary: "TEST DISPATCH — your channel is wired up correctly.",
      });
      return reply.status(200).send({ results });
    },
  );
}

/** Test helper. */
export function _clearOperatorChannelsForTests(): void {
  channels.clear();
  byOperator.clear();
  channelTests.clear();
}
