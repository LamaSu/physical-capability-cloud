/**
 * Live provider re-read for an externally authored plan (reconciliation row R10; MUST-CLOSE 3 and 4).
 *
 * An external agent's plan names, for each node, the capability it wants and the deal it believes
 * it is getting: a price, a currency, a tier, the kernel that performs it and the operator it pays,
 * and optionally the deal-snapshot digest it was quoted against. NONE of that is authoritative — a
 * snapshot the caller signed is still the caller's claim. This service re-reads every capability and
 * its kernel LIVE, recomputes the deal-snapshot digest from the live row with the decomposer's own
 * function, and returns one typed verdict per node. The kernel and operator are REQUIRED in the
 * claim: the digest does not cover the operator, so an operator rotation since the quote is only
 * detectable if the caller states whom it expects to pay (cross-family review, #355).
 *
 *  - current       the claim matches the live row; `resolved` carries the SERVER's terms (operator,
 *                  gross in base units, digest, CSD). These are the only values the accepted-plan
 *                  compiler may be fed.
 *  - stale         the live row differs from the claim — a forged cheaper price, a price or tier
 *                  change since the quote, a different kernel. `diffs` names each field and `live`
 *                  is the re-quote. Never silently accepted: the caller re-submits against `live`.
 *  - missing       no such capability (or not visible to this tenant), or its kernel is gone.
 *  - unavailable   the kernel is not "online" (suspended, offline, in maintenance or expired), the
 *                  operator has no valid settlement address, or the live row is malformed — including
 *                  an unknown kernel status, a requested id that a loader answers twice, and missing,
 *                  empty or out-of-range tiers, which are NEVER defaulted (a default would sell a tier
 *                  the row does not offer).
 *  - unpriceable   the live row has no exact flat price in a settleable currency.
 *  - incompatible  the capability's type maps to no CSD, so there is no evidence contract to settle
 *                  against.
 *  - invalid-claim the claim itself is malformed.
 *
 * Kernel eligibility is an ALLOWLIST: only "online" (the kernels table's status model is online,
 * offline, maintenance and suspended, and the sweeper can set expired). Any other string is a
 * malformed live row, never "available" (ChatGPT review of c48af89c).
 *
 * Tenants: the option must be a well-formed id, or the caller sees public rows only; a row's tenant
 * must be a well-formed id, or the row is visible to nobody. An empty string is never a tenant.
 *
 * One call, one mapping: `csdForType` is called at most once per capability type, so two nodes of
 * one type cannot resolve against two different CSDs.
 *
 * Price is compared EXACTLY, as canonical decimal strings, and the gross comes from the live decimal
 * STRING in base units. It never goes through the digest's `toFixed(2)` (blind to 6.504 vs 6.50)
 * and never through `capPrice`'s fallback to 0 for an unpriced row.
 *
 * Deliberately NOT done here: the HTTP route (R9), program resolution (R11, evidence's #349 gate),
 * or evidence requirements (read from the resolved CSD tier by the caller). A payout wallet distinct
 * from the operator address (#1690) has no server-side store today, so `payoutAddress` is the
 * kernel's `operatorAddress`; a caller-supplied payout address is never used.
 */

import {
  ADDRESS_PATTERN,
  CURRENCY_PATTERN,
  DIGEST_PATTERN,
  ID_PATTERN,
  MAX_GROSS_BASE_UNITS,
  SETTLEMENT_TOKEN_DECIMALS,
  TAGGED_DIGEST_PATTERN,
  tierFromKey,
} from "@pcc/spec";
import { ownerOf } from "../auth/kernel-authority.js";
import { principalHash } from "./kit-bindings.js";
import { capPrice } from "./agentic-decomposer.js";
import { matchedCapabilityDigest } from "./matched-capability-digest.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** What an external plan claims about one node. Every field is checked against the live row. */
export interface SnapshotClaim {
  nodeId: string;
  capabilityId: string;
  /** The quoted price as an exact decimal string, e.g. "6.50". */
  price: string;
  currency: string;
  /** The tier the node is bought at, e.g. "tier2". */
  tierKey: string;
  /** The kernel the caller was quoted — who performs the work. Must equal the live row's. */
  kernelId: string;
  /** The operator address the caller expects to pay. Must equal the live kernel's. */
  operator: string;
  /** Optional cross-checks: each one, if present, must equal the live value. */
  capabilityType?: string;
  csd?: string;
  matchedCapabilityDigest?: string;
  kitDigest?: string | null;
}

/** The live capability fields this service reads (structurally a subset of the db `CapabilityRow`). */
export interface LiveCapability {
  id: string;
  type: string;
  kernelId: string;
  pricing?: {
    currency?: string;
    baseCost?: string;
    minimum?: string;
    perMinute?: string;
    perGram?: string;
    perCm3?: string;
  } | null;
  assuranceTiers?: number[] | null;
  tenantId?: string | null;
  validUntil?: string | null;
}

/** The live kernel fields this service reads (structurally a subset of the db `KernelRow`). */
export interface LiveKernel {
  id: string;
  operatorAddress: string;
  status: string;
}

/** A kit binding, including its withdrawal state, re-read at validation time. */
export interface LiveKitBinding {
  capabilityId: string;
  kernelId: string;
  csdUrl: string;
  kitDigest: string;
  /** Checked against the owner of the same pinned kernel row used for the quote. */
  boundBy: string;
  withdrawn?: boolean;
}

/** The publication and license verdict for one named digest. */
export interface LiveKit {
  kitDigest: string;
  status: "published" | "not-published" | "unreadable";
  licensed?: boolean;
  /** Retired by its publisher: the license is withdrawn, whatever the manifest says. */
  retired?: boolean;
  /**
   * The capability definitions the published manifest pins by content: each definition URL with the
   * digest of the definition's content when the kit was published. Absent when the reader gives none.
   */
  definitions?: KitDefinitionPin[];
}

/** One capability definition a published kit pins: its URL and the digest of its content. */
export interface KitDefinitionPin {
  csdUrl: string;
  capabilityContractDigest: string;
}

/** At most this many pinned definitions per kit (the manifest schema allows 20). */
const MAX_KIT_DEFINITION_PINS = 64;

/**
 * The marker for bindings that were deliberately not read (validate's read). Every step that would
 * depend on a binding is then not current.
 */
export type KitBindingsNotRead = "not-read";

export interface PlanKitBindings {
  kits: LiveKit[];
  /** Null when the binding read failed or was over the row cap; "not-read" when the read skipped them. */
  bindings: LiveKitBinding[] | null | KitBindingsNotRead;
}

/** At most this many distinct kit digests per plan; above it every kit step is refused before any registry read. */
export const MAX_PLAN_KIT_DIGESTS = 32;
/** At most this many binding rows per answer. */
export const MAX_KIT_BINDING_ROWS = 4096;

export interface RevalidationDeps {
  /** Live capability rows by id (e.g. `repos.capabilities.findByIds`). Unknown ids are absent. */
  loadCapabilities(ids: string[]): LiveCapability[];
  /** Live kernel rows by id (e.g. `repos.kernels.findByIds`). Unknown ids are absent. */
  loadKernels(ids: string[]): LiveKernel[];
  /** The CSD slug for a capability type (see `csdSlugFromUrl`), or null when there is none. */
  csdForType(type: string): string | null;
  /** Publication and license verdicts for named digests. */
  loadKits?(kitDigests: string[]): LiveKit[];
  /** Kit bindings for the visible capabilities that claim a kit, including withdrawals; "not-read" when they were not read. */
  loadKitBindings?(capabilityIds: string[]): LiveKitBinding[] | KitBindingsNotRead;
  /** The exact, versioned CSD URL a kit binding must name for a capability type; null when it cannot be resolved. */
  csdUrlForType?(type: string): string | null;
  /**
   * The digest of the content of the definition the server resolves now for a definition URL
   * (`sha256:` and 64 hex digits, as a kit manifest pins it); null when it cannot be read.
   */
  csdDigestForUrl?(csdUrl: string): string | null;
}

export interface RevalidationOpts {
  /** Milliseconds since the Unix epoch; required when a capability has an expiry. */
  now?: number;
  /** The claimant's tenant. A tenant-scoped capability is visible only to its own tenant. */
  tenantId?: string | null;
}

/** The server's view of one capability, re-read live. */
export interface LiveTerms {
  capabilityId: string;
  capabilityType: string;
  kernelId: string;
  kernelStatus: string;
  csd: string;
  operator: `0x${string}`;
  /** The operator address until a payout-wallet store exists (#1690). Never the caller's. */
  payoutAddress: `0x${string}`;
  /** The live flat price as a canonical decimal ("6.5", never "6.50"). */
  priceDecimal: string;
  grossBaseUnits: bigint;
  currency: string;
  currencyDecimals: number;
  /** The tiers the capability offers, ascending. */
  assuranceTiers: number[];
  /** Recomputed from the live row with the decomposer's own inputs. */
  matchedCapabilityDigest: `0x${string}`;
}

export interface ResolvedNodeTerms extends LiveTerms {
  nodeId: string;
  tierKey: string;
  tier: number;
}

export type SnapshotField =
  | "capabilityType"
  | "csd"
  | "currency"
  | "kernelId"
  | "matchedCapabilityDigest"
  | "operator"
  | "price"
  | "tier";

export interface FieldDiff {
  field: SnapshotField;
  claimed: string;
  live: string;
}

export type NodeVerdict =
  | { nodeId: string; status: "current"; resolved: ResolvedNodeTerms }
  | { nodeId: string; status: "stale"; diffs: FieldDiff[]; live: LiveTerms }
  | { nodeId: string; status: "missing"; reason: "capability-not-found" | "kernel-not-found" }
  | {
      nodeId: string;
      status: "unavailable";
      reason:
        | "operator-suspended"
        | "kernel-not-online"
        | "operator-address-invalid"
        | "malformed-tiers"
        | "malformed-live-row"
        | "kit-limit-exceeded"
        | "kit-unreadable"
        | "kit-not-published"
        | "kit-license-missing"
        | "kit-license-withdrawn"
        | "kit-definition-changed"
        | "kit-owner-unknown"
        | "kit-bindings-unreadable"
        | "kit-binding-not-current"
        | "kit-seal-unavailable"
        | "capability-expired"
        | "capability-expiry-unreadable";
    }
  | {
      nodeId: string;
      status: "unpriceable";
      reason:
        | "no-pricing"
        | "currency-not-settleable"
        | "variable-pricing"
        | "malformed-price"
        | "sub-base-unit-price"
        | "non-positive-price"
        | "price-out-of-range"
        | "below-minimum-charge";
    }
  | { nodeId: string; status: "incompatible"; reason: "no-csd-for-type" }
  | {
      nodeId: string;
      status: "invalid-claim";
      reason:
        | "malformed-node-id"
        | "duplicate-node-id"
        | "malformed-capability-id"
        | "malformed-price"
        | "malformed-currency"
        | "malformed-tier"
        | "malformed-kernel-id"
        | "malformed-operator"
        | "malformed-cross-check"
        | "kit-digest-malformed"
        | "unreadable-claim"
        | "too-many-claims";
    };

export interface RevalidationResult {
  /** True only when there is at least one node and EVERY node is `current`. */
  ok: boolean;
  /** One verdict per node id, sorted by node id. */
  verdicts: NodeVerdict[];
}

// ── Exact decimals ───────────────────────────────────────────────────────────────────────────────

const DECIMAL = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
/** A price longer than this is malformed: it bounds the BigInt work, and no settleable price comes close. */
export const MAX_DECIMAL_LENGTH = 100;

/**
 * The canonical form of an exact non-negative decimal string, or null. "6.50" -> "6.5", "7.0" -> "7".
 * No sign, exponent, whitespace or leading zeros are accepted, so equal strings mean equal amounts.
 */
export function canonicalDecimal(s: unknown): string | null {
  if (typeof s !== "string" || s.length > MAX_DECIMAL_LENGTH) return null;
  const m = DECIMAL.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? "").replace(/0+$/, "");
  return frac.length > 0 ? `${m[1]}.${frac}` : m[1]!;
}

/** Exact base units of a canonical decimal at `decimals`; null when it is finer than one base unit. */
export function decimalToBaseUnits(canonical: string, decimals: number): bigint | null {
  if (canonical.length > MAX_DECIMAL_LENGTH) return null;
  const [whole, frac = ""] = canonical.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** The CSD slug in a registry URL: "pcc://capabilities/document-print-and-mail/v1" -> "document-print-and-mail". */
export function csdSlugFromUrl(url: string | undefined | null): string | null {
  const m = /^pcc:\/\/capabilities\/([^/]+)\//i.exec(url ?? "");
  return m ? m[1]! : null;
}

// ── The re-read ──────────────────────────────────────────────────────────────────────────────────

function isId(x: unknown): x is string {
  return typeof x === "string" && ID_PATTERN.test(x);
}

// ── Read-once snapshots (cross-family review of 27a23c6e) ────────────────────────────────────────
// Claims are caller data and live rows arrive as JS objects: either can carry getters, proxies or
// be mutated by a callback between two reads. Every claim, row, nested pricing object and tier list
// is therefore read EXACTLY ONCE into owned plain data, and validation, comparison, the digest and
// the output use only that copy. A failure while READING data is a typed verdict; a loader or
// csdForType call that THROWS is a server fault and propagates.

/** An owned stand-in for a non-primitive where a primitive belongs: fails every check, holds no caller reference. */
const NOT_DATA: object = Object.freeze(Object.create(null));

/** Primitives are kept; objects and functions become NOT_DATA. */
function leaf(v: unknown): unknown {
  return (typeof v === "object" && v !== null) || typeof v === "function" ? NOT_DATA : v;
}

/** A list's elements, its length read once and capped; null for a non-array or a lying or over-cap length. */
function listOnce(x: unknown, max: number): unknown[] | null {
  if (!Array.isArray(x)) return null;
  const n: unknown = x.length;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > max) return null;
  const out: unknown[] = [];
  for (let i = 0; i < n; i++) out.push(x[i]);
  return out;
}

/** Product limits (not ABI): at most 1024 claims per plan (the compiler's node cap) and 4096 rows per loader answer. */
const MAX_CLAIMS = 1024;
const MAX_ROWS = 4096;

type InvalidClaimReason = Extract<NodeVerdict, { status: "invalid-claim" }>["reason"];

/** A claim as owned, validated plain data. */
interface Claim {
  nodeId: string;
  capabilityId: string;
  /** Canonical decimal. */
  price: string;
  currency: string;
  tierKey: string;
  tier: number;
  kernelId: string;
  operator: string;
  capabilityType?: string;
  csd?: string;
  matchedCapabilityDigest?: string;
  kitDigest?: string;
}

/**
 * A kit claim is a non-empty string. Only an absent value, null and "" name no kit; any other value
 * that is not a kit digest is refused by `claimError` before this is asked.
 */
function namesKit(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/** Absent, null and "" mean the step names no kit. */
function namesNoKit(v: unknown): boolean {
  return v === undefined || v === null || v === "";
}

/**
 * The distinct kit digests a plan names, counted over every readable claim (a duplicated node id
 * included). Preload and revalidation both count with this, so they agree on the plan's kit limit.
 */
function namedKitDigests(parsed: readonly ReturnType<typeof readClaim>[]): Set<string> {
  const digests = new Set<string>();
  for (const r of parsed) if (r.ok && r.claim.kitDigest !== undefined) digests.add(r.claim.kitDigest);
  return digests;
}

function claimError(f: Record<string, unknown>): InvalidClaimReason | null {
  if (!isId(f.capabilityId)) return "malformed-capability-id";
  if (canonicalDecimal(f.price) === null) return "malformed-price";
  if (typeof f.currency !== "string" || !CURRENCY_PATTERN.test(f.currency)) return "malformed-currency";
  if (tierFromKey(f.tierKey) === null) return "malformed-tier";
  if (!isId(f.kernelId)) return "malformed-kernel-id";
  if (!(typeof f.operator === "string" && ADDRESS_PATTERN.test(f.operator))) return "malformed-operator";
  for (const x of [f.capabilityType, f.csd]) if (x !== undefined && !isId(x)) return "malformed-cross-check";
  if (f.matchedCapabilityDigest !== undefined && !(typeof f.matchedCapabilityDigest === "string" && DIGEST_PATTERN.test(f.matchedCapabilityDigest))) {
    return "malformed-cross-check";
  }
  // Absent, null and "" name no kit, exactly as before kit claims existed. Every other value must be
  // `sha256:` and 64 lower-case hex digits; anything else (false, 0, an object, an array, another
  // prefix) is refused on this step and never makes it kit-free.
  if (!namesNoKit(f.kitDigest) && !(typeof f.kitDigest === "string" && TAGGED_DIGEST_PATTERN.test(f.kitDigest))) {
    return "kit-digest-malformed";
  }
  return null;
}

/** Read one claim once. Never throws: a getter that throws makes the claim unreadable. */
function readClaim(raw: unknown): { ok: true; claim: Claim } | { ok: false; nodeId: string; idKnown: boolean; reason: InvalidClaimReason } {
  let nodeId: unknown;
  try {
    if (typeof raw !== "object" || raw === null) return { ok: false, nodeId: "<undefined>", idKnown: false, reason: "malformed-node-id" };
    const c = raw as Record<string, unknown>;
    nodeId = leaf(c.nodeId);
    if (!isId(nodeId)) return { ok: false, nodeId: typeof nodeId === "string" ? nodeId : `<${typeof nodeId}>`, idKnown: false, reason: "malformed-node-id" };
    const f: Record<string, unknown> = {
      capabilityId: leaf(c.capabilityId),
      price: leaf(c.price),
      currency: leaf(c.currency),
      tierKey: leaf(c.tierKey),
      kernelId: leaf(c.kernelId),
      operator: leaf(c.operator),
      capabilityType: leaf(c.capabilityType),
      csd: leaf(c.csd),
      matchedCapabilityDigest: leaf(c.matchedCapabilityDigest),
      kitDigest: leaf(c.kitDigest),
    };
    const bad = claimError(f);
    if (bad) return { ok: false, nodeId, idKnown: true, reason: bad };
    const claim: Claim = {
      nodeId,
      capabilityId: f.capabilityId as string,
      price: canonicalDecimal(f.price)!,
      currency: f.currency as string,
      tierKey: f.tierKey as string,
      tier: tierFromKey(f.tierKey)!,
      kernelId: f.kernelId as string,
      operator: f.operator as string,
    };
    if (f.capabilityType !== undefined) claim.capabilityType = f.capabilityType as string;
    if (f.csd !== undefined) claim.csd = f.csd as string;
    if (f.matchedCapabilityDigest !== undefined) claim.matchedCapabilityDigest = f.matchedCapabilityDigest as string;
    if (namesKit(f.kitDigest)) claim.kitDigest = f.kitDigest;
    return { ok: true, claim };
  } catch {
    return { ok: false, nodeId: isId(nodeId) ? nodeId : "<unreadable>", idKnown: isId(nodeId), reason: "unreadable-claim" };
  }
}

/** A live capability row as owned plain data. Pricing and tiers are copied, never re-read. */
interface CapRow {
  id: string;
  type: unknown;
  kernelId: unknown;
  tenantId: unknown;
  validUntil: unknown;
  /** The validated tier list, or null when malformed. Never defaulted. */
  tiers: number[] | null;
  pricing: Readonly<Record<"currency" | "baseCost" | "minimum" | "perMinute" | "perGram" | "perCm3", unknown>> | null;
}

interface KernelRow {
  id: string;
  operatorAddress: unknown;
  status: unknown;
}

/**
 * A tier list copied once, or null when it is malformed: not an array, empty, over 16 long, holed
 * (a hole reads as undefined), or holding anything but integers 0..3. Read by index, never through
 * the row's own methods, length read once.
 */
function readTiers(x: unknown): number[] | null {
  const items = listOnce(x, 16);
  if (!items || items.length === 0) return null;
  const out: number[] = [];
  for (const t of items) {
    if (typeof t !== "number" || !Number.isInteger(t) || t < 0 || t > 3) return null;
    out.push(t);
  }
  return out;
}

/** What one row read yields: its id if that could be read (for the duplicate check), and the row if all of it could. */
interface RowRead<T> {
  id: string | null;
  row: T | null;
}

/**
 * Read one capability row once. An unattributable or unreadable row has no `row`: it cannot be matched
 * to a claim. Its id is still reported when it could be read, so a broken second copy of a requested
 * id makes the answer malformed instead of silently leaving the first copy in charge.
 */
function readCapRow(raw: unknown, kitCapabilityIds: ReadonlySet<string>): RowRead<CapRow> {
  let id: unknown = null;
  try {
    if (typeof raw !== "object" || raw === null) return { id: null, row: null };
    const r = raw as Record<string, unknown>;
    id = leaf(r.id);
    if (!isId(id)) return { id: null, row: null };
    let validUntil: unknown;
    if (kitCapabilityIds.has(id)) {
      try { validUntil = leaf(r.validUntil); } catch { validUntil = NOT_DATA; }
    }
    const row: CapRow = { id, type: leaf(r.type), kernelId: leaf(r.kernelId), tenantId: leaf(r.tenantId), validUntil, tiers: readTiers(r.assuranceTiers), pricing: null };
    const p = r.pricing;
    if (typeof p === "object" && p !== null) {
      const q = p as Record<string, unknown>;
      row.pricing = Object.freeze({
        currency: leaf(q.currency),
        baseCost: leaf(q.baseCost),
        minimum: leaf(q.minimum),
        perMinute: leaf(q.perMinute),
        perGram: leaf(q.perGram),
        perCm3: leaf(q.perCm3),
      });
    }
    return { id, row };
  } catch {
    return { id: isId(id) ? id : null, row: null }; // tenant visibility is unknown, so it is reported exactly like a missing row
  }
}

/** Read one kernel row once. */
function readKernelRow(raw: unknown): RowRead<KernelRow> {
  let id: unknown = null;
  try {
    if (typeof raw !== "object" || raw === null) return { id: null, row: null };
    const r = raw as Record<string, unknown>;
    id = leaf(r.id);
    if (!isId(id)) return { id: null, row: null };
    return { id, row: { id, operatorAddress: leaf(r.operatorAddress), status: leaf(r.status) } };
  } catch {
    return { id: isId(id) ? id : null, row: null };
  }
}

/** Snapshot only claimed, visible bindings before applying strict field checks and the row cap. */
export function readKitBindings(answer: unknown, capabilityIds?: ReadonlySet<string>): LiveKitBinding[] | null {
  try {
    if (!Array.isArray(answer)) return null;
    const n: unknown = answer.length;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
    const rows: LiveKitBinding[] = [];
    for (let i = 0; i < n; i++) {
      const raw: unknown = answer[i];
      if (typeof raw !== "object" || raw === null) return null;
      const r = raw as Record<string, unknown>;
      const capabilityId = leaf(r.capabilityId);
      if (capabilityIds !== undefined && typeof capabilityId === "string" && !capabilityIds.has(capabilityId)) continue;
      if (rows.length >= MAX_KIT_BINDING_ROWS) return null;
      const kernelId = leaf(r.kernelId);
      const csdUrl = leaf(r.csdUrl);
      const kitDigest = leaf(r.kitDigest);
      const boundBy = leaf(r.boundBy);
      const withdrawn = leaf(r.withdrawn);
      if (!isId(capabilityId) || !isId(kernelId) ||
          typeof csdUrl !== "string" || csdUrl.length === 0 ||
          typeof kitDigest !== "string" || !TAGGED_DIGEST_PATTERN.test(kitDigest) ||
          typeof boundBy !== "string" || !/^[a-f0-9]{64}$/.test(boundBy) ||
          (withdrawn !== undefined && typeof withdrawn !== "boolean")) return null;
      rows.push({ capabilityId, kernelId, csdUrl, kitDigest, boundBy, withdrawn: withdrawn === true });
    }
    return rows;
  } catch {
    return null;
  }
}

/** A binding answer: the "not-read" marker is kept as is; anything else is read as binding rows. */
function readKitBindingsAnswer(answer: unknown, capabilityIds: ReadonlySet<string>): LiveKitBinding[] | null | KitBindingsNotRead {
  return answer === "not-read" ? "not-read" : readKitBindings(answer, capabilityIds);
}

/**
 * The registry read for a plan's named kits: the distinct digests and the capability ids of the steps
 * that name a kit, each sorted and deduplicated. The loader keeps only bindings for those digests and
 * capabilities that are not withdrawn, and applies its row cap after that filter.
 */
export type PlanKitBindingsLoader = (kitDigests: string[], capabilityIds: string[], options?: PlanKitReadOptions) => Promise<PlanKitBindings>;

/** Where a kit read reports a registry fault: the digest and the error's name only. */
export interface KitReadLog {
  error(fields: { kitDigest: string; errorName: string }, message: string): void;
}

/**
 * How a kit read runs. `bindings: "skip"` reads publication, license and retirement only, never a
 * binding or withdrawal, and answers `bindings: "not-read"` (validate's read). `"read"` also reads the
 * bindings, at most once (accept's read).
 */
export interface PlanKitReadOptions {
  bindings: "read" | "skip";
  log?: KitReadLog;
}

/** Read only the named kit digests asynchronously; live rows stay unread until revalidation. */
export async function preloadPlanKitBindings(
  nodes: readonly SnapshotClaim[],
  deps: RevalidationDeps,
  loader?: PlanKitBindingsLoader,
  options?: PlanKitReadOptions,
): Promise<RevalidationDeps> {
  if (loader === undefined) return deps;
  let parsed: ReturnType<typeof readClaim>[];
  try {
    const items = listOnce(nodes, MAX_CLAIMS);
    if (items === null) return deps;
    parsed = items.map(readClaim);
  } catch {
    return deps;
  }
  const named = parsed.flatMap((r) => r.ok && r.claim.kitDigest !== undefined ? [r.claim] : []);
  if (named.length === 0) return deps;
  // Counted exactly as revalidation counts them, so both agree on the limit.
  const digests = [...namedKitDigests(parsed)].sort();
  const capabilityIds = [...new Set(named.map((claim) => claim.capabilityId))].sort();
  // The bound comes from the claims alone, before any registry or capability read.
  const loaded = digests.length > MAX_PLAN_KIT_DIGESTS ? null
    : await (options === undefined ? loader(digests, capabilityIds) : loader(digests, capabilityIds, options));
  const { loadKits, loadKitBindings } = kitSourceFrom(loaded, digests, capabilityIds, options);
  const loadCapabilities = deps.loadCapabilities;
  const loadKernels = deps.loadKernels;
  const csdForType = deps.csdForType;
  const csdUrlForType = deps.csdUrlForType;
  const csdDigestForUrl = deps.csdDigestForUrl;
  return {
    loadCapabilities: (ids) => Reflect.apply(loadCapabilities, deps, [ids]),
    loadKernels: (ids) => Reflect.apply(loadKernels, deps, [ids]),
    csdForType: (type) => Reflect.apply(csdForType, deps, [type]),
    ...(csdUrlForType !== undefined ? { csdUrlForType: (type: string) => Reflect.apply(csdUrlForType, deps, [type]) } : {}),
    ...(csdDigestForUrl !== undefined ? { csdDigestForUrl: (csdUrl: string) => Reflect.apply(csdDigestForUrl, deps, [csdUrl]) } : {}),
    loadKitBindings,
    loadKits,
  };
}

/** A loader's answer (null when the plan was over the kit limit) as the kit readers revalidation calls. */
function kitSourceFrom(
  loaded: PlanKitBindings | null,
  digests: string[],
  capabilityIds: string[],
  options?: PlanKitReadOptions,
): { loadKits: () => LiveKit[]; loadKitBindings: () => LiveKitBinding[] | KitBindingsNotRead } {
  // A read that skipped bindings never yields a binding row, whatever the loader answered.
  const bindings: LiveKitBinding[] | null | KitBindingsNotRead = options?.bindings === "skip" ? "not-read"
    : loaded === null ? null : readKitBindings(loaded.bindings, new Set(capabilityIds));
  const kits = loaded === null ? null : readKits(loaded.kits, new Set(digests));
  return {
    loadKitBindings: () => bindings as LiveKitBinding[] | KitBindingsNotRead,
    loadKits: () => kits === null ? [] : [...kits.values()],
  };
}

/**
 * Revalidation that reads kit state last: the claims, the capability rows and the kernel rows are read
 * first (synchronously, when this is called), then `loader` is called once with the plan's named kits,
 * and only then is every step judged. A plan that names no kit, or whose claims cannot be read, never
 * calls the loader. Above the kit limit the loader is not called and every kit step is refused.
 */
export async function revalidatePlanSnapshotsReadingKitsLast(
  claims: readonly SnapshotClaim[],
  deps: RevalidationDeps,
  opts: RevalidationOpts,
  loader: PlanKitBindingsLoader,
  options: PlanKitReadOptions,
): Promise<RevalidationResult> {
  const read = readLiveRows(claims, deps, opts);
  if (read.done !== null) return read.done;
  const live = read.live;
  const named = live.parsed.flatMap((r) => r.ok && r.claim.kitDigest !== undefined ? [r.claim] : []);
  if (named.length === 0) return judgeLiveRows(live, live.loadKits, live.loadKitBindings);
  // The same request preload makes: distinct digests over every readable claim, and the capability ids
  // of the steps that name a kit, each sorted.
  const digests = [...namedKitDigests(live.parsed)].sort();
  const capabilityIds = [...new Set(named.map((claim) => claim.capabilityId))].sort();
  const loaded = digests.length > MAX_PLAN_KIT_DIGESTS ? null : await loader(digests, capabilityIds, options);
  const { loadKits, loadKitBindings } = kitSourceFrom(loaded, digests, capabilityIds, options);
  return judgeLiveRows(live, loadKits, loadKitBindings);
}

interface KitBindingsSnapshot {
  limitExceeded: boolean;
  kits: ReadonlyMap<string, LiveKit> | null;
  rows: LiveKitBinding[] | null | KitBindingsNotRead;
  csdUrlOf(type: string): unknown;
  /** The current content digest for a definition URL; null when the server cannot read it. */
  csdDigestOf(csdUrl: string): unknown;
}

/** Copy a kit's pinned definitions once; null when the list or any entry is malformed. */
function readDefinitionPins(x: unknown): KitDefinitionPin[] | null {
  const items = listOnce(x, MAX_KIT_DEFINITION_PINS);
  if (items === null) return null;
  const pins: KitDefinitionPin[] = [];
  for (const raw of items) {
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    const csdUrl = leaf(r.csdUrl);
    const capabilityContractDigest = leaf(r.capabilityContractDigest);
    if (typeof csdUrl !== "string" || csdUrl === "" ||
        typeof capabilityContractDigest !== "string" || !TAGGED_DIGEST_PATTERN.test(capabilityContractDigest)) return null;
    pins.push({ csdUrl, capabilityContractDigest });
  }
  return pins;
}

/** Copy publication verdicts once; malformed or duplicate answers are unreadable. */
function readKits(answer: unknown, digests: ReadonlySet<string>): Map<string, LiveKit> | null {
  try {
    const items = listOnce(answer, MAX_PLAN_KIT_DIGESTS);
    if (items === null) return null;
    const kits = new Map<string, LiveKit>();
    for (const raw of items) {
      if (typeof raw !== "object" || raw === null) return null;
      const r = raw as Record<string, unknown>;
      const kitDigest = leaf(r.kitDigest);
      if (typeof kitDigest !== "string" || !digests.has(kitDigest)) continue;
      const status = leaf(r.status);
      const licensed = leaf(r.licensed);
      const retired = leaf(r.retired);
      const definitionsRaw: unknown = r.definitions;
      if (kits.has(kitDigest) || (status !== "published" && status !== "not-published" && status !== "unreadable") ||
          (status === "published" && typeof licensed !== "boolean") ||
          (retired !== undefined && typeof retired !== "boolean")) return null;
      const definitions = definitionsRaw === undefined ? undefined : readDefinitionPins(definitionsRaw);
      if (definitions === null) return null;
      kits.set(kitDigest, {
        kitDigest, status,
        ...(status === "published" ? { licensed: licensed as boolean, retired: retired === true } : {}),
        ...(status === "published" && definitions !== undefined ? { definitions } : {}),
      });
    }
    return kits;
  } catch {
    return null;
  }
}

/**
 * Read a loader's answer once. Null when it is not a readable list. A REQUESTED id that appears in it twice
 * is reported in `duplicated`: the database's primary key makes that impossible, so those copies are broken,
 * and the caller decides what that means for the id. Two copies are never resolved by order (ChatGPT review
 * of c48af89c). The id is still reported per id, not as a broken WHOLE answer, so a duplicate the caller
 * cannot see can be treated exactly like an absent row (astra, round 2 of #355).
 */
function readRows<T>(
  answer: unknown,
  read: (raw: unknown) => RowRead<T>,
  requested: ReadonlySet<string>,
): { rows: T[]; duplicated: ReadonlySet<string> } | null {
  try {
    const items = listOnce(answer, MAX_ROWS);
    if (!items) return null;
    const rows: T[] = [];
    const seen = new Set<string>();
    const duplicated = new Set<string>();
    for (const raw of items) {
      const { id, row } = read(raw);
      if (id !== null && requested.has(id)) {
        if (seen.has(id)) duplicated.add(id);
        seen.add(id);
      }
      if (row) rows.push(row);
    }
    return { rows, duplicated };
  } catch {
    return null;
  }
}

type Priced =
  | { ok: true; priceDecimal: string; grossBaseUnits: bigint; currency: string; currencyDecimals: number }
  | { ok: false; reason: Extract<NodeVerdict, { status: "unpriceable" }>["reason"] };

/** The live row's exact flat price from its pricing SNAPSHOT, or why it has none. Never defaults. */
function livePrice(p: CapRow["pricing"]): Priced {
  if (!p) return { ok: false, reason: "no-pricing" };
  const currency = p.currency;
  if (typeof currency !== "string" || !Object.prototype.hasOwnProperty.call(SETTLEMENT_TOKEN_DECIMALS, currency)) {
    return { ok: false, reason: "currency-not-settleable" };
  }
  const decimals = SETTLEMENT_TOKEN_DECIMALS[currency]!;
  for (const variable of [p.perMinute, p.perGram, p.perCm3]) {
    if (variable === undefined || variable === null) continue;
    const c = canonicalDecimal(variable);
    if (c === null) return { ok: false, reason: "malformed-price" };
    if (c !== "0") return { ok: false, reason: "variable-pricing" }; // needs a parameterized quote
  }
  const flat = p.baseCost ?? p.minimum; // the same headline the decomposer's capPrice reads
  if (flat === undefined || flat === null) return { ok: false, reason: "no-pricing" };
  const priceDecimal = canonicalDecimal(flat);
  if (priceDecimal === null) return { ok: false, reason: "malformed-price" };
  const gross = decimalToBaseUnits(priceDecimal, decimals);
  if (gross === null) return { ok: false, reason: "sub-base-unit-price" };
  if (gross === 0n) return { ok: false, reason: "non-positive-price" };
  if (gross > MAX_GROSS_BASE_UNITS) return { ok: false, reason: "price-out-of-range" };
  if (p.baseCost !== undefined && p.baseCost !== null && p.minimum !== undefined && p.minimum !== null) {
    // The real charge would be the minimum while the digest commits baseCost: refuse, don't pick.
    const min = canonicalDecimal(p.minimum);
    if (min === null) return { ok: false, reason: "malformed-price" };
    const minUnits = decimalToBaseUnits(min, decimals);
    if (minUnits === null) return { ok: false, reason: "sub-base-unit-price" };
    if (gross < minUnits) return { ok: false, reason: "below-minimum-charge" };
  }
  return { ok: true, priceDecimal, grossBaseUnits: gross, currency, currencyDecimals: decimals };
}

/**
 * Re-read every claimed capability and its kernel live and compare. One batched load per table.
 * A loader or csdForType call that THROWS propagates: an outage must not read as "capability not
 * found". Everything else — claims, rows, their fields — is read once, and a failure to read it is
 * a typed verdict.
 */
export function revalidatePlanSnapshots(
  claims: readonly SnapshotClaim[],
  deps: RevalidationDeps,
  opts: RevalidationOpts = {},
): RevalidationResult {
  const read = readLiveRows(claims, deps, opts);
  return read.done !== null ? read.done : judgeLiveRows(read.live, read.live.loadKits, read.live.loadKitBindings);
}

/** Everything revalidation has read before any kit state: the claims, the live rows and the readers. */
interface LiveRows {
  deps: RevalidationDeps;
  loadKits: unknown;
  loadKitBindings: unknown;
  now: unknown;
  parsed: ReturnType<typeof readClaim>[];
  valid: Claim[];
  verdicts: NodeVerdict[];
  capAnswer: { rows: CapRow[]; duplicated: ReadonlySet<string> } | null;
  brokenCaps: ReadonlySet<string>;
  caps: ReadonlyMap<string, CapRow>;
  kernels: Map<string, KernelRow>;
  kernelsBroken: boolean;
  digests: Set<string>;
  kitLimitExceeded: boolean;
  csdOf(type: string): unknown;
  csdUrlOf(type: string): unknown;
  csdDigestOf(csdUrl: string): unknown;
}

/** The read half of revalidation: dependencies, claims, capability rows and kernel rows, in that order. */
function readLiveRows(
  claims: readonly SnapshotClaim[],
  deps: RevalidationDeps,
  opts: RevalidationOpts,
): { done: RevalidationResult; live?: undefined } | { done: null; live: LiveRows } {
  // Dependencies and options, read once, before any claim (a callback cannot swap them later). They
  // are server wiring: if they cannot be read, or are not functions, that is a wiring fault, reported
  // as a TypeError — the ONLY exception this service raises itself. A malformed tenant option means
  // "no tenant": public rows only, never more.
  let loadCapabilities: unknown;
  let loadKernels: unknown;
  let csdForTypeFn: unknown;
  let loadKitBindings: unknown;
  let loadKits: unknown;
  let csdUrlForTypeFn: unknown;
  let csdDigestForUrlFn: unknown;
  let tenantRaw: unknown;
  let now: unknown;
  try {
    loadCapabilities = deps.loadCapabilities;
    loadKernels = deps.loadKernels;
    csdForTypeFn = deps.csdForType;
    loadKitBindings = deps.loadKitBindings;
    loadKits = deps.loadKits;
    csdUrlForTypeFn = deps.csdUrlForType;
    csdDigestForUrlFn = deps.csdDigestForUrl;
    tenantRaw = leaf(opts?.tenantId ?? null);
    now = leaf(opts?.now);
  } catch {
    throw new TypeError("revalidatePlanSnapshots: RevalidationDeps or opts could not be read (a wiring fault)");
  }
  if (typeof loadCapabilities !== "function" || typeof loadKernels !== "function" || typeof csdForTypeFn !== "function") {
    throw new TypeError("revalidatePlanSnapshots: loadCapabilities, loadKernels and csdForType must be functions");
  }
  if (loadKits !== undefined && typeof loadKits !== "function") {
    throw new TypeError("revalidatePlanSnapshots: loadKits must be a function when present");
  }
  if (loadKitBindings !== undefined && typeof loadKitBindings !== "function") {
    throw new TypeError("revalidatePlanSnapshots: loadKitBindings must be a function when present");
  }
  if (csdUrlForTypeFn !== undefined && typeof csdUrlForTypeFn !== "function") {
    throw new TypeError("revalidatePlanSnapshots: csdUrlForType must be a function when present");
  }
  if (csdDigestForUrlFn !== undefined && typeof csdDigestForUrlFn !== "function") {
    throw new TypeError("revalidatePlanSnapshots: csdDigestForUrl must be a function when present");
  }
  // Only a well-formed id is a tenant; anything else (including "") means public rows only.
  const tenantId = isId(tenantRaw) ? tenantRaw : null;
  // Called with `deps` as the receiver, so method-style dependencies keep their `this`.
  // At most ONE call per type per revalidation: two nodes of one type resolve against one mapping.
  const csdMemo = new Map<string, unknown>();
  const csdOf = (type: string): unknown => {
    if (!csdMemo.has(type)) csdMemo.set(type, leaf(Reflect.apply(csdForTypeFn as (t: string) => unknown, deps, [type])));
    return csdMemo.get(type);
  };
  const csdUrlMemo = new Map<string, unknown>();
  const csdUrlOf = (type: string): unknown => {
    if (!csdUrlMemo.has(type)) csdUrlMemo.set(type, typeof csdUrlForTypeFn === "function" ? leaf(Reflect.apply(csdUrlForTypeFn, deps, [type])) : null);
    return csdUrlMemo.get(type);
  };
  // At most ONE content read per definition URL per revalidation. Without the reader, or when it throws,
  // the server cannot read the definition: null.
  const csdDigestMemo = new Map<string, unknown>();
  const csdDigestOf = (csdUrl: string): unknown => {
    if (!csdDigestMemo.has(csdUrl)) {
      let digest: unknown = null;
      if (typeof csdDigestForUrlFn === "function") {
        try { digest = leaf(Reflect.apply(csdDigestForUrlFn, deps, [csdUrl])); } catch { digest = null; }
      }
      csdDigestMemo.set(csdUrl, digest);
    }
    return csdDigestMemo.get(csdUrl);
  };

  const verdicts: NodeVerdict[] = [];
  let read: unknown[] | null = null;
  let overCap = false;
  try {
    if (Array.isArray(claims)) {
      const n: unknown = claims.length;
      if (typeof n === "number" && Number.isInteger(n) && n > MAX_CLAIMS) overCap = true;
      else read = listOnce(claims, MAX_CLAIMS);
    }
  } catch {
    read = null;
  }
  if (!read) {
    return { done: { ok: false, verdicts: [{ nodeId: "<claims>", status: "invalid-claim", reason: overCap ? "too-many-claims" : "unreadable-claim" }] } };
  }

  // Node identity first, on the COPIES: a malformed or duplicated node id gets one verdict and nothing else.
  // Duplicates are counted across EVERY claim whose node id was read, valid or not, so one node id
  // never gets two verdicts (astra round 4).
  const parsed = read.map(readClaim);
  const idOf = (r: ReturnType<typeof readClaim>): string | null => (r.ok ? r.claim.nodeId : r.idKnown ? r.nodeId : null);
  const counts = new Map<string, number>();
  for (const r of parsed) {
    const id = idOf(r);
    if (id !== null) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const valid: Claim[] = [];
  for (const r of parsed) {
    const id = idOf(r);
    if (id !== null && counts.get(id)! > 1) continue;
    if (!r.ok) verdicts.push({ nodeId: r.nodeId, status: "invalid-claim", reason: r.reason });
    else valid.push(r.claim);
  }
  for (const [id, n] of counts) if (n > 1) verdicts.push({ nodeId: id, status: "invalid-claim", reason: "duplicate-node-id" });

  // Capabilities, then visibility, THEN kernels. A capability scoped to another tenant is dropped
  // before any kernel lookup, so it is indistinguishable from one that does not exist: in the
  // verdict, in the kernel loader's calls, and in timing. An unattributable row is ignored.
  // Each requested-id set is built BEFORE its loader runs, and each loader gets its own copy of the ids,
  // so a loader that edits its argument cannot shrink the duplicate check (astra, round 2 of #355).
  // A requested capability id answered twice: if ANY copy is visible to this caller, the claims on it are a
  // malformed live row (a contradiction the caller can see is refused, never resolved by order). If NO copy is
  // visible, the id is treated exactly like an absent one, so duplicated foreign rows reveal nothing.
  const caps = new Map<string, CapRow>();
  const kitCapabilityIds = new Set(valid.filter((c) => c.kitDigest !== undefined).map((c) => c.capabilityId));
  // Distinct digests over every readable claim, exactly as preload counts them.
  const digests = namedKitDigests(parsed);
  const kitLimitExceeded = digests.size > MAX_PLAN_KIT_DIGESTS;
  const capIds = [...new Set(valid.map((c) => c.capabilityId))].sort();
  const requested = new Set(capIds);
  const noRows = { rows: [], duplicated: new Set<string>() };
  const capAnswer = capIds.length > 0 ? readRows(Reflect.apply(loadCapabilities, deps, [[...capIds]]), (raw) => readCapRow(raw, kitCapabilityIds), requested) : noRows;
  const brokenCaps = new Set<string>();
  for (const row of capAnswer?.rows ?? []) {
    if (!requested.has(row.id) || !visibleTo(row, tenantId)) continue;
    if (capAnswer!.duplicated.has(row.id)) brokenCaps.add(row.id);
    else caps.set(row.id, row);
  }
  const kernels = new Map<string, KernelRow>();
  const kernelIds = [...new Set([...caps.values()].map((r) => r.kernelId).filter(isId))].sort();
  const requestedKernels = new Set(kernelIds);
  const kernelAnswer = kernelIds.length > 0 ? readRows(Reflect.apply(loadKernels, deps, [[...kernelIds]]), readKernelRow, requestedKernels) : noRows;
  // Kernels are only ever requested for VISIBLE capabilities, so a broken kernel answer reveals nothing hidden.
  const kernelsBroken = kernelAnswer === null || kernelAnswer.duplicated.size > 0;
  for (const row of kernelAnswer?.rows ?? []) if (!kernels.has(row.id)) kernels.set(row.id, row);

  return {
    done: null,
    live: {
      deps, loadKits, loadKitBindings, now, parsed, valid, verdicts, capAnswer, brokenCaps, caps, kernels, kernelsBroken,
      digests, kitLimitExceeded, csdOf, csdUrlOf, csdDigestOf,
    },
  };
}

/** The judge half of revalidation: kit state is read here, after every live row, then each step is judged. */
function judgeLiveRows(live: LiveRows, loadKits: unknown, loadKitBindings: unknown): RevalidationResult {
  const { deps, now, valid, verdicts, capAnswer, brokenCaps, caps, kernels, kernelsBroken, digests, kitLimitExceeded, csdUrlOf, csdDigestOf } = live;
  const csdOf = live.csdOf;
  // Only visible capabilities with kit-bearing claims reach this loader. Keep an owned id list so
  // a loader cannot mutate the selection, and copy its answer before any mapping callback runs.
  const kitIds = [...new Set(valid.filter((c) => c.kitDigest !== undefined && caps.has(c.capabilityId)).map((c) => c.capabilityId))].sort();
  const kits: KitBindingsSnapshot = {
    limitExceeded: kitLimitExceeded,
    kits: !kitLimitExceeded && digests.size > 0 && typeof loadKits === "function"
      ? readKits(Reflect.apply(loadKits, deps, [[...digests].sort()]), digests) : null,
    rows: !kitLimitExceeded && kitIds.length > 0 && typeof loadKitBindings === "function"
      ? readKitBindingsAnswer(Reflect.apply(loadKitBindings, deps, [[...kitIds]]), new Set(kitIds)) : [],
    csdUrlOf,
    csdDigestOf,
  };

  for (const c of valid) {
    if (capAnswer === null || brokenCaps.has(c.capabilityId) || (caps.has(c.capabilityId) && kernelsBroken)) {
      verdicts.push({ nodeId: c.nodeId, status: "unavailable", reason: "malformed-live-row" });
    } else {
      verdicts.push(judge(c, caps.get(c.capabilityId), csdOf, kernels, kits, now));
    }
  }

  verdicts.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  return { ok: verdicts.length > 0 && verdicts.every((v) => v.status === "current"), verdicts };
}

/**
 * Public rows are visible to all; a scoped row only to its own tenant. A row tenant that is not a
 * well-formed id ("" included) is scoped to nobody: visible to no caller, never public.
 */
function visibleTo(row: CapRow, tenantId: string | null): boolean {
  const t = row.tenantId;
  if (t === undefined || t === null) return true;
  return isId(t) && tenantId !== null && t === tenantId;
}

/** The kernels table's status model (online, offline, maintenance, suspended) plus the sweeper's expired. */
const KERNEL_STATUSES: ReadonlySet<string> = new Set(["online", "offline", "maintenance", "suspended", "expired"]);

/** A zoned ISO-8601 timestamp with a real calendar date; permissive Date.parse inputs are refused. */
function strictExpiry(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (day > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function judge(
  c: Claim,
  cap: CapRow | undefined,
  csdOf: (type: string) => unknown,
  kernels: Map<string, KernelRow>,
  kits: KitBindingsSnapshot,
  now: unknown,
): NodeVerdict {
  const nodeId = c.nodeId;
  if (!cap) return { nodeId, status: "missing", reason: "capability-not-found" };
  const type = cap.type;
  const kernelId = cap.kernelId;
  if (!isId(type) || !isId(kernelId)) return { nodeId, status: "unavailable", reason: "malformed-live-row" };
  const kernel = kernels.get(kernelId);
  if (!kernel) return { nodeId, status: "missing", reason: "kernel-not-found" };
  const kernelStatus = kernel.status;
  // An allowlist, never "anything but suspended": an unknown status is a malformed live row.
  if (typeof kernelStatus !== "string" || !KERNEL_STATUSES.has(kernelStatus)) return { nodeId, status: "unavailable", reason: "malformed-live-row" };
  const csd = csdOf(type);
  if (!isId(csd)) return { nodeId, status: "incompatible", reason: "no-csd-for-type" };
  if (kernelStatus === "suspended") return { nodeId, status: "unavailable", reason: "operator-suspended" };
  if (kernelStatus !== "online") return { nodeId, status: "unavailable", reason: "kernel-not-online" };
  const operator = kernel.operatorAddress;
  const owner = c.kitDigest !== undefined ? ownerOf(operator) : null;
  if ((c.kitDigest === undefined || owner !== null) &&
      (typeof operator !== "string" || !ADDRESS_PATTERN.test(operator) || operator.toLowerCase() === ZERO_ADDRESS)) {
    return { nodeId, status: "unavailable", reason: "operator-address-invalid" };
  }
  // Tiers are NEVER defaulted. The decomposer's `?? [0, 1]` would sell tier 1 on a row that offers
  // nothing; SQL NOT NULL does not validate the JSON inside the column (cross-family review, #355).
  const tiers = cap.tiers;
  if (!tiers) return { nodeId, status: "unavailable", reason: "malformed-tiers" };
  if (!tiers.includes(c.tier)) return judgeTerms(c, cap, type, kernelId, kernelStatus, csd, operator, tiers);
  if (c.kitDigest !== undefined) {
    if (kits.limitExceeded) return { nodeId, status: "unavailable", reason: "kit-limit-exceeded" };
    const expiry = cap.validUntil;
    // Expiry rule: on a kit step only null means no expiry; an absent value, "" or whitespace only, or
    // anything but a zoned ISO-8601 time is unreadable and refused. A kit-free step never reads expiry
    // here, so for it "" still means no expiry, as in facades/capability.facade.ts.
    if (expiry === undefined || (typeof expiry === "string" && expiry.trim() === "")) {
      return { nodeId, status: "unavailable", reason: "capability-expiry-unreadable" };
    }
    if (expiry !== null) {
      const expiresAt = strictExpiry(expiry);
      if (expiresAt === null) return { nodeId, status: "unavailable", reason: "capability-expiry-unreadable" };
      if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError("revalidatePlanSnapshots: opts.now must be finite milliseconds for capability expiry");
      if (expiresAt <= now) return { nodeId, status: "unavailable", reason: "capability-expired" };
    }
    const kit = kits.kits?.get(c.kitDigest);
    if (kit === undefined || kit.status === "unreadable") return { nodeId, status: "unavailable", reason: "kit-unreadable" };
    if (kit.status === "not-published") return { nodeId, status: "unavailable", reason: "kit-not-published" };
    if (kit.retired) return { nodeId, status: "unavailable", reason: "kit-license-withdrawn" };
    if (!kit.licensed) return { nodeId, status: "unavailable", reason: "kit-license-missing" };
    // Without an owner the operator is not a usable address, so there are no terms to compare.
    if (owner === null) return { nodeId, status: "unavailable", reason: "kit-owner-unknown" };
    // ONE resolved definition URL for this step: the definition comparison and the binding match both use
    // it. It must name the same definition as the slug every step is priced against, or there is no
    // definition a binding could match; that is refused before terms or bindings are compared.
    const csdUrl = kits.csdUrlOf(type);
    if (typeof csdUrl !== "string" || csdUrl === "" || csdSlugFromUrl(csdUrl) !== csd) {
      return { nodeId, status: "unavailable", reason: "kit-binding-not-current" };
    }
    // The step's terms are compared exactly as a kit-free step's, BEFORE any binding check, so a changed
    // price is stale (with its diff) whether or not a binding exists.
    const terms = judgeTerms(c, cap, type, kernelId, kernelStatus, csd, operator, tiers);
    if (terms.status !== "current") return terms;
    // Where the published kit pins the content of this definition, the content the server resolves now
    // for the same URL must be the content that was pinned.
    const pinned = (kit.definitions ?? []).filter((d) => d.csdUrl === csdUrl);
    if (pinned.length > 0) {
      const currentDigest = kits.csdDigestOf(csdUrl);
      if (typeof currentDigest !== "string" || !TAGGED_DIGEST_PATTERN.test(currentDigest)) {
        return { nodeId, status: "unavailable", reason: "kit-unreadable" };
      }
      if (pinned.some((d) => d.capabilityContractDigest !== currentDigest)) {
        return { nodeId, status: "unavailable", reason: "kit-definition-changed" };
      }
    }
    // Bindings that were not read (validate) leave every binding-dependent outcome not current.
    if (kits.rows === "not-read") return { nodeId, status: "unavailable", reason: "kit-binding-not-current" };
    if (kits.rows === null) return { nodeId, status: "unavailable", reason: "kit-bindings-unreadable" };
    // A binding that is missing, owned by someone else, withdrawn, or for another definition version is
    // one reason. The exact definition version is the server's.
    const ownerHash = principalHash(owner);
    const current = kits.rows.some((r) =>
      r.capabilityId === cap.id && r.kernelId === kernelId && r.kitDigest === c.kitDigest &&
      r.boundBy === ownerHash && !r.withdrawn && r.csdUrl === csdUrl);
    if (!current) return { nodeId, status: "unavailable", reason: "kit-binding-not-current" };
    // The accepted deal has no field that records a kit digest, so a kit step can never be sealed:
    // every kit step that passes every check above still ends here, refused.
    return { nodeId, status: "unavailable", reason: "kit-seal-unavailable" };
  }
  return judgeTerms(c, cap, type, kernelId, kernelStatus, csd, operator, tiers);
}

/** Preserve the existing price and stale-field verdicts, including a tier the row does not offer. */
function judgeTerms(
  c: Claim,
  cap: CapRow,
  type: string,
  kernelId: string,
  kernelStatus: string,
  csd: string,
  operator: unknown,
  tiers: number[],
): NodeVerdict {
  const nodeId = c.nodeId;
  if (typeof operator !== "string" || !ADDRESS_PATTERN.test(operator) || operator.toLowerCase() === ZERO_ADDRESS) {
    return { nodeId, status: "unavailable", reason: "operator-address-invalid" };
  }
  const priced = livePrice(cap.pricing);
  if (!priced.ok) return { nodeId, status: "unpriceable", reason: priced.reason };

  const assuranceTiers = [...new Set(tiers)].sort((a, b) => a - b);
  const pricing = cap.pricing!;
  const live: LiveTerms = {
    capabilityId: cap.id,
    capabilityType: type,
    kernelId,
    kernelStatus,
    csd,
    operator: operator as `0x${string}`,
    payoutAddress: operator as `0x${string}`,
    priceDecimal: priced.priceDecimal,
    grossBaseUnits: priced.grossBaseUnits,
    currency: priced.currency,
    currencyDecimals: priced.currencyDecimals,
    assuranceTiers,
    // Exactly the decomposer's inputs (toMatched), from the SAME pricing snapshot livePrice read:
    // capPrice, the row's currency, the tier list.
    matchedCapabilityDigest: matchedCapabilityDigest({
      capabilityId: cap.id,
      capabilityType: type,
      kernelId,
      price: capPrice({
        id: cap.id,
        type,
        name: "",
        kernelId,
        pricing: { currency: pricing.currency as string, baseCost: pricing.baseCost as string | undefined, minimum: pricing.minimum as string | undefined },
      }),
      currency: priced.currency,
      assuranceTiers: tiers,
    }),
  };

  const diffs: FieldDiff[] = [];
  if (c.price !== live.priceDecimal) diffs.push({ field: "price", claimed: c.price, live: live.priceDecimal });
  if (c.currency !== live.currency) diffs.push({ field: "currency", claimed: c.currency, live: live.currency });
  if (!assuranceTiers.includes(c.tier)) {
    diffs.push({ field: "tier", claimed: c.tierKey, live: assuranceTiers.map((t) => `tier${t}`).join(",") });
  }
  if (c.capabilityType !== undefined && c.capabilityType !== live.capabilityType) {
    diffs.push({ field: "capabilityType", claimed: c.capabilityType, live: live.capabilityType });
  }
  if (c.kernelId !== live.kernelId) diffs.push({ field: "kernelId", claimed: c.kernelId, live: live.kernelId });
  if (c.csd !== undefined && c.csd !== live.csd) diffs.push({ field: "csd", claimed: c.csd, live: live.csd });
  if (c.operator.toLowerCase() !== live.operator.toLowerCase()) {
    diffs.push({ field: "operator", claimed: c.operator, live: live.operator });
  }
  if (c.matchedCapabilityDigest !== undefined && c.matchedCapabilityDigest.toLowerCase() !== live.matchedCapabilityDigest.toLowerCase()) {
    diffs.push({ field: "matchedCapabilityDigest", claimed: c.matchedCapabilityDigest, live: live.matchedCapabilityDigest });
  }
  if (diffs.length > 0) {
    diffs.sort((a, b) => (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
    return { nodeId, status: "stale", diffs, live };
  }
  return { nodeId, status: "current", resolved: { ...live, nodeId, tierKey: c.tierKey, tier: c.tier } };
}
