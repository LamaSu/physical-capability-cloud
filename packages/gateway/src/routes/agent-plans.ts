/**
 * Agent plans over HTTP (reconciliation R9): an arbitrary external agent submits the plan it composed,
 * and the SERVER decides what it costs, who is paid, and what is sealed.
 *
 *   POST /api/agent-plans/validate            read-only R10 pre-check: each node's claim against the
 *                                             live row, with the re-quote when it is stale. Moves nothing.
 *   POST /api/settlement/agent-plans/accept   the accept seam (R10 -> R11 -> R12), then escrow's unit ids
 *                                             and VCR's deal binding, then ONE atomic R13 consume that
 *                                             seals `acceptedDealDigest`.
 *
 * Authority. The principal is the gate's authenticated identity (`authenticatedPrincipal`), never a
 * body field. The tenant for R10 visibility is the gate's `req.tenantId`. Everything else (live terms,
 * programs, evidence requirements, payer, fee, reclaim time, plan id, unit ids) is the server's.
 *
 * Gating. `/api/settlement/` is a money-path prefix: the scope checker DEFAULT-DENIES its writes. After
 * gateway WP-A (R28, #326) a caller needs an explicit `settlement` (or `admin`) scope, and a wildcard key
 * no longer counts. On top of that, accept answers 503 and consumes nothing until EVERY production
 * piece exists:
 *   - the R13 reservation store (its table is operator decision #2240);
 *   - evidence's program resolver and gate (#349);
 *   - evidence's CSD-tier -> requirement map;
 *   - the server fee policy;
 *   - escrow's encoder (#367), plus oracle's termsHash and acceptedPolicyDigest.
 * Validate is wired today: live capability and kernel rows, and the CSD registry.
 *
 * Order on accept: seam, then deal binding (VCR's 64-unit limit, then escrow's unit ids), then consume.
 * A plan that cannot be bound never consumes its reservation. The consume re-checks and RECOMPUTES the
 * digest atomically (the #351 consumer contract); a lost race is 409.
 */

import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { canonicalize, resolveContractId, validateKitCompleteness, type CompiledAcceptedPlan } from "@pcc/spec";
import { getRepos } from "../db.js";
import { getCsdRegistry } from "./csd.js";
import { getKitRegistry } from "../services/kit-registry.js";
import {
  acceptExternalPlan,
  acceptExternalPlanReadingKitsLast,
  snapshotSubmission,
  submissionDigest,
  type ExternalPlanSubmission,
  type SeamDeps,
  type SeamResult,
} from "../services/external-plan-seam.js";
import {
  csdSlugFromUrl,
  MAX_KIT_BINDING_ROWS,
  MAX_PLAN_KIT_DIGESTS,
  preloadPlanKitBindings,
  revalidatePlanSnapshots,
  type KitDefinitionPin,
  type KitReadLog,
  type LiveKitBinding,
  type NodeVerdict,
  type PlanKitBindings,
  type PlanKitBindingsLoader,
  type PlanKitReadOptions,
  type RevalidationDeps,
  type SnapshotClaim,
} from "../services/plan-snapshot-revalidation.js";
import { bindDeal, type DealEncoder } from "../services/agent-plan-deal.js";
import { presentPlan } from "../services/plan-presentation.js";

/** R13's consume: ONE atomic step that re-checks the reservation, recomputes the digest, consumes once and seals. */
export type ConsumeReservation = (
  reservationId: string,
  principal: string,
  plan: CompiledAcceptedPlan,
  now: number,
) => { ok: true } | { ok: false; reason: string };

/**
 * The consume refusals a client may see, by name. Each is a state of the caller's OWN reservation that the
 * caller can act on; the names are R13's store's `ConsumeRefusal` codes (#402).
 * - `wrong-principal` and `not-found` are answered as one 404, so there is no existence oracle.
 * - Every other reason is a server-side diagnostic, logged and answered generically (astra, round 1 of #391).
 *   That covers the store's `wrong-payer` (the payer is server-derived) and a binding, digest or obligation
 *   mismatch, where the server disagrees with itself.
 */
export const PUBLIC_CONSUME_REASONS: ReadonlySet<string> = new Set([
  "not-issued",
  "expired",
  "wrong-request",
  "wrong-currency",
  "over-reservation",
  "below-min-tier",
]);

/** Everything accept needs. */
export interface AgentPlanAcceptWiring {
  seam: SeamDeps;
  encodeDeal: DealEncoder;
  consumeReservation: ConsumeReservation;
}

export interface AgentPlanRouteDeps {
  /** R10's live reads. Wired in production today. */
  revalidation: RevalidationDeps;
  /**
   * Async registry read, preloaded before synchronous snapshot revalidation: the plan's distinct kit
   * digests and the capability ids of its kit steps, each sorted and deduplicated. Validate passes
   * `{ bindings: "skip" }` (no binding is read); accept passes `{ bindings: "read" }`. Both pass the
   * request's logger.
   */
  kitBindings?(kitDigests: string[], capabilityIds: string[], options?: PlanKitReadOptions): Promise<PlanKitBindings>;
  /** Accept's wiring, or the pieces that do not exist yet (accept then answers 503 and consumes nothing). */
  accept: AgentPlanAcceptWiring | { missing: string[] };
}

export interface AgentPlanRouteOptions {
  /** Test injection. Production: `productionAgentPlanDeps`. */
  deps?: () => AgentPlanRouteDeps;
}

/**
 * The authenticated principal: the API key's operator identity, else the SIWE session's wallet, as the
 * gate set them. Never a body field. Lowercased, because neither an address nor an email means anything
 * by its case. R13's reservation-issue route must use this same function, so an issued reservation's
 * `principal` and an accepting caller's principal compare equal.
 */
export function authenticatedPrincipal(req: FastifyRequest): string | null {
  const id: unknown = req.operatorId ?? req.userId ?? null;
  if (typeof id !== "string") return null;
  const p = id.trim().toLowerCase();
  return p === "" ? null : p;
}

/** The CSD lookup for a capability type: the slug every plan step is checked against (`csdForType`), unchanged for every plan. */
export function csdDefinitionForType(type: string): { url: string | null; slug: string | null } {
  const url = getCsdRegistry().findUrlByType(type) ?? null;
  return { url, slug: csdSlugFromUrl(url) };
}

/**
 * The exact definition version a kit binding must name, used ONLY for kit steps. `resolveContractId`
 * matches the type to the URL's class slug and refuses ambiguity: several registered versions resolve
 * only when exactly one is active. When it throws, there is no version a binding could match, so the
 * answer is null and the step is refused with kit-binding-not-current.
 */
export function kitDefinitionUrlForType(type: string): string | null {
  try {
    return resolveContractId(type, getCsdRegistry());
  } catch {
    return null;
  }
}

/**
 * The digest of the content of the definition the server resolves now for a definition URL: sha256 over
 * the canonical JSON of the resolved definition (inheritance applied), the same construction a kit
 * manifest pins as `capabilityContractDigest`. Null when the definition cannot be read.
 */
function kitDefinitionDigestForUrl(csdUrl: string): string | null {
  try {
    const resolved = getCsdRegistry().resolve(csdUrl);
    return `sha256:${createHash("sha256").update(canonicalize(resolved), "utf8").digest("hex")}`;
  } catch {
    return null;
  }
}

/** The definitions a published manifest pins by content; an empty list when it pins none. */
function pinnedDefinitions(manifest: unknown): KitDefinitionPin[] {
  const capabilities = typeof manifest === "object" && manifest !== null ? (manifest as { capabilities?: unknown }).capabilities : undefined;
  if (!Array.isArray(capabilities)) return [];
  return capabilities.flatMap((c: unknown) => {
    if (typeof c !== "object" || c === null) return [];
    const { csdUrl, capabilityContractDigest } = c as { csdUrl?: unknown; capabilityContractDigest?: unknown };
    return typeof csdUrl === "string" && typeof capabilityContractDigest === "string" ? [{ csdUrl, capabilityContractDigest }] : [];
  });
}

/**
 * The production registry read for a plan's named kits. Digests are deduplicated first; each is checked
 * for publication, license and retirement. Any error while reading a digest marks that kit unreadable
 * (logged with the digest and the error's name only) and the other digests are still judged. With
 * `bindings: "skip"` that is all, and the answer's bindings are "not-read": no binding or withdrawal is
 * read. Otherwise bindings are read at most ONCE for the whole request, and only when some named kit is
 * published, licensed and not retired. Only bindings for those kits, on the plan's kit capabilities,
 * that are not withdrawn are kept; the row cap applies after that filter.
 */
async function loadPlanKitBindings(kitDigests: string[], capabilityIds: string[], options?: PlanKitReadOptions): Promise<PlanKitBindings> {
  const digests = [...new Set(kitDigests)];
  const capabilities = new Set(capabilityIds);
  const skipBindings = options?.bindings === "skip";
  const log: KitReadLog | undefined = options?.log;
  const result: { kits: PlanKitBindings["kits"]; bindings: PlanKitBindings["bindings"] } = { kits: [], bindings: skipBindings ? "not-read" : [] };
  if (digests.length > MAX_PLAN_KIT_DIGESTS) return result;
  const registry = getKitRegistry();
  const bindable = new Set<string>();
  for (const kitDigest of digests) {
    let published;
    let retired = false;
    try {
      published = await registry.get(kitDigest);
      // A publisher's retirement withdraws the license.
      if (published !== null) retired = (await registry.retirement(kitDigest)) !== null;
    } catch (err) {
      // Never the error's message or any file contents: only the digest and the error's name.
      const errorName = err instanceof Error ? err.name : typeof err;
      try { log?.error({ kitDigest, errorName }, "agent-plans: kit registry read failed"); } catch { /* logging never decides */ }
      result.kits.push({ kitDigest, status: "unreadable" });
      continue;
    }
    if (published === null) {
      result.kits.push({ kitDigest, status: "not-published" });
      continue;
    }
    const licensed = !validateKitCompleteness(published.manifest).missing.includes("license");
    result.kits.push({ kitDigest, status: "published", licensed, retired, definitions: pinnedDefinitions(published.manifest) });
    if (licensed && !retired) bindable.add(kitDigest);
  }
  if (skipBindings || bindable.size === 0) return result;
  let entries: Awaited<ReturnType<typeof registry.listBindings>>;
  try {
    entries = await registry.listBindings();
  } catch {
    // Every kit step is refused anyway; the reason says the bindings could not be read.
    result.bindings = null;
    return result;
  }
  // A withdrawn binding is never current, and a binding for another capability cannot match any step,
  // so neither counts toward the row cap. Only live rows that could match are kept.
  const rows = entries.filter(({ binding, withdrawal }) =>
    bindable.has(binding.kitDigest) && capabilities.has(binding.target.capabilityId) && withdrawal === null);
  if (rows.length > MAX_KIT_BINDING_ROWS) {
    result.bindings = null;
    return result;
  }
  result.bindings = rows.map(({ binding }) => ({
    capabilityId: binding.target.capabilityId,
    kernelId: binding.target.kernelId,
    csdUrl: binding.csdUrl,
    kitDigest: binding.kitDigest,
    boundBy: binding.boundBy,
    withdrawn: false,
  }));
  return result;
}

/** Validate's registry cache: an entry lives at most this long, measured with `performance.now()`. */
export const KIT_VALIDATE_CACHE_TTL_MS = 5000;
/** Validate's registry cache: at most this many entries, the oldest evicted first. */
export const KIT_VALIDATE_CACHE_MAX_ENTRIES = 256;

interface KitCacheEntry {
  at: number;
  loader: unknown;
  value: PlanKitBindings;
}

/** A read worth caching: bindings were read or deliberately skipped, and no named kit was unreadable. */
function cacheableKitRead(value: unknown): value is PlanKitBindings {
  try {
    if (typeof value !== "object" || value === null) return false;
    const v = value as { kits?: unknown; bindings?: unknown };
    const kits = v.kits;
    if (!Array.isArray(kits) || !(Array.isArray(v.bindings) || v.bindings === "not-read")) return false;
    return kits.every((k: unknown) => typeof k === "object" && k !== null && (k as { status?: unknown }).status !== "unreadable");
  } catch {
    return false;
  }
}

/**
 * Validate's in-process registry cache, keyed by the sorted digests plus the sorted capability ids (and
 * the loader, so two wirings never share an answer). Ages come from `performance.now()`, so validate
 * still reads `Date.now` exactly once. A read that throws or fails is never cached. Accept never uses it.
 */
function cachedKitLoader(cache: Map<string, KitCacheEntry>, loader: unknown, load: PlanKitBindingsLoader): PlanKitBindingsLoader {
  return async (kitDigests, capabilityIds, options) => {
    const key = JSON.stringify([[...kitDigests].sort(), [...capabilityIds].sort()]);
    const startedAt = performance.now();
    const hit = cache.get(key);
    if (hit !== undefined) {
      const age = startedAt - hit.at;
      if (hit.loader === loader && age >= 0 && age <= KIT_VALIDATE_CACHE_TTL_MS) return hit.value;
      cache.delete(key);
    }
    const value = await load(kitDigests, capabilityIds, options);
    if (cacheableKitRead(value)) {
      // The age counts from before the read began, so a cached answer is never older than the TTL.
      cache.delete(key);
      cache.set(key, { at: startedAt, loader, value });
      while (cache.size > KIT_VALIDATE_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    return value;
  };
}

/**
 * Validate is open to any signed-in caller, so it does not reveal binding state: an unknown owner,
 * unreadable bindings, a binding that is not current, and a current binding that cannot be sealed are
 * all shown as kit-binding-not-current. Accept keeps the detailed reasons.
 */
const VALIDATE_BINDING_REASONS: ReadonlySet<string> = new Set([
  "kit-owner-unknown",
  "kit-bindings-unreadable",
  "kit-binding-not-current",
  "kit-seal-unavailable",
]);

function validateVerdict(v: NodeVerdict): NodeVerdict {
  return v.status === "unavailable" && VALIDATE_BINDING_REASONS.has(v.reason) ? { ...v, reason: "kit-binding-not-current" } : v;
}

/** The production wiring: live rows and the CSD registry for R10. Accept's pieces are listed as missing. */
export function productionAgentPlanDeps(): AgentPlanRouteDeps {
  return {
    revalidation: {
      loadCapabilities: (ids) =>
        getRepos()
          .capabilities.findByIds(ids)
          .map((r) => ({ id: r.id, type: r.type, kernelId: r.kernelId, pricing: r.pricing, assuranceTiers: r.assuranceTiers, tenantId: r.tenantId, get validUntil() { return r.validUntil; } })),
      loadKernels: (ids) =>
        getRepos()
          .kernels.findByIds(ids)
          .map((k) => ({ id: k.id, operatorAddress: k.operatorAddress, status: k.status })),
      csdForType: (type) => csdDefinitionForType(type).slug,
      csdUrlForType: (type) => kitDefinitionUrlForType(type),
      csdDigestForUrl: (csdUrl) => kitDefinitionDigestForUrl(csdUrl),
    },
    kitBindings: loadPlanKitBindings,
    accept: {
      missing: [
        "reservation-store (R13; operator decision #2240)",
        "program-resolver-and-gate (R11; evidence #349)",
        "evidence-requirement-map (evidence)",
        "fee-policy",
        "deal-encoder (escrow #367 + oracle termsHash/acceptedPolicyDigest)",
      ],
    },
  };
}

/** Bigints as decimal strings: the response is plain JSON, and money never becomes a float. */
function jsonSafe<T>(x: T): unknown {
  return JSON.parse(JSON.stringify(x, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
}

/**
 * A reservation that belongs to another principal is answered exactly like a missing one, so accept is
 * not an oracle for which reservation ids exist.
 */
function withoutExistenceOracle(result: Extract<SeamResult, { ok: false }>): Extract<SeamResult, { ok: false }> {
  const r = result.refusal;
  return r.stage === "reservation" && r.reason === "wrong-principal" ? { ...result, refusal: { stage: "reservation", reason: "not-found" } } : result;
}

function refusalStatus(result: Extract<SeamResult, { ok: false }>): number {
  const r = result.refusal;
  if (r.stage === "submission") return 400;
  if (r.stage === "reservation") {
    if (r.reason === "not-found" || r.reason === "wrong-principal") return 404;
    if (r.reason === "not-issued" || r.reason === "expired") return 409;
    if (r.reason === "malformed-reservation") return 500;
    return 422; // wrong-request: the plan names another request than its reservation
  }
  return 422;
}

export async function agentPlanRoutes(app: FastifyInstance, opts: AgentPlanRouteOptions = {}): Promise<void> {
  const depsOf = opts.deps ?? productionAgentPlanDeps;
  // Validate's registry cache, one per registration. Accept never reads it.
  const validateKitCache = new Map<string, KitCacheEntry>();

  app.post("/api/agent-plans/validate", async (req: FastifyRequest, reply: FastifyReply) => {
    if (authenticatedPrincipal(req) === null) return reply.status(401).send({ error: "authentication-required" });
    const body: unknown = req.body;
    const nodes = typeof body === "object" && body !== null ? (body as { nodes?: unknown }).nodes : undefined;
    if (!Array.isArray(nodes)) return reply.status(400).send({ error: "malformed-body", message: "Expected { nodes: SnapshotClaim[] }." });
    try {
      const deps = depsOf();
      const kitBindings = deps.kitBindings;
      // Validate never reads a binding: every outcome that depends on one is shown as not current.
      const liveReads = await preloadPlanKitBindings(
        nodes as SnapshotClaim[],
        deps.revalidation,
        typeof kitBindings === "function"
          ? cachedKitLoader(validateKitCache, kitBindings, (digests, capabilityIds, options) => Reflect.apply(kitBindings, deps, [digests, capabilityIds, options]))
          : undefined,
        { bindings: "skip", log: req.log },
      );
      const now = Date.now();
      const result = revalidatePlanSnapshots(nodes as SnapshotClaim[], liveReads, { tenantId: req.tenantId ?? null, now });
      return reply.status(200).send(jsonSafe({ ok: result.ok, verdicts: result.verdicts.map(validateVerdict), asOf: new Date(now).toISOString() }));
    } catch (err) {
      req.log.error({ err }, "agent-plans validate: server fault");
      return reply.status(500).send({ error: "internal-error" });
    }
  });

  app.post("/api/settlement/agent-plans/accept", async (req: FastifyRequest, reply: FastifyReply) => {
    const principal = authenticatedPrincipal(req);
    if (principal === null) return reply.status(401).send({ error: "authentication-required" });
    try {
      const deps = depsOf();
      const { accept } = deps;
      if ("missing" in accept) return reply.status(503).send({ error: "accept-not-wired", missing: [...accept.missing] });
      // The wiring, read once. Its functions are called with the wiring as receiver.
      const wiring = accept;
      const seam: unknown = wiring.seam;
      const encodeFn: unknown = wiring.encodeDeal;
      const consumeFn: unknown = wiring.consumeReservation;
      if (typeof seam !== "object" || seam === null || typeof encodeFn !== "function" || typeof consumeFn !== "function") {
        throw new TypeError("agent-plans accept: malformed wiring");
      }
      const submission = req.body as ExternalPlanSubmission;
      // ONE clock reading per request. The seam, the consume and the presentation all use it; a clock
      // that cannot give a finite time fails closed.
      const nowFn: unknown = (seam as SeamDeps).now;
      const clock: unknown = typeof nowFn === "function" ? Reflect.apply(nowFn, seam, []) : undefined;
      if (typeof clock !== "number" || !Number.isFinite(clock) || clock < 0) return reply.status(500).send({ error: "clock-unavailable" });
      const now = Math.floor(clock);
      const asOf = new Date(now * 1000).toISOString();
      const kitBindings = deps.kitBindings;
      // The seam's own deps, each member read once. Every function is called on the original seam,
      // so methods that use private fields or a WeakMap keyed by the instance keep their receiver.
      // Objects (revalidation, policy, economics) retain their own receivers too.
      const s = seam as Record<keyof SeamDeps, unknown>;
      const onSeam = (f: unknown): unknown => (typeof f === "function" ? (...a: unknown[]) => Reflect.apply(f, seam, a) : f);
      const economics = s.economics;
      const seamAt = {
        revalidation: s.revalidation,
        resolveProgram: onSeam(s.resolveProgram),
        assertProgramForTier: onSeam(s.assertProgramForTier),
        evidenceFor: onSeam(s.evidenceFor),
        loadReservation: onSeam(s.loadReservation),
        policy: s.policy,
        now: () => now,
        ...(economics !== undefined ? { economics } : {}),
      } as SeamDeps;

      const ctx = { principal, tenantId: req.tenantId ?? null };
      // Kit state (publication, license, retirement and bindings) is read once, after the reservation and
      // the live capability and kernel rows for this request and immediately before the plan is judged,
      // so a retirement or withdrawal that lands while accept runs is seen. Accept never uses validate's
      // cache. Without a kit reader, the seam's own revalidation readers are used as they are.
      const result = typeof kitBindings === "function"
        ? await acceptExternalPlanReadingKitsLast(
            submission,
            ctx,
            seamAt,
            (digests, capabilityIds, options) => Reflect.apply(kitBindings, deps, [digests, capabilityIds, options]),
            { bindings: "read", log: req.log },
          )
        : acceptExternalPlan(submission, ctx, seamAt);
      if (!result.ok) {
        const shown = withoutExistenceOracle(result);
        return reply.status(refusalStatus(result)).send(
          jsonSafe({
            refusal: shown.refusal,
            verdicts: shown.verdicts,
            submissionDigest: shown.submissionDigest,
            presentation: presentPlan({ submission, outcome: shown, asOf }),
          }),
        );
      }

      // The edges exactly as the seam evaluated them: re-snapshot the body and match the seam's digest.
      const snap = snapshotSubmission(submission);
      if (snap === null || submissionDigest(snap) !== result.submissionDigest) return reply.status(500).send({ error: "submission-changed" });
      const deal = bindDeal(result.plan, snap.edges, (plan) => Reflect.apply(encodeFn, wiring, [plan]) as ReturnType<DealEncoder>);
      if (!deal.ok) {
        if (deal.reason === "too-many-units-for-deal") {
          return reply.status(422).send({ refusal: { stage: "deal", reason: deal.reason, units: deal.units }, submissionDigest: result.submissionDigest });
        }
        return reply.status(500).send({ error: "deal-binding-failed", reason: deal.reason, detail: deal.detail });
      }

      // The success body is built BEFORE the commit: it depends only on the seam's result, so a failure while
      // presenting or converting it happens while the reservation is still issued, and a retry works (astra,
      // round 1 of #391). Lost DELIVERY after the commit is not solved here; recovering the sealed deal is a
      // production gate (the sealed-deal read).
      const sealed = { reservationId: result.plan.reservationId, acceptedDealDigest: result.plan.acceptedDealDigest };
      const body = jsonSafe({
        plan: result.plan,
        dealBindings: deal.bindings,
        submissionDigest: result.submissionDigest,
        sealed,
        presentation: presentPlan({ submission, outcome: result, sealed, asOf }),
      });

      // R13: the acceptance itself. Only an explicit { ok: true } counts as consumed.
      const consumed: unknown = Reflect.apply(consumeFn, wiring, [result.plan.reservationId, principal, result.plan, now]);
      const c = (typeof consumed === "object" && consumed !== null ? consumed : {}) as { ok?: unknown; reason?: unknown };
      const ok = c.ok;
      if (ok !== true) {
        const why = c.reason;
        const reason = typeof why === "string" ? why : "unknown";
        // The existence oracle: someone else's reservation is answered exactly like a missing one.
        if (reason === "wrong-principal" || reason === "not-found") {
          return reply.status(404).send({ error: "reservation-conflict", reason: "not-found" });
        }
        // Only a documented conflict code reaches the client. Anything else is a store diagnostic: it is
        // logged and answered with a generic error, never forwarded (astra, round 1 of #391).
        if (!PUBLIC_CONSUME_REASONS.has(reason)) {
          req.log.error({ consumeReason: reason }, "agent-plans accept: unexpected consume refusal");
          return reply.status(500).send({ error: "internal-error" });
        }
        return reply.status(409).send({ error: "reservation-conflict", reason });
      }
      return reply.status(200).send(body);
    } catch (err) {
      req.log.error({ err }, "agent-plans accept: server fault");
      return reply.status(500).send({ error: "internal-error" });
    }
  });
}
