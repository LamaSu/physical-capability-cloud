/**
 * Buyer-request → capability-listing matcher.
 *
 * The P0 "payout wall": a buyer asks for a capability *type* — rideshare-driver,
 * wood-fired-pizza, anything an operator registered via POST /api/capabilities —
 * and we must route that request to the operator's actual listing (the
 * capability row on a kernel) so an escrow can be funded against it.
 *
 * Before this matcher, the only buyer-request entry point (POST /api/requests)
 * decomposed natural language through a handful of hardcoded composite templates
 * and never produced a node whose `capabilityType` matched an ad-hoc listing.
 * Ad-hoc operators were *discoverable* (they show up in /api/capabilities/by-type)
 * but *unreachable*: no request ever resolved to their listing, so no escrow was
 * funded and the operator was never paid.
 *
 * This matcher keys off the capability's OWN type string and pricing model — a
 * DB lookup by `type`, priced from the row's `pricing.baseCost` — NOT a fixed
 * allow-list of "known" capability types. Any registered capability type matches,
 * open-taxonomy by construction.
 */

import { createHash } from "node:crypto";
import { selectEligibleOffers } from "@pcc/spec/csd/offer-selection";
import { getRepos } from "../db.js";
import { filterListedCapabilities } from "../facades/capability.facade.js";

/** A capability listing a buyer request can be routed to (and funded against). */
export interface RoutedListing {
  /** The capability row id — the specific listing on a kernel. */
  capabilityId: string;
  /** The kernel (operator site) that offers this listing. */
  kernelId: string;
  /** The capability's own type string (the matching key). */
  capabilityType: string;
  /** Human-readable listing name. */
  name: string;
  /** Base price as a dollar-string, from the listing's pricing model. */
  basePrice: string;
  /** Pricing currency from the listing's pricing model (e.g. "USDC"). */
  currency: string;
  /** Jobs currently queued on this listing — used to prefer available operators. */
  queueDepth: number;
}

export interface MatchResult {
  /** Listings that can fulfil the request, best-first. Empty when nothing matched. */
  matches: RoutedListing[];
  /** Populated when `matches` is empty — why nothing matched (caller emits 4xx). */
  reason?: string;
}

export interface MatchOptions {
  /** Pin to one listing (the buyer already chose a specific operator/capability). */
  capabilityId?: string;
  /** Constrain matches to a single kernel. */
  kernelId?: string;
}

/** Minimal shape of a capability row this matcher reads. */
interface CapabilityRowLike {
  id: string;
  kernelId: string;
  type: string;
  name: string;
  pricing: { currency?: string; baseCost?: string | number } | null;
  queueDepth?: number;
  validUntil?: string | null;
  tenantId?: string | null;
  materials?: string[] | null;
  envelope?: { x: number; y: number; z: number; unit: string } | null;
}

/** Project a capability row onto a routed listing, pricing from its own model. */
function toRoutedListing(row: CapabilityRowLike): RoutedListing {
  const baseCostNum = Number(row.pricing?.baseCost);
  const basePrice = Number.isFinite(baseCostNum) ? baseCostNum.toFixed(2) : "0.00";
  return {
    capabilityId: row.id,
    kernelId: row.kernelId,
    capabilityType: row.type,
    name: row.name,
    basePrice,
    currency: row.pricing?.currency ?? "USDC",
    queueDepth: row.queueDepth ?? 0,
  };
}

/**
 * Whether the row carries a real quote: a finite numeric `baseCost`, or a
 * non-blank string that parses to one. Decided from the row, not from the
 * projected `basePrice`, because a missing quote projects to "0.00" too.
 */
function hasQuote(row: CapabilityRowLike): boolean {
  const baseCost: unknown = row.pricing?.baseCost;
  if (typeof baseCost === "number") return Number.isFinite(baseCost);
  if (typeof baseCost === "string") return baseCost.trim() !== "" && Number.isFinite(Number(baseCost));
  return false;
}

/** Shared public, live listing lookup; apply scope before either caller counts. */
function lookupListings(
  repos: ReturnType<typeof getRepos>,
  type: string,
  opts: MatchOptions,
): { rows: CapabilityRowLike[]; reason?: string } {
  let rows: CapabilityRowLike[];
  if (opts.capabilityId) {
    const row = repos.capabilities.findById(opts.capabilityId) as CapabilityRowLike | undefined;
    if (!row || row.tenantId != null) {
      return { rows: [], reason: `No capability ${opts.capabilityId} found` };
    }
    // A pinned listing must have the requested type before checking its expiry.
    if (row.type !== type) {
      return {
        rows: [],
        reason: `Capability ${opts.capabilityId} is type "${row.type}", not "${type}"`,
      };
    }
    rows = filterListedCapabilities([row]);
    if (rows.length === 0) {
      return { rows: [], reason: `Capability ${opts.capabilityId} listing has expired` };
    }
  } else {
    rows = filterListedCapabilities(repos.capabilities.findByType(type) as CapabilityRowLike[]);
  }

  if (opts.kernelId) {
    rows = rows.filter((row) => row.kernelId === opts.kernelId);
  }
  return rows.length === 0
    ? { rows, reason: `No registered listing offers capability type "${type}"` }
    : { rows };
}

/** Project only typed listing fields. Listing text and commercial terms are not facts. */
function listingFacts(row: CapabilityRowLike): Record<string, unknown> {
  const facts: Record<string, unknown> = {};
  if (typeof row.type === "string") facts["fact:capability-type"] = { value: row.type };
  if (Array.isArray(row.materials)) {
    for (const material of row.materials) {
      if (typeof material === "string") facts[`fact:material:${material}`] = { value: true };
    }
  }
  const envelope = row.envelope;
  if (envelope?.unit === "mm"
    && Number.isFinite(envelope.x) && Number.isFinite(envelope.y) && Number.isFinite(envelope.z)) {
    for (const axis of ["x", "y", "z"] as const) {
      facts[`fact:envelope-${axis}`] = { quantity: { value: envelope[axis], unit: "mm" } };
    }
  }
  return facts;
}

/** Select against the exact buyer request without claiming listing evidence. */
export function selectListingsForExactRequest(
  capabilityType: string,
  request: unknown,
  opts: MatchOptions = {},
): (Omit<Extract<ReturnType<typeof selectEligibleOffers>, { ok: true }>, "ok"> & {
  scope: MatchOptions & { capabilityType: string; consideredCount: number };
}) | { error: "listing_store_unavailable" | "invalid_request" }
  | { error: "no_matching_listing"; message?: string; matches: []; count: 0 } {
  const type = capabilityType.trim();
  // Validate before lookup so invalid requests cannot become listing/store errors.
  const validated = selectEligibleOffers({ request, asOf: new Date().toISOString(), offers: [] });
  if (!validated.ok) return { error: "invalid_request" as const };

  let repos: ReturnType<typeof getRepos>;
  try {
    repos = getRepos();
  } catch {
    return { error: "listing_store_unavailable" as const };
  }

  const { rows, reason } = lookupListings(repos, type, opts);
  if (opts.capabilityId && rows.length === 0) {
    return { error: "no_matching_listing" as const, message: reason, matches: [], count: 0 };
  }
  const selection = selectEligibleOffers({
    request: validated.request,
    asOf: validated.asOf,
    offers: rows.map((row) => ({ offerId: row.id, facts: listingFacts(row) })),
  });
  if (!selection.ok) return { error: "invalid_request" as const };

  const prefix = `${selection.asOf}\n${JSON.stringify(selection.request)}\n`;
  const keys = new Map<string, string>();
  for (const offer of [...selection.eligible, ...selection.unresolved]) {
    keys.set(offer.offerId, createHash("sha256").update(prefix + offer.offerId).digest("hex"));
  }
  const byHash = (a: { offerId: string }, b: { offerId: string }): number => {
    const ka = keys.get(a.offerId)!;
    const kb = keys.get(b.offerId)!;
    return ka < kb ? -1 : ka > kb ? 1 : a.offerId < b.offerId ? -1 : a.offerId > b.offerId ? 1 : 0;
  };
  // This order carries no preference for any seller or commercial terms.
  selection.eligible.sort(byHash);
  selection.unresolved.sort(byHash);
  return {
    request: selection.request,
    asOf: selection.asOf,
    scope: {
      capabilityType: type,
      ...(opts.capabilityId === undefined ? {} : { capabilityId: opts.capabilityId }),
      ...(opts.kernelId === undefined ? {} : { kernelId: opts.kernelId }),
      consideredCount: rows.length,
    },
    eligible: selection.eligible,
    unresolved: selection.unresolved,
    excludedCount: selection.excludedCount,
  };
}

/**
 * Resolve the registered capability listings that can fulfil a request for
 * `capabilityType`. Returns best-first matches (most-available, then cheapest,
 * then stable by id), or an empty list with a reason when nothing is registered.
 *
 * Matching is purely data-driven: it looks up rows whose `type` equals the
 * requested type and prices them from each row's pricing model. There is no
 * allow-list, so ad-hoc types match exactly the same way built-in ones do.
 */
export function matchListings(capabilityType: string, opts: MatchOptions = {}): MatchResult {
  const type = (capabilityType ?? "").trim();
  if (!type) return { matches: [], reason: "capabilityType is required" };

  let lookup: ReturnType<typeof lookupListings>;
  try {
    lookup = lookupListings(getRepos(), type, opts);
  } catch {
    // Preserve the legacy unavailable-store reason for all lookup failures.
    return { matches: [], reason: "capability store unavailable" };
  }
  const { rows, reason } = lookup;
  if (rows.length === 0) return { matches: [], reason };

  const ranked = rows.map((row) => ({ listing: toRoutedListing(row), quoted: hasQuote(row) }));
  ranked.sort(({ listing: a, quoted: qa }, { listing: b, quoted: qb }) => {
    // Prefer the most-available operator, then a quoted listing over one without
    // a quote (whose "0.00" is not a price), then the cheapest, then a stable id
    // tie-break so routing is deterministic across runs.
    if (a.queueDepth !== b.queueDepth) return a.queueDepth - b.queueDepth;
    if (qa !== qb) return qa ? -1 : 1;
    if (qa) {
      const pa = parseFloat(a.basePrice);
      const pb = parseFloat(b.basePrice);
      if (pa !== pb) return pa - pb;
    }
    return a.capabilityId < b.capabilityId ? -1 : a.capabilityId > b.capabilityId ? 1 : 0;
  });

  return { matches: ranked.map(({ listing }) => listing) };
}
