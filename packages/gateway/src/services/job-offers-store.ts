/**
 * Job-offers store — the generic matching primitive at the heart of PCC.
 *
 * Gateway holds primitives; adapters hold category-specific shape. Every
 * PCC adapter (pcc-courier, pcc-dominos, pcc-hamilton, pcc-kdense,
 * pcc-opentrons, future ones in their own repos) needs the same matching
 * surface: "post an open offer, operators with matching capabilities poll
 * + claim, lifecycle proceeds." This store IS that surface.
 *
 * Generalized from `courier-jobs-store.ts` (xray's v0.2 fold) so that
 * `capability_type` is first-class and `requirements` is opaque JSON
 * validated against the registered capability schema (when one exists).
 *
 * Mirrors the original surface, with names generalized:
 *   • POST   /api/job-offers                   — create open offer
 *   • GET    /api/job-offers/open              — operator/driver feed
 *   • GET    /api/job-offers/:id               — single offer + events
 *   • POST   /api/job-offers/:id/claim         — race-safe claim
 *   • POST   /api/job-offers/:id/events        — operator progress
 *   • POST   /api/job-offers/:id/heartbeat     — poster liveness
 *   • PATCH  /api/job-offers/:id               — poster edits
 *   • DELETE /api/job-offers/:id               — poster cancels
 *   • GET    /api/job-offers/healthz           — liveness
 *
 * Background sweeper handles: TTL expiry, heartbeat-loss expiry, and periodic
 * re-verify against sourceVerifyUrl.
 *
 * Persistence: SQLite (raw SQL via better-sqlite3), wired into the gateway
 * store at boot. In-memory mode (no sqlite handle) is the default for tests.
 *
 * Auth boundary: apiGate proves a caller's wallet or API-key identity. The
 * store privately binds posting and claiming identities and enforces the
 * shared event roles and lifecycle before any mutation.
 */

import { sameIdentity } from "../auth/buyer-identity.js";
import {
  checkOutboundUrl, guardedFetch, OutboundError,
  type GuardedFetchResponse, type OutboundUrlRefusal,
} from "./outbound-url-guard.js";
import { coarseCoordinate } from "./job-offer-public.js";
import {
  CLAIMER_DIGEST_KEY,
  CLAIMER_EVENT_KINDS,
  EVENT_TRANSITIONS,
  POSTER_DIGEST_KEY,
  POSTER_EVENT_KINDS,
  SERVER_EVENT_KINDS,
  identityDigest,
  type OfferCaller,
} from "./job-offer-event-rules.js";

// Structural type for the raw better-sqlite3 handle we get from
// drizzle's `db.$client`. Avoiding a direct better-sqlite3 import keeps
// the gateway's dependency surface unchanged (it pulls better-sqlite3
// transitively through @pcc/store).
export interface SqliteDatabaseLike {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  exec?(sql: string): unknown;
}

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * Optional GeoJSON polygon for area-bound capabilities (e.g., service area
 * for courier, drone-survey footprint). When present, the offer is filtered
 * out of /open feeds whose ?within= probe falls outside this polygon.
 */
export type GeoFence = {
  type: "Polygon";
  coordinates: number[][][];
} | null;

/**
 * Pricing model — generalized from courier's flat feeUSD field. Covers:
 *   • fixed-amount (e.g. courier $7 fee, pizza $21.71 total)
 *   • quote-required (operator must respond with a quote before claim)
 *   • per-unit (e.g. $40/sample lab work, $2/gpu-hour compute)
 */
export interface PricingSpec {
  amount: number;                 // base amount or per-unit price
  currency: "USD" | "USDC" | "ETH" | "BTC" | string;
  model: "fixed" | "quote-required" | "per-unit";
  unit?: string;                  // e.g. "sample", "gpu-hour", "mile"
}

/**
 * Evidence requirements per category (Part C of categorization doc).
 * Lab work: chain-of-custody. Manufacturing: dimensional measurement +
 * photo-with-nonce-card. Compute: heartbeats + uptime metrics. Opaque to
 * the gateway; carried so operators can know what to deliver.
 */
export interface EvidenceRequirements {
  events_required?: string[];     // e.g. ["intake", "instrument_run", "completion"]
  photos_required?: boolean;
  raw_data_required?: boolean;
  chain_of_custody?: boolean;
  tier_required?: 0 | 1 | 2 | 3;
  [k: string]: unknown;
}

export type JobOfferStatus =
  | "open"
  | "claimed"
  | "in_progress"
  | "delivered"
  | "settled"
  | "cancelled"
  | "expired"
  | "disputed";

export interface JobOffer {
  id: string;
  capabilityType: string;            // e.g. "courier.dispatch", "pizza.order", "lab.hplc", "opentrons.runProtocol"
  requirements: Record<string, unknown>;  // category-specific opaque shape; validated against schema if registered
  requirementsValidated: boolean;    // true if capability type's schema matched; false if no schema registered (graceful degrade)
  serviceAreaGeofence: GeoFence;
  pricing: PricingSpec;
  deadlineIso: string | null;        // optional hard deadline
  assuranceTier: 0 | 1 | 2 | 3 | null;
  evidenceRequirements: EvidenceRequirements | null;
  sourceVerifyUrl: string | null;
  requireHeartbeat: boolean;

  posterDid: string | null;          // DID of the agent who posted the offer
  posterKernelId: string | null;     // optional — when poster is a kernel rebroadcasting
  idempotencyKey: string | null;

  status: JobOfferStatus;
  postedAt: string;
  validUntil: string;

  claimedByKernelId: string | null;
  claimedAt: string | null;
  claimSignature: string | null;
  driverEtaMin?: number | null;      // generic ETA (operator commit-by time)
  driverContact?: string | null;

  verified: boolean;
  lastVerifyAt: string | null;
  /**
   * Why a re-verify could not reach the source: the outbound guard's address rule refused its
   * address. Such an offer stays open and unverified instead of being cancelled; null or absent otherwise.
   */
  unverifiedReason?: UnverifiedReason | null;
  lastHeartbeatAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
}

export interface UnverifiedReason {
  reason: "source_url_not_allowed" | "verify_request_failed";
  /** The guard rule: a refusal of the address itself, or blocked_destination / redirect_not_followed. */
  rule: OutboundUrlRefusal | "blocked_destination" | "redirect_not_followed";
  since: string;
}

export interface JobOfferEvent {
  at: string;
  event: string;                     // "posted" | "claimed" | "acknowledged" | "in_progress" | "progress_update" | "delivered" | "error" | "patched" | "expired" | "cancelled" | "heartbeat" | ...
  [k: string]: unknown;
}

export interface CreateJobOfferInput {
  id?: string;                       // optional — caller-provided id (used by courier-shim for deliveryId)
  capabilityType: string;
  requirements: Record<string, unknown>;
  serviceAreaGeofence?: GeoFence;
  pricing: PricingSpec;
  deadline?: string | null;
  assuranceTier?: 0 | 1 | 2 | 3 | null;
  evidenceRequirements?: EvidenceRequirements | null;
  sourceVerifyUrl?: string | null;
  requireHeartbeat?: boolean;
  posterDid?: string | null;
  posterKernelId?: string | null;
  idempotencyKey?: string | null;
  validUntilIso?: string | null;     // optional explicit TTL; otherwise default 2h or driven by requirements.pickupReadyAt
}

export interface ClaimInput {
  kernelId: string;
  claimSignature?: string;
  etaMin?: number;
  contact?: string;
}

// ── Capability schema lookup (graceful degrade) ────────────────────────────

/**
 * Validator hook for capability-type-specific schemas. Returns:
 *   - { ok: true, validated: true } when a schema exists for the type and
 *     the requirements pass.
 *   - { ok: true, validated: false } when no schema is registered for the
 *     type — graceful degrade, accept the offer with `requirementsValidated:
 *     false`.
 *   - { ok: false, error: "<reason>" } when a schema exists and rejects.
 *
 * Today the capability-type schema infrastructure (capability-facade,
 * `buildExecuteInputSchema` in routes/capabilities.ts) is scoped to
 * templates; full schema-per-type isn't wired yet. We accept all requirements
 * shapes as opaque JSON and mark requirements_validated=false until the
 * capability schema registry lands. See followups in
 * docs/JOB_OFFERS.md.
 */
export type CapabilitySchemaValidator = (
  capabilityType: string,
  requirements: Record<string, unknown>,
) => Promise<{ ok: true; validated: boolean } | { ok: false; error: string }>;

const defaultSchemaValidator: CapabilitySchemaValidator = async () => {
  // Graceful degrade — no schema registry connected yet. Accept all
  // requirements shapes; downstream consumers (the LLM-at-user-agent layer,
  // the operator claim flow) are responsible for shape correctness.
  return { ok: true, validated: false };
};

// ── Helpers ────────────────────────────────────────────────────────────────

const HEARTBEAT_GRACE_MS = 5 * 60 * 1000;

export const nowIso = (): string => new Date().toISOString();
export const nowMs = (): number => Date.now();

const isoToMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

export const haversineMiles = (
  lat1: number, lng1: number, lat2: number, lng2: number,
): number => {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 3958.7613;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
};

/**
 * Compute default TTL. Logic:
 *   - If caller provided explicit validUntilIso, use it.
 *   - If the requirements blob carries a `pickupReadyAt` (courier convention)
 *     or `deadline` (generic), TTL = that + 30min grace.
 *   - Otherwise: postedAt + 2h.
 */
export const computeValidUntilMs = (
  requirements: Record<string, unknown>,
  postedAtIso: string,
  explicitValidUntilIso?: string | null,
): number => {
  if (explicitValidUntilIso) {
    const ms = isoToMs(explicitValidUntilIso);
    if (ms != null) return ms;
  }
  // Look for category-specific timing hints in requirements.
  const pickupReadyAt = typeof requirements.pickupReadyAt === "string"
    ? requirements.pickupReadyAt
    : null;
  const deadline = typeof requirements.deadline === "string"
    ? requirements.deadline
    : null;
  const hint = pickupReadyAt ?? deadline;
  const hintMs = hint ? isoToMs(hint) : null;
  if (hintMs != null) return hintMs + 30 * 60 * 1000;
  const postedMs = isoToMs(postedAtIso) ?? nowMs();
  return postedMs + 2 * 60 * 60 * 1000;
};

// Pull a {lat,lng} from common requirements shapes for haversine filtering.
// Tries pickup.{lat,lng} (courier shape), location.{lat,lng} (lab/site
// shape), and origin.{lat,lng}.
export function extractRequirementsCoords(
  requirements: Record<string, unknown>,
): { lat: number; lng: number } | null {
  const probes: Array<Record<string, unknown> | undefined> = [
    requirements.pickup as Record<string, unknown> | undefined,
    requirements.location as Record<string, unknown> | undefined,
    requirements.origin as Record<string, unknown> | undefined,
    requirements,
  ];
  for (const p of probes) {
    if (!p) continue;
    const lat = p.lat;
    const lng = p.lng;
    if (typeof lat === "number" && typeof lng === "number") {
      return { lat, lng };
    }
  }
  return null;
}

// Verify against external source. Same semantics as v0.2:
//   ok=true if HTTP 2xx (treats non-JSON 2xx as alive),
//   ok=false on non-2xx, on placed:false/valid:false, on fetch error.
// The address is caller-named: it passes the outbound guard when the offer is stored and on
// every fetch, redirects are never followed, and neither the answer nor an error text of that
// address is part of the result (the result carries only a reason and the HTTP status).
export type VerifyOk = { ok: true };
export type VerifyFail = {
  ok: false;
  reason: "http_non_2xx" | "source_says_not_real" | "verify_request_failed" | "source_url_not_allowed";
  status?: number;
  /** Which guard rule refused the address (source_url_not_allowed only). */
  refusal?: OutboundUrlRefusal;
  /** Set when the guard stopped the request at fetch time (verify_request_failed only), not the source. */
  addressRule?: "blocked_destination" | "redirect_not_followed";
  /** Text this server wrote itself; never text of the fetched address. */
  error?: string;
};
export type VerifyResult = VerifyOk | VerifyFail;

/** The prefix of the idempotency keys the server gives its own offers (services/job-offer-producer.ts). */
export const SERVER_OFFER_KEY_PREFIX = "bridge:";

/** Why a new offer's chosen id or idempotency key was refused. */
export type OfferKeyRefusal =
  | { ok: false; reason: "offer_key_reserved"; error: string }
  | { ok: false; reason: "offer_key_taken"; error: string };

// ── Limits (docs/JOB_OFFERS.md, "Limits") ─────────────────────────────────

/** Largest request body the create, PATCH and event routes accept (bytes). */
export const OFFER_BODY_LIMIT_BYTES = 16 * 1024;
/** Largest `requirements` an offer may hold, as JSON bytes, at create and after a PATCH merge. */
export const MAX_REQUIREMENTS_BYTES = 16 * 1024;
/** Most offers one poster may hold at a time (HELD_STATUSES); the server's own offers are not counted. */
export const MAX_OPEN_OFFERS_PER_POSTER = 200;
/**
 * A claim under a free name (an offer that names no machine, claimed under an id that is no
 * registered kernel of the caller) whose work has not begun (status `claimed`) ends this long after the latest of:
 * the claim, the time from which the work can begin (workBeginsAtMs), the claimer's last step (any event of
 * the claimer but a `note`), and the claim plus the arrival time the claimer gave (`etaMin`, stored as
 * `driverEtaMin`; only a finite number above zero counts). The offer opens again.
 */
export const FREE_CLAIM_LAPSE_MS = 60 * 60 * 1000;
/**
 * A free-name claim whose work has not begun ends at the latest this long after the later of the claim and the
 * time from which the work can begin, whatever the claimer sent (steps and `etaMin` alike).
 */
export const FREE_CLAIM_MAX_HOLD_MS = 24 * 60 * 60 * 1000;
/**
 * Most free-name claims that are not finished (`claimed` and not lapsed, or `in_progress`) that one claimer may hold
 * at a time; claims under a proven machine are not counted.
 */
export const MAX_OPEN_FREE_CLAIMS_PER_CLAIMER = 20;
/** The 409 body for a free-name claim over MAX_OPEN_FREE_CLAIMS_PER_CLAIMER (job-offer and courier claim routes). */
export function openClaimLimitBody(limit: number): { error: "open_claim_limit"; limit: number; message: string } {
  return {
    error: "open_claim_limit",
    limit,
    message: "You hold the most unfinished claims under a free name that one claimer may hold: deliver one, let a claim whose work has not begun lapse, or wait until a poster cancels one. Claims under a machine you operate are not counted.",
  };
}

/** The event kind that is no step: a `note` renews no free-name claim. */
const NO_STEP_EVENT = "note";

/**
 * The time from which an offer's work can begin, or null when the offer names none (its work can begin at once).
 * Any offer whose requirements carry `requirements.pickupReadyAt` names it (a courier offer, `courier.dispatch`, does),
 * the convention computeValidUntilMs reads too; only the poster sets it (`deadline` is when the work must end).
 */
export function workBeginsAtMs(offer: Pick<JobOffer, "requirements">): number | null {
  const ready = offer.requirements?.pickupReadyAt;
  return typeof ready === "string" ? isoToMs(ready) : null;
}

/** Private marker in a stored row's data: the claim was taken under a free name. */
const FREE_CLAIM_KEY = "_freeClaim";
/** Idempotency-key scope of the server's own offers (keys with SERVER_OFFER_KEY_PREFIX). */
const SERVER_KEY_SCOPE = "server";
/** Idempotency-key scope of offers posted with no proven identity. */
const NO_IDENTITY_KEY_SCOPE = "none";
/**
 * Statuses in which an offer is held: open, or claimed and not yet delivered. Only these count
 * toward MAX_OPEN_OFFERS_PER_POSTER, and only these are loaded at a start of the server; any
 * other offer is read from its row when somebody names it.
 */
const HELD_STATUSES: ReadonlySet<JobOfferStatus> = new Set(["open", "claimed", "in_progress"]);

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? "", "utf8");

/** The kernel an offer names for its work (requirements.matchedKernelId), or null when it names none. */
export function boundKernelOf(offer: Pick<JobOffer, "requirements">): string | null {
  const k = offer.requirements?.matchedKernelId;
  return typeof k === "string" && k.length > 0 ? k : null;
}

export type VerifyFn = (url: string) => Promise<VerifyResult>;

const VERIFY_TIMEOUT_MS = 8000;

const defaultVerifyFn: VerifyFn = async (url) => {
  let res: GuardedFetchResponse;
  try {
    res = await guardedFetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      timeoutMs: VERIFY_TIMEOUT_MS,
      keepBody: true,
    });
  } catch (err) {
    if (err instanceof OutboundError && err.code === "invalid_url") {
      return { ok: false, reason: "source_url_not_allowed", refusal: err.reason as OutboundUrlRefusal };
    }
    if (err instanceof OutboundError && (err.code === "blocked_destination" || err.code === "redirect_not_followed")) {
      return { ok: false, reason: "verify_request_failed", addressRule: err.code };
    }
    return { ok: false, reason: "verify_request_failed" };
  }
  if (!res.ok) return { ok: false, reason: "http_non_2xx", status: res.status };
  let body: unknown;
  try {
    body = JSON.parse((res.body ?? Buffer.alloc(0)).toString("utf8"));
  } catch {
    return { ok: true };
  }
  if (
    body && typeof body === "object" &&
    ((body as Record<string, unknown>).placed === false ||
     (body as Record<string, unknown>).valid === false)
  ) {
    return { ok: false, reason: "source_says_not_real", status: res.status };
  }
  return { ok: true };
};

type SweepCounts = { expired: number; reverified: number; autoCancelled: number };

// ── Store ──────────────────────────────────────────────────────────────────

export interface JobOffersStoreOptions {
  /** Provide a sqlite db for persistent storage; omit for pure in-memory. */
  sqlite?: SqliteDatabaseLike;
  /** Override the source-verify implementation (tests inject a stub). */
  verify?: VerifyFn;
  /** Override "now" for tests. */
  now?: () => Date;
  /** Override the capability-schema validator (defaults to graceful-degrade no-op). */
  validateSchema?: CapabilitySchemaValidator;
}

/**
 * Storage + business logic for generic job offers. Pure functions over Map +
 * optional SQLite write-through for durability across restarts. Sweeper is
 * separate (services/job-offers-sweeper.ts).
 */
export class JobOffersStore {
  private readonly offers = new Map<string, JobOffer>();
  private readonly events = new Map<string, JobOfferEvent[]>();
  private readonly posterDigests = new Map<string, string>();
  private readonly claimerDigests = new Map<string, string>();
  private readonly claimLocks = new Map<string, Promise<void>>();
  /** Offers whose current claim was taken under a free name (see FREE_CLAIM_LAPSE_MS). */
  private readonly freeClaims = new Set<string>();
  /** Machines whose finished claimed offers were read from their rows in this process (listClaimedBy). */
  private readonly claimedRowsRead = new Set<string>();
  /** (key scope, idempotency key) -> id; a caller's key is looked up only within its own scope. */
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly verify: VerifyFn;
  private readonly validateSchema: CapabilitySchemaValidator;
  private readonly nowFn: () => Date;
  private readonly sqlite: SqliteDatabaseLike | undefined;

  constructor(opts: JobOffersStoreOptions = {}) {
    this.sqlite = opts.sqlite;
    this.verify = opts.verify ?? defaultVerifyFn;
    this.validateSchema = opts.validateSchema ?? defaultSchemaValidator;
    this.nowFn = opts.now ?? (() => new Date());
    if (this.sqlite) this.hydrateFromSqlite();
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  private nowMs(): number {
    return this.nowFn().getTime();
  }

  private lapseReason(offer: JobOffer, nowMs: number): "ttl_passed" | "heartbeat_lost" | null {
    if (offer.status !== "open") return null;
    const validUntilMs = isoToMs(offer.validUntil);
    if (validUntilMs != null && validUntilMs < nowMs) return "ttl_passed";
    if (offer.requireHeartbeat) {
      const lastHbMs = isoToMs(offer.lastHeartbeatAt) ?? isoToMs(offer.postedAt);
      if (lastHbMs != null && nowMs - lastHbMs > HEARTBEAT_GRACE_MS) return "heartbeat_lost";
    }
    return null;
  }

  /**
   * When the offer's current free-name claim lapses (ms), or null when nothing lapses: no claim, a claim under a
   * proven machine, or work that has begun. FREE_CLAIM_LAPSE_MS after the latest of the claim, the time the work can
   * begin, the claimer's last step and the claim plus the claimer's `etaMin` (a finite number above zero, else
   * none); at the latest FREE_CLAIM_MAX_HOLD_MS after the later of the claim and the time the work can begin.
   */
  private claimLapsesAtMs(offer: JobOffer): number | null {
    return this.claimLapseOf(offer)?.ms ?? null;
  }

  /** claimLapsesAtMs with the end that comes first: the hour after the latest of those times, or the longest hold. */
  private claimLapseOf(offer: JobOffer): { ms: number; because: "an_hour_without_a_step" | "longest_hold" } | null {
    if (offer.status !== "claimed" || !this.freeClaims.has(offer.id)) return null;
    const claimedMs = isoToMs(offer.claimedAt);
    if (claimedMs == null) return null;
    const holdFromMs = Math.max(claimedMs, workBeginsAtMs(offer) ?? claimedMs);
    let lastMs = holdFromMs;
    const eta: unknown = offer.driverEtaMin;
    if (typeof eta === "number" && Number.isFinite(eta) && eta > 0) lastMs = Math.max(lastMs, claimedMs + eta * 60_000);
    for (const e of this.events.get(offer.id) ?? []) {
      const at = isoToMs(e.at) ?? 0;
      if (e.by === "claimer" && e.event !== NO_STEP_EVENT && at > lastMs) lastMs = at;
    }
    const hourEndsMs = lastMs + FREE_CLAIM_LAPSE_MS;
    const holdEndsMs = holdFromMs + FREE_CLAIM_MAX_HOLD_MS;
    return hourEndsMs < holdEndsMs ? { ms: hourEndsMs, because: "an_hour_without_a_step" } : { ms: holdEndsMs, because: "longest_hold" };
  }

  /** True when the offer's free-name claim has lapsed (see claimLapsesAtMs). */
  private claimLapsed(offer: JobOffer, nowMs: number): boolean {
    const lapsesAt = this.claimLapsesAtMs(offer);
    return lapsesAt !== null && nowMs > lapsesAt;
  }

  /**
   * When the caller's claim on this offer lapses (ISO), for the claimer alone: null for anybody else, and null
   * where nothing lapses.
   */
  claimLapsesAtFor(id: string, caller: OfferCaller | null): string | null {
    if (caller === null) return null;
    const offer = this.find(id);
    if (offer === undefined || !this.isClaimer(offer, caller) || this.claimLapsed(offer, this.nowMs())) return null;
    const ms = this.claimLapsesAtMs(offer);
    return ms === null ? null : new Date(ms).toISOString();
  }

  /**
   * For the claimer alone: when its claim lapses (`claimLapsesAt`) and which end comes first (`claimLapsesBecause`);
   * both null for anybody else and where nothing lapses. The offer's own end (`validUntil`) ends no claim.
   */
  claimDeadlineFor(id: string, caller: OfferCaller | null): { claimLapsesAt: string | null; claimLapsesBecause: "an_hour_without_a_step" | "longest_hold" | null } {
    const claimLapsesAt = this.claimLapsesAtFor(id, caller);
    const lapse = claimLapsesAt === null ? null : this.claimLapseOf(this.find(id)!);
    return { claimLapsesAt, claimLapsesBecause: lapse?.because ?? null };
  }

  /** The claimer's free-name claims that are not finished: `claimed` and not lapsed, or `in_progress`. */
  private openFreeClaimsOf(claimerDigest: string): number {
    const now = this.nowMs();
    let n = 0;
    for (const id of this.freeClaims) {
      const o = this.offers.get(id);
      if (!o || this.claimerDigests.get(id) !== claimerDigest) continue;
      if (o.status === "in_progress" || (o.status === "claimed" && !this.claimLapsed(o, now))) n++;
    }
    return n;
  }

  /** Ends a lapsed free-name claim: the offer is open again and the claim is forgotten. */
  private reopenLapsedClaim(offer: JobOffer): void {
    offer.status = "open";
    offer.claimedByKernelId = null;
    offer.claimedAt = null;
    offer.claimSignature = null;
    offer.driverEtaMin = null;
    offer.driverContact = null;
    this.claimerDigests.delete(offer.id);
    this.freeClaims.delete(offer.id);
    this.persistOffer(offer);
    this.appendEvent(offer.id, { at: this.nowIso(), event: "open", reason: "claim_lapsed" });
  }

  /** Idempotency-key scope of a stored offer: the server's keys, else its poster digest. */
  private keyScopeOf(offer: JobOffer): string {
    if (offer.idempotencyKey?.startsWith(SERVER_OFFER_KEY_PREFIX)) return SERVER_KEY_SCOPE;
    return this.posterDigests.get(offer.id) ?? NO_IDENTITY_KEY_SCOPE;
  }

  private static indexKey(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  /** The stored idempotency_key column: the server's keys as they are, a poster's key under its scope. */
  private static columnKey(scope: string, key: string): string {
    return scope === SERVER_KEY_SCOPE ? key : `${scope}:${key}`;
  }

  private isPoster(offer: JobOffer, caller: OfferCaller): boolean {
    return this.posterDigests.get(offer.id) === identityDigest(caller.identity) || (
      caller.wallet !== null && typeof offer.posterDid === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(offer.posterDid) && sameIdentity(caller.wallet, offer.posterDid)
    );
  }

  private isClaimer(offer: JobOffer, caller: OfferCaller): boolean {
    return this.claimerDigests.get(offer.id) === identityDigest(caller.identity);
  }

  /** True when the caller holds the offer's claim (the claimer digest recorded at claim time). */
  isClaimerOf(id: string, caller: OfferCaller | null): boolean {
    if (caller === null) return false;
    const offer = this.find(id);
    return offer !== undefined && this.isClaimer(offer, caller);
  }

  isParty(id: string, caller: OfferCaller | null): boolean {
    if (caller === null) return false;
    const offer = this.find(id);
    return offer !== undefined && (this.isPoster(offer, caller) || this.isClaimer(offer, caller));
  }

  // ── Hydration (boot recovery) ────────────────────────────────────────────

  /**
   * A start of the server loads only offers that can still take a step (not settled, cancelled
   * or expired) and their events. A finished offer is read from its row when somebody names it.
   */
  private hydrateFromSqlite(): void {
    if (!this.sqlite) return;
    try {
      const held = [...HELD_STATUSES];
      const rows = this.sqlite
        .prepare(`SELECT id, data FROM job_offers WHERE status IN (${held.map(() => "?").join(", ")})`)
        .all(...held) as Array<{ id: string; data: string }>;
      for (const r of rows) this.adoptRow(r.data);
    } catch {
      // Tables may not exist yet on first boot — migrate.ts will create them.
    }
  }

  /** Parses a stored row into memory with its private digests, markers and events. */
  private adoptRow(data: string): JobOffer | undefined {
    let offer: JobOffer & Record<string, unknown>;
    try {
      offer = JSON.parse(data) as JobOffer & Record<string, unknown>;
    } catch {
      return undefined; // skip corrupt rows
    }
    const posterDigest = offer[POSTER_DIGEST_KEY];
    if (typeof posterDigest === "string" && /^[0-9a-f]{64}$/.test(posterDigest)) {
      this.posterDigests.set(offer.id, posterDigest);
    }
    delete offer[POSTER_DIGEST_KEY];
    const claimerDigest = offer[CLAIMER_DIGEST_KEY];
    if (typeof claimerDigest === "string" && /^[0-9a-f]{64}$/.test(claimerDigest)) {
      this.claimerDigests.set(offer.id, claimerDigest);
    }
    delete offer[CLAIMER_DIGEST_KEY];
    if (offer[FREE_CLAIM_KEY] === true) this.freeClaims.add(offer.id);
    delete offer[FREE_CLAIM_KEY];
    this.offers.set(offer.id, offer);
    if (offer.idempotencyKey) {
      this.idempotencyIndex.set(JobOffersStore.indexKey(this.keyScopeOf(offer), offer.idempotencyKey), offer.id);
    }
    try {
      const eventRows = this.sqlite!
        .prepare("SELECT data FROM job_offer_events WHERE offer_id = ? ORDER BY id ASC")
        .all(offer.id) as Array<{ data: string }>;
      const list: JobOfferEvent[] = [];
      for (const e of eventRows) {
        try { list.push(JSON.parse(e.data) as JobOfferEvent); } catch { /* skip */ }
      }
      this.events.set(offer.id, list);
    } catch { /* no events table yet */ }
    return offer;
  }

  /** The offer with this id: in memory, or a finished offer read from its row. */
  private find(id: string): JobOffer | undefined {
    const inMemory = this.offers.get(id);
    if (inMemory || !this.sqlite) return inMemory;
    try {
      const row = this.sqlite.prepare("SELECT data FROM job_offers WHERE id = ?").get(id) as { data: string } | undefined;
      return row ? this.adoptRow(row.data) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The offer stored under this key in this scope: in memory, or a finished offer read from its row. */
  private findByKey(scope: string, key: string): JobOffer | undefined {
    const id = this.idempotencyIndex.get(JobOffersStore.indexKey(scope, key));
    if (id) return this.offers.get(id);
    if (!this.sqlite) return undefined;
    try {
      // A row stored before keys were kept per poster holds the key as it was given.
      const select = this.sqlite.prepare("SELECT data FROM job_offers WHERE idempotency_key = ?");
      const row = (select.get(JobOffersStore.columnKey(scope, key)) ?? select.get(key)) as { data: string } | undefined;
      const offer = row ? this.adoptRow(row.data) : undefined;
      return offer && this.keyScopeOf(offer) === scope ? offer : undefined;
    } catch {
      return undefined;
    }
  }

  private persistOffer(offer: JobOffer): void {
    if (!this.sqlite) return;
    try {
      const data: Record<string, unknown> = { ...offer };
      const posterDigest = this.posterDigests.get(offer.id);
      if (posterDigest !== undefined) data[POSTER_DIGEST_KEY] = posterDigest;
      const claimerDigest = this.claimerDigests.get(offer.id);
      if (claimerDigest !== undefined) data[CLAIMER_DIGEST_KEY] = claimerDigest;
      if (this.freeClaims.has(offer.id)) data[FREE_CLAIM_KEY] = true;
      this.sqlite
        .prepare(`INSERT INTO job_offers
                    (id, capability_type, status, data, posted_at, poster_did, valid_until, idempotency_key)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    data = excluded.data,
                    valid_until = excluded.valid_until`)
        .run(
          offer.id,
          offer.capabilityType,
          offer.status,
          JSON.stringify(data),
          offer.postedAt,
          offer.posterDid,
          offer.validUntil,
          offer.idempotencyKey ? JobOffersStore.columnKey(this.keyScopeOf(offer), offer.idempotencyKey) : null,
        );
    } catch { /* non-fatal; in-memory copy is the source of truth */ }
  }

  private persistEvent(offerId: string, evt: JobOfferEvent): void {
    if (!this.sqlite) return;
    try {
      this.sqlite
        .prepare("INSERT INTO job_offer_events (offer_id, at, data) VALUES (?, ?, ?)")
        .run(offerId, evt.at, JSON.stringify(evt));
    } catch { /* non-fatal */ }
  }

  private appendEvent(offerId: string, evt: JobOfferEvent): void {
    if (!this.events.has(offerId)) this.events.set(offerId, []);
    this.events.get(offerId)!.push(evt);
    this.persistEvent(offerId, evt);
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /** True if an offer with this id is already in the store. */
  has(id: string): boolean { return this.find(id) !== undefined; }

  get(id: string): JobOffer | undefined { return this.find(id); }

  readStatus(offer: JobOffer): JobOfferStatus {
    const now = this.nowMs();
    if (this.claimLapsed(offer, now)) {
      return this.lapseReason({ ...offer, status: "open" }, now) !== null ? "expired" : "open";
    }
    return this.lapseReason(offer, now) !== null ? "expired" : offer.status;
  }

  readView(id: string): JobOffer | undefined {
    const offer = this.find(id);
    if (!offer) return undefined;
    if (this.claimLapsed(offer, this.nowMs())) {
      return {
        ...offer, status: this.readStatus(offer),
        claimedByKernelId: null, claimedAt: null, claimSignature: null, driverEtaMin: null, driverContact: null,
      };
    }
    return { ...offer, status: this.readStatus(offer) };
  }

  getEvents(id: string): JobOfferEvent[] { return this.events.get(id) ?? []; }

  size(capabilityType?: string): number {
    if (capabilityType === undefined) return this.offers.size;
    let n = 0;
    for (const o of this.offers.values()) if (o.capabilityType === capabilityType) n++;
    return n;
  }

  countByStatus(status: JobOfferStatus, capabilityType?: string): number {
    let n = 0;
    for (const o of this.offers.values()) {
      if (capabilityType !== undefined && o.capabilityType !== capabilityType) continue;
      if (this.readStatus(o) === status) n++;
    }
    return n;
  }

  /**
   * Look up an offer by idempotency key, within the key's scope: the server's own keys
   * (SERVER_OFFER_KEY_PREFIX) for `caller` undefined, otherwise the caller's own keys
   * (null: the keys of offers posted with no proven identity).
   */
  getByIdempotencyKey(key: string, caller?: OfferCaller | null): JobOffer | undefined {
    return this.findByKey(this.keyScopeFor(key, caller), key);
  }

  private keyScopeFor(key: string, caller: OfferCaller | null | undefined): string {
    if (caller === undefined && key.startsWith(SERVER_OFFER_KEY_PREFIX)) return SERVER_KEY_SCOPE;
    return caller ? identityDigest(caller.identity) : NO_IDENTITY_KEY_SCOPE;
  }

  /**
   * How many offers this poster digest holds now (HELD_STATUSES); the server's own offers are not counted.
   * An offer without a digest (posted before digests were kept) counts for nobody.
   */
  private openOffersOf(posterDigest: string): number {
    let n = 0;
    for (const o of this.offers.values()) {
      const digest = this.posterDigests.get(o.id);
      if (o.idempotencyKey?.startsWith(SERVER_OFFER_KEY_PREFIX)) continue;
      if (digest === posterDigest && HELD_STATUSES.has(this.readStatus(o))) n++;
    }
    return n;
  }

  /**
   * Create a new open offer. Returns the offer, or a typed failure for
   * verify or schema-validation problems.
   *
   * Idempotency: caller may supply `id` (used by courier-shim) or
   * `idempotencyKey` (standard). An id is shared by everybody: a match returns
   * the existing offer with `created:false` only to its poster, anyone else gets
   * `offer_key_taken`. An idempotency key belongs to its poster: it is looked up
   * only among that poster's own keys, so another poster's key never matches.
   * Keys with SERVER_OFFER_KEY_PREFIX are the server's own: a caller can't choose
   * one, and a server repeat gets the offer stored under it whatever poster that
   * offer records.
   */
  async create(
    input: CreateJobOfferInput,
    caller?: OfferCaller | null,
  ): Promise<
    | { ok: true; offer: JobOffer; created: boolean }
    | (VerifyFail & { ok: false })
    | { ok: false; reason: "schema_validation_failed"; error: string }
    | { ok: false; reason: "requirements_too_large"; limit: number }
    | { ok: false; reason: "open_offer_limit"; limit: number }
    | OfferKeyRefusal
  > {
    // A caller (null or not) is a route acting for somebody; undefined is the server's own offer.
    if (caller !== undefined && typeof input.idempotencyKey === "string" && input.idempotencyKey.startsWith(SERVER_OFFER_KEY_PREFIX)) {
      return { ok: false, reason: "offer_key_reserved", error: `Idempotency keys starting with "${SERVER_OFFER_KEY_PREFIX}" are the server's own.` };
    }
    // Idempotency. A repeated id returns the existing offer only to the one who posted it. An
    // offer posted with no proven identity (a caller apiGate let through without one, or one kept
    // from before digests were recorded) has no poster digest; it is returned to a repeat that has
    // none either, or to the proven wallet that its posterDid names. Otherwise the poster is
    // compared by digest: posterDid can be a claimed operator id.
    // A repeated idempotency key is looked up within its own scope only (keyScopeFor).
    const checkReplay = ():
      | { ok: true; offer: JobOffer; created: false }
      | OfferKeyRefusal
      | undefined => {
      const byId = input.id ? this.find(input.id) : undefined;
      if (byId) {
        const posterDigest = this.posterDigests.get(byId.id);
        const samePoster = caller
          ? posterDigest === identityDigest(caller.identity) || (posterDigest === undefined && this.isPoster(byId, caller))
          : posterDigest === undefined;
        if (!samePoster) {
          return { ok: false, reason: "offer_key_taken", error: "This offer id is already used by another poster." };
        }
        return { ok: true, offer: byId, created: false };
      }
      const key = input.idempotencyKey;
      if (!key) return undefined;
      let byKey = this.findByKey(this.keyScopeFor(key, caller), key);
      if (!byKey && caller) {
        // An offer kept from before digests were recorded sits in the no-identity scope: it is
        // returned to the proven wallet that its posterDid names, and to nobody else.
        const kept = this.findByKey(NO_IDENTITY_KEY_SCOPE, key);
        if (kept && this.isPoster(kept, caller)) byKey = kept;
      }
      return byKey ? { ok: true, offer: byKey, created: false } : undefined;
    };
    const replay = checkReplay();
    if (replay) return replay;

    // A new offer's source address is checked before it is stored, whatever verify function runs.
    // A repeat of a stored offer got that offer above, before its address is judged.
    if (input.sourceVerifyUrl) {
      const check = checkOutboundUrl(input.sourceVerifyUrl);
      if (!check.ok) return { ok: false, reason: "source_url_not_allowed", refusal: check.reason };
    }

    if (jsonBytes(input.requirements) > MAX_REQUIREMENTS_BYTES) {
      return { ok: false, reason: "requirements_too_large", limit: MAX_REQUIREMENTS_BYTES };
    }

    // Schema validation — graceful degrade if no schema for this capability type
    const schemaResult = await this.validateSchema(input.capabilityType, input.requirements);
    if (!schemaResult.ok) {
      return { ok: false, reason: "schema_validation_failed", error: schemaResult.error };
    }
    const requirementsValidated = schemaResult.validated;

    // Source-verify (e.g., upstream POS or order-management API)
    let verified = false;
    let lastVerifyAt: string | null = null;
    if (input.sourceVerifyUrl) {
      const v = await this.verify(input.sourceVerifyUrl);
      if (!v.ok) return v;
      verified = true;
      lastVerifyAt = this.nowIso();
    }

    // The schema check and source verification await, so another create may have taken the id
    // or key meanwhile: check again before writing.
    const lateReplay = checkReplay();
    if (lateReplay) return lateReplay;

    // Counted at the write, after every await, so concurrent creates can't pass the limit together.
    // A caller who proved nothing is refused by the routes (POSTER_IDENTITY_REQUIRED) and has no count here.
    if (caller && this.openOffersOf(identityDigest(caller.identity)) >= MAX_OPEN_OFFERS_PER_POSTER) {
      return { ok: false, reason: "open_offer_limit", limit: MAX_OPEN_OFFERS_PER_POSTER };
    }

    const postedAt = this.nowIso();
    const validUntilMs = computeValidUntilMs(input.requirements, postedAt, input.validUntilIso ?? null);
    const id = input.id ?? `offer-${Math.random().toString(36).slice(2, 14)}-${Date.now().toString(36)}`;

    const offer: JobOffer = {
      id,
      capabilityType: input.capabilityType,
      requirements: input.requirements,
      requirementsValidated,
      serviceAreaGeofence: input.serviceAreaGeofence ?? null,
      pricing: input.pricing,
      deadlineIso: input.deadline ?? null,
      assuranceTier: input.assuranceTier ?? null,
      evidenceRequirements: input.evidenceRequirements ?? null,
      sourceVerifyUrl: input.sourceVerifyUrl ?? null,
      requireHeartbeat: !!input.requireHeartbeat,
      posterDid: input.posterDid ?? null,
      posterKernelId: input.posterKernelId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      status: "open",
      postedAt,
      validUntil: new Date(validUntilMs).toISOString(),
      claimedByKernelId: null,
      claimedAt: null,
      claimSignature: null,
      driverEtaMin: null,
      driverContact: null,
      verified,
      lastVerifyAt,
      lastHeartbeatAt: input.requireHeartbeat ? postedAt : null,
      deliveredAt: null,
      cancelledAt: null,
      expiredAt: null,
    };

    this.offers.set(offer.id, offer);
    if (caller) this.posterDigests.set(offer.id, identityDigest(caller.identity));
    if (offer.idempotencyKey) {
      this.idempotencyIndex.set(JobOffersStore.indexKey(this.keyScopeOf(offer), offer.idempotencyKey), offer.id);
    }
    this.persistOffer(offer);
    this.appendEvent(offer.id, { at: postedAt, event: "posted", verified, capabilityType: offer.capabilityType });
    return { ok: true, offer, created: true };
  }

  /**
   * Filtered open-offers feed. capabilityType is REQUIRED at the route
   * layer so operators only see what they can actually fulfill (driver
   * agents poll for `courier.dispatch`, lab kernels poll for `lab.hplc`,
   * etc). The store accepts it as a filter; callers MUST pass it.
   */
  listOpen(filters: {
    capabilityType?: string;
    verified?: boolean;
    minAmount?: number | null;
    maxAmount?: number | null;
    currency?: string;
    tier?: 0 | 1 | 2 | 3 | null;
    within?: { lat: number; lng: number; miles: number } | null;
  } = {}): JobOffer[] {
    let open = Array.from(this.offers.values()).filter((o) => this.readStatus(o) === "open");
    if (filters.capabilityType) {
      open = open.filter((o) => o.capabilityType === filters.capabilityType);
    }
    if (filters.verified === true) open = open.filter((o) => o.verified === true);
    if (filters.currency) open = open.filter((o) => o.pricing.currency === filters.currency);
    if (filters.tier != null) open = open.filter((o) => o.assuranceTier === filters.tier);
    if (filters.minAmount != null && Number.isFinite(filters.minAmount)) {
      open = open.filter((o) => o.pricing.amount >= (filters.minAmount as number));
    }
    if (filters.maxAmount != null && Number.isFinite(filters.maxAmount)) {
      open = open.filter((o) => o.pricing.amount <= (filters.maxAmount as number));
    }
    if (filters.within) {
      const { lat, lng, miles } = filters.within;
      open = open.filter((o) => {
        const coords = extractRequirementsCoords(o.requirements);
        if (!coords) return false;
        return haversineMiles(lat, lng, coarseCoordinate(coords.lat), coarseCoordinate(coords.lng)) <= miles;
      });
    }
    open.sort((a, b) => (b.postedAt || "").localeCompare(a.postedAt || ""));
    return open;
  }

  /**
   * A start loads only offers that can still take a step, so the first time a machine is asked
   * for in this process its finished claimed offers are read from their rows: one query for all
   * machines new in this call. An offer already in memory is never replaced by its row. A failed
   * read throws and the machines are not remembered, so the next call reads again.
   */
  private readFinishedClaimedRows(kernelIds: ReadonlySet<string>): void {
    if (!this.sqlite) return;
    const fresh = [...kernelIds].filter((k) => !this.claimedRowsRead.has(k));
    if (fresh.length === 0) return;
    const held = [...HELD_STATUSES];
    const values = [...held, ...fresh];
    const rows = this.sqlite
      .prepare(
        `SELECT id, data FROM job_offers WHERE status NOT IN (${held.map(() => "?").join(", ")}) AND CASE WHEN json_valid(data) THEN json_extract(data, '$.claimedByKernelId') END IN (${fresh.map(() => "?").join(", ")})`,
      )
      .all(...values) as Array<{ id: string; data: string }>;
    for (const r of rows) if (!this.offers.has(r.id)) this.adoptRow(r.data);
    for (const k of fresh) this.claimedRowsRead.add(k);
  }

  /**
   * Offers claimed by any of the given kernels, in any status after the claim (read-only;
   * the operator work read model lists them). Newest claim first.
   */
  listClaimedBy(kernelIds: ReadonlySet<string>): JobOffer[] {
    this.readFinishedClaimedRows(kernelIds);
    const out = Array.from(this.offers.values()).filter(
      (o) => o.claimedByKernelId != null && kernelIds.has(o.claimedByKernelId),
    );
    out.sort((a, b) => (b.claimedAt || "").localeCompare(a.claimedAt || ""));
    return out;
  }

  /**
   * Race-safe claim. Uses a per-offer promise chain mutex so concurrent
   * claims on the same offer serialize. Returns the claimed offer or a
   * typed failure.
   *
   * `kernelProven` says the route proved the caller operates the kernel `claim.kernelId` names
   * (refuseKernelAction "operate", or the admin). An offer that names its machine
   * (requirements.matchedKernelId) is claimed only under that id and only with that proof. An
   * offer that names none may be claimed under a free name; such a claim lapses (claimLapsesAtMs) and the offer
   * opens again, and one claimer holds at most MAX_OPEN_FREE_CLAIMS_PER_CLAIMER of them that are not finished.
   */
  async claim(
    id: string,
    claim: ClaimInput,
    caller: OfferCaller | null,
    opts: { kernelProven?: boolean } = {},
  ): Promise<
    | { ok: true; offer: JobOffer }
    | { ok: false; reason: "missing_identity" }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "kernel_not_named" }
    | { ok: false; reason: "not_open"; currentStatus: JobOfferStatus; claimedBy: string | null }
    | { ok: false; reason: "open_claim_limit"; limit: number }
  > {
    if (caller === null) return { ok: false, reason: "missing_identity" };
    const prev = this.claimLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    this.claimLocks.set(id, prev.then(() => next));
    await prev;
    try {
      const o = this.find(id);
      if (!o) return { ok: false, reason: "not_found" };
      const bound = boundKernelOf(o);
      if (bound !== null && (claim.kernelId !== bound || opts.kernelProven !== true)) {
        return { ok: false, reason: "kernel_not_named" };
      }
      if (this.claimLapsed(o, this.nowMs())) this.reopenLapsedClaim(o);
      if (o.status !== "open") {
        return {
          ok: false,
          reason: "not_open",
          currentStatus: o.status,
          claimedBy: o.claimedByKernelId,
        };
      }
      const claimerDigest = identityDigest(caller.identity);
      if (opts.kernelProven !== true && this.openFreeClaimsOf(claimerDigest) >= MAX_OPEN_FREE_CLAIMS_PER_CLAIMER) {
        return { ok: false, reason: "open_claim_limit", limit: MAX_OPEN_FREE_CLAIMS_PER_CLAIMER };
      }
      o.status = "claimed";
      o.claimedByKernelId = claim.kernelId;
      o.claimedAt = this.nowIso();
      o.claimSignature = claim.claimSignature ?? null;
      o.driverEtaMin = claim.etaMin ?? null;
      o.driverContact = claim.contact ?? null;
      this.claimerDigests.set(o.id, claimerDigest);
      if (opts.kernelProven === true) this.freeClaims.delete(o.id);
      else this.freeClaims.add(o.id);
      this.persistOffer(o);
      this.appendEvent(o.id, {
        at: o.claimedAt,
        event: "claimed",
        kernelId: claim.kernelId,
      });
      return { ok: true, offer: o };
    } finally {
      release();
      if (this.claimLocks.get(id) === next) this.claimLocks.delete(id);
    }
  }

  /**
   * Record a category-agnostic progress event. Common event kinds:
   *   - acknowledged    (operator accepts after claim)
   *   - in_progress     (work has started)
   *   - progress_update (intermediate; carries payload)
   *   - delivered       (work complete; status → delivered)
   *   - error           (operator reports failure)
   *   - cancelled       (poster-side cancel; status → cancelled)
   *   - note            (free-form annotation, no status change)
   *
   * Courier-shim aliases pickup → in_progress and stays the convention
   * of v0.2 callers without leaking courier semantics into the generic
   * surface.
   */
  recordEvent(
    id: string,
    event: string,
    caller: OfferCaller | null,
    payload: unknown,
    note: string | null,
  ):
    | { ok: true; status: JobOfferStatus; event: JobOfferEvent }
    | { ok: false; reason: "reserved_event" | "missing_identity" | "not_found" }
    | { ok: false; reason: "not_participant"; need: "claimer" | "poster" | "poster_or_claimer" }
    | { ok: false; reason: "invalid_transition"; currentStatus: JobOfferStatus } {
    if (SERVER_EVENT_KINDS.has(event)) return { ok: false, reason: "reserved_event" };
    if (caller === null) return { ok: false, reason: "missing_identity" };
    const o = this.find(id);
    if (!o) return { ok: false, reason: "not_found" };
    if (this.claimLapsed(o, this.nowMs())) this.reopenLapsedClaim(o);
    const isClaimer = this.isClaimer(o, caller);
    const isPoster = this.isPoster(o, caller);
    const claimerKind = CLAIMER_EVENT_KINDS.has(event);
    const posterKind = POSTER_EVENT_KINDS.has(event);
    if (claimerKind && !isClaimer) return { ok: false, reason: "not_participant", need: "claimer" };
    if (posterKind && !isPoster) return { ok: false, reason: "not_participant", need: "poster" };
    if (!claimerKind && !posterKind && !isClaimer && !isPoster) {
      return { ok: false, reason: "not_participant", need: "poster_or_claimer" };
    }
    const transition = EVENT_TRANSITIONS.get(event);
    if (transition && !transition.from.has(o.status)) {
      return { ok: false, reason: "invalid_transition", currentStatus: o.status };
    }
    const evt: JobOfferEvent = {
      at: this.nowIso(),
      event,
      by: claimerKind ? "claimer" : posterKind ? "poster" : isClaimer ? "claimer" : "poster",
      payload: payload ?? null,
      note: note ?? null,
    };
    this.appendEvent(o.id, evt);
    if (transition) {
      o.status = transition.to;
      if (transition.to === "delivered") o.deliveredAt = evt.at;
      if (transition.to === "cancelled") o.cancelledAt = evt.at;
    }
    this.persistOffer(o);
    return { ok: true, status: o.status, event: evt };
  }

  patch(
    id: string,
    caller: OfferCaller | null,
    patch: Partial<Pick<JobOffer, "pricing" | "deadlineIso" | "validUntil"> & { requirements?: Record<string, unknown> }>,
  ):
    | { ok: true; offer: JobOffer }
    | { ok: false; reason: "missing_identity" }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "forbidden" }
    | { ok: false; reason: "requirements_too_large"; limit: number }
    | { ok: false; reason: "not_editable"; currentStatus: JobOfferStatus } {
    if (caller === null) return { ok: false, reason: "missing_identity" };
    const o = this.find(id);
    if (!o) return { ok: false, reason: "not_found" };
    if (!this.isPoster(o, caller)) return { ok: false, reason: "forbidden" };
    if (o.status !== "open") {
      return { ok: false, reason: "not_editable", currentStatus: o.status };
    }
    // Shallow merge — let posters tweak fields without resending the entire
    // requirements blob (e.g. courier: bump pickupReadyAt). The merged result has a size limit.
    const merged = patch.requirements !== undefined ? { ...o.requirements, ...patch.requirements } : undefined;
    if (merged !== undefined && jsonBytes(merged) > MAX_REQUIREMENTS_BYTES) {
      return { ok: false, reason: "requirements_too_large", limit: MAX_REQUIREMENTS_BYTES };
    }
    // The event records the change: each changed field's value before and after, and for
    // requirements only the keys the patch names.
    const before: Record<string, unknown> = {};
    const changed: Record<string, unknown> = {};
    if (patch.pricing !== undefined) { before.pricing = o.pricing; o.pricing = patch.pricing; changed.pricing = patch.pricing; }
    if (patch.deadlineIso !== undefined) { before.deadlineIso = o.deadlineIso; o.deadlineIso = patch.deadlineIso; changed.deadlineIso = patch.deadlineIso; }
    if (patch.validUntil !== undefined) { before.validUntil = o.validUntil; o.validUntil = patch.validUntil; changed.validUntil = patch.validUntil; }
    if (patch.requirements !== undefined && merged !== undefined) {
      const priorKeys: Record<string, unknown> = {};
      for (const k of Object.keys(patch.requirements)) priorKeys[k] = Object.hasOwn(o.requirements, k) ? o.requirements[k] : null;
      before.requirements = priorKeys;
      o.requirements = merged;
      changed.requirements = patch.requirements;
      // If pickupReadyAt changed and no explicit validUntil, recompute.
      if ((patch.requirements as Record<string, unknown>).pickupReadyAt !== undefined && patch.validUntil === undefined) {
        o.validUntil = new Date(computeValidUntilMs(o.requirements, o.postedAt)).toISOString();
      }
    }
    this.persistOffer(o);
    this.appendEvent(o.id, {
      at: this.nowIso(),
      event: "patched",
      by: "poster",
      before,
      after: changed,
    });
    return { ok: true, offer: o };
  }

  cancel(id: string, caller: OfferCaller | null):
    | { ok: true; status: JobOfferStatus }
    | { ok: false; reason: "missing_identity" }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "forbidden" } {
    if (caller === null) return { ok: false, reason: "missing_identity" };
    const o = this.find(id);
    if (!o) return { ok: false, reason: "not_found" };
    if (!this.isPoster(o, caller)) return { ok: false, reason: "forbidden" };
    o.status = "cancelled";
    o.cancelledAt = this.nowIso();
    this.persistOffer(o);
    this.appendEvent(o.id, {
      at: o.cancelledAt,
      event: "deleted_by_poster",
      by: "poster",
    });
    return { ok: true, status: o.status };
  }

  heartbeat(id: string, caller: OfferCaller | null):
    | { ok: true; lastHeartbeatAt: string }
    | { ok: false; reason: "missing_identity" }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "forbidden" } {
    if (caller === null) return { ok: false, reason: "missing_identity" };
    const o = this.find(id);
    if (!o) return { ok: false, reason: "not_found" };
    if (!this.isPoster(o, caller)) return { ok: false, reason: "forbidden" };
    o.lastHeartbeatAt = this.nowIso();
    this.persistOffer(o);
    this.appendEvent(o.id, {
      at: o.lastHeartbeatAt,
      event: "heartbeat",
      by: "poster",
    });
    return { ok: true, lastHeartbeatAt: o.lastHeartbeatAt };
  }

  /**
   * Run one sweep tick. Idempotent; safe to call from interval timers OR
   * directly in tests for deterministic state. Returns counts for observability.
   */
  sweep(): Promise<SweepCounts> {
    // One sweep at a time: a call while a sweep runs shares that sweep instead of starting another.
    if (this.sweepInFlight) return this.sweepInFlight;
    const run = this.sweepOnce().finally(() => { this.sweepInFlight = null; });
    this.sweepInFlight = run;
    return run;
  }

  private sweepInFlight: Promise<SweepCounts> | null = null;

  private async sweepOnce(): Promise<SweepCounts> {
    const now = this.nowMs();
    const REVERIFY_EARLY_INTERVAL_MS = 60 * 1000;
    const REVERIFY_LATE_INTERVAL_MS = 5 * 60 * 1000;
    const REVERIFY_EARLY_WINDOW_MS = 10 * 60 * 1000;

    let expired = 0, reverified = 0, autoCancelled = 0;

    for (const o of this.offers.values()) {
      if (this.claimLapsed(o, now)) this.reopenLapsedClaim(o);
      if (o.status !== "open") continue;

      const reason = this.lapseReason(o, now);
      if (reason !== null) {
        o.status = "expired";
        o.expiredAt = this.nowIso();
        this.persistOffer(o);
        this.appendEvent(o.id, {
          at: o.expiredAt,
          event: "expired",
          reason,
          ...(reason === "heartbeat_lost" ? { lastHeartbeatAt: o.lastHeartbeatAt } : {}),
        });
        expired++;
        continue;
      }

      // Periodic re-verify
      if (o.sourceVerifyUrl) {
        const postedMs = isoToMs(o.postedAt) ?? now;
        const lastVMs = isoToMs(o.lastVerifyAt) ?? postedMs;
        const inEarlyWindow = now - postedMs < REVERIFY_EARLY_WINDOW_MS;
        const interval = inEarlyWindow ? REVERIFY_EARLY_INTERVAL_MS : REVERIFY_LATE_INTERVAL_MS;
        if (now - lastVMs >= interval) {
          const v = await this.verify(o.sourceVerifyUrl);
          o.lastVerifyAt = this.nowIso();
          const rule = v.ok ? undefined : v.reason === "source_url_not_allowed" ? v.refusal ?? "invalid_url" : v.addressRule;
          if (!v.ok && rule !== undefined) {
            // The guard's address rule, not the source, stopped the request: the offer stays open,
            // marked unverified with the reason. The event is written once per reason.
            const changed = o.unverifiedReason?.reason !== v.reason || o.unverifiedReason?.rule !== rule;
            o.verified = false;
            if (changed) o.unverifiedReason = { reason: v.reason as UnverifiedReason["reason"], rule, since: o.lastVerifyAt };
            this.persistOffer(o);
            if (changed) {
              this.appendEvent(o.id, { at: o.lastVerifyAt, event: "source_unverified", verifyReason: v.reason, rule });
            }
          } else if (!v.ok) {
            o.status = "cancelled";
            o.cancelledAt = o.lastVerifyAt;
            o.verified = false;
            this.persistOffer(o);
            this.appendEvent(o.id, {
              at: o.cancelledAt,
              event: "cancelled",
              reason: "source_verify_failed_after_post",
              verifyReason: v.reason,
            });
            autoCancelled++;
          } else {
            o.verified = true;
            o.unverifiedReason = null;
            this.persistOffer(o);
            reverified++;
          }
        }
      }
    }

    return { expired, reverified, autoCancelled };
  }
}

// ── Singleton (boot via initJobOffersStore in server.ts) ───────────────────

let _store: JobOffersStore | undefined;

export function initJobOffersStore(opts: JobOffersStoreOptions = {}): JobOffersStore {
  _store = new JobOffersStore(opts);
  return _store;
}

export function getJobOffersStore(): JobOffersStore {
  if (!_store) throw new Error("[job-offers] store not initialised — call initJobOffersStore() first");
  return _store;
}

/** Test helper: reset the singleton so each test gets a clean store. */
export function _resetJobOffersStoreForTests(): void {
  _store = undefined;
}
