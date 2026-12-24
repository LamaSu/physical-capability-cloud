import { isFeatureEnabled } from "../services/feature-switches.js";
/**
 * Capability Request Routes — SQLite-backed
 *
 * High-level request decomposition system. Users submit natural language
 * requests that are automatically decomposed into a capability DAG with
 * dependencies, timelines, and budget allocation.
 *
 * POST /api/requests                          - submit + auto-decompose
 * GET  /api/requests                          - list (with status filter)
 * GET  /api/requests/:id                      - get with full DAG
 * POST /api/requests/:id/decompose            - re-trigger decomposition
 * POST /api/requests/:id/publish              - publish nodes as bounties
 * PUT  /api/requests/:id                      - update (title, budget, etc.)
 * DELETE /api/requests/:id                    - cancel request (soft-delete)
 * GET  /api/requests/:id/dag                  - get the DAG only
 * GET  /api/requests/:id/critical-path        - get critical path
 * POST /api/requests/:id/nodes/:nodeId/assign - assign operator to node
 * PUT  /api/requests/:id/nodes/:nodeId/status - update node status
 *
 * Persistence: backed by `capabilityRequests` table in @pcc/store. The
 * `compositionSignature` column is indexed so the demand-intel aggregator
 * can fold many envelopes that share the same composition shape efficiently.
 *
 * Demand capture: on each successful POST /api/requests, emits an
 * `intent.composite_request` analytics event for internal demand-intel
 * aggregation. Requester PII (email/wallet) is hashed before payload write.
 */

import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type {
  CapabilityRequest,
  CapabilityNode,
  RequestStatus,
  CapabilityNodeStatus,
  DemandEnvelope,
  IntentSource,
  DecompositionResult,
  AnalyticsEvent,
} from "@pcc/spec";
import { computeCompositionSignature, budgetToBand, commitmentReportForRequest, normalizeCapabilityNodeConventions } from "@pcc/spec";
import { decomposeRequest, decomposeDirectMatch } from "../services/request-decomposer.js";
import { matchListings, selectListingsForExactRequest, type RoutedListing } from "../services/request-matcher.js";
import { produceJobOffersForRequest } from "../services/job-offer-producer.js";
import { namesAdminOnlyRequestField, servedRequest } from "../services/request-public.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import {
  decomposeAgentic,
  createMatcher,
  createAnthropicDecomposer,
  type CapabilityLite,
  type DecomposerLLM,
} from "../services/agentic-decomposer.js";
import { getRepos, getStore } from "../db.js";
import { filterListedCapabilities } from "../facades/capability.facade.js";
import { getEventBus } from "../services/event-bus.js";
import {
  captureUnmetThenEmit,
  capturePrincipal,
  intentActor,
  isUnmetCaptureEnabled,
} from "../services/unmet-capture.js";
import { schema } from "@pcc/store";
import { shouldSeedDemoData } from "../config/seed-policy.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Bound parsed JSON before the selector copies or evaluates any request. */
function exactRequestTooLarge(request: unknown): boolean {
  if (request && typeof request === "object") {
    const fields = request as { predicates?: unknown; requiredEvidence?: unknown };
    // Inspect lengths directly, before walking either array.
    if (Array.isArray(fields.predicates) && fields.predicates.length > 32) return true;
    if (Array.isArray(fields.requiredEvidence) && fields.requiredEvidence.length > 16) return true;
  }
  const pending = [request];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string" && value.length > 256) return true;
    if (value && typeof value === "object") {
      for (const key of Object.keys(value)) {
        if (key.length > 256) return true;
        pending.push((value as Record<string, unknown>)[key]);
      }
    }
  }
  return false;
}

/**
 * Snapshot the live capability-registry `type` column. Used by
 * decomposeRequest() to bias template selection toward kernels that are
 * actually registered RIGHT NOW (the B1 fix from 2026-06-17). Returns
 * an empty array if the repo is unavailable -- decomposeRequest() then
 * falls back to its hardcoded vocabulary safely.
 */
export function liveCapabilityTypes(): string[] {
  try {
    const repos = getRepos();
    const all = filterListedCapabilities(repos.capabilities.findAll());
    return [...new Set(all.map((c) => c.type))];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Agentic decompose wiring — LLM planner + semantic capability matcher.
// Composition-keystone fix per coord bulletin 223 / inbox lane 133.
//
// Off-by-default via PCC_AGENTIC_DECOMPOSE_DISABLED=1. When on, the LLM
// (Anthropic) plans steps from natural language, and each step is matched to
// a registered capability. Legacy template decomposer stays available as a
// fallback for cold-start / when neither LLM nor match grounded the plan.
// ---------------------------------------------------------------------------

let _llmClient: DecomposerLLM | null | undefined; // undefined = never resolved

/** Test hook — override the LLM planner used by agentic decompose. */
export function _setLLMClientForTests(client: DecomposerLLM | null | undefined): void {
  _llmClient = client;
}

async function resolveLLMClient(): Promise<DecomposerLLM | null> {
  if (_llmClient !== undefined) return _llmClient ?? null;
  const created = await createAnthropicDecomposer().catch(() => undefined);
  _llmClient = created ?? null;
  return _llmClient;
}

function agenticEnabled(): boolean {
  // Explicit flags win.
  if (process.env.PCC_AGENTIC_DECOMPOSE_DISABLED === "1") return false;
  if (process.env.PCC_AGENTIC_DECOMPOSE_ENABLED === "1") return true;
  // Auto-on when an LLM key is available OR a test hook was installed.
  return _llmClient !== undefined || !!process.env.ANTHROPIC_API_KEY;
}

/**
 * Build CapabilityLite candidates for the matcher from the live registry.
 * Returns [] if the repo is unreachable — the caller falls back to templates.
 */
export function loadCapabilityCandidates(): CapabilityLite[] {
  try {
    const rows = filterListedCapabilities(getRepos().capabilities.findAll());
    return rows.map<CapabilityLite>((r) => ({
      id: r.id,
      type: r.type,
      name: r.name,
      description: (r.description as string | undefined) ?? undefined,
      kernelId: r.kernelId,
      tags: (r.tags as string[] | undefined) ?? undefined,
      materials: r.materials ?? undefined,
      pricing: r.pricing
        ? {
            currency: r.pricing.currency,
            baseCost: r.pricing.baseCost,
            minimum: r.pricing.minimum,
          }
        : undefined,
      assuranceTiers: r.assuranceTiers,
    }));
  } catch {
    return [];
  }
}

/**
 * Run agentic decompose against the current registry. Returns null when
 * the feature is off — caller falls back to `decomposeRequest`.
 */
async function tryAgenticDecompose(
  request: CapabilityRequest,
): Promise<DecompositionResult | null> {
  if (!isFeatureEnabled("request_planner")) return null;
  if (!agenticEnabled()) return null;
  const matcher = createMatcher(loadCapabilityCandidates);
  const llm = await resolveLLMClient();
  const legacyFallback = (r: CapabilityRequest): DecompositionResult =>
    decomposeRequest(r, { availableTypes: liveCapabilityTypes() });
  try {
    return await decomposeAgentic(request, { llm, matcher, legacyFallback });
  } catch {
    return null;
  }
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Row -> CapabilityRequest. The DB row's numeric fields come back as numbers
 * already (better-sqlite3); JSON columns are deserialized by drizzle.
 */
function rowToRequest(row: Record<string, unknown>): CapabilityRequest {
  return {
    id: row.id as string,
    title: row.title as string,
    description: row.description as string,
    requesterEmail: (row.requesterEmail as string | null) ?? undefined,
    requesterWallet: (row.requesterWallet as string | null) ?? undefined,
    budget: row.budget as number,
    currency: row.currency as string,
    deadline: row.deadline as string,
    urgency: row.urgency as CapabilityRequest["urgency"],
    status: row.status as RequestStatus,
    capabilityDag: (row.capabilityDag as CapabilityNode[]) ?? [],
    totalEstimatedCost: row.totalEstimatedCost as number,
    totalEstimatedHours: row.totalEstimatedHours as number,
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
  };
}

/** Compute composition signature from a request's DAG */
function signatureFromDag(dag: CapabilityNode[]): string {
  const capabilityTypes = dag.map((n) => n.capabilityType);
  const edges: Array<{ from: string; to: string }> = [];
  for (const node of dag) {
    for (const dep of node.dependencies) {
      edges.push({ from: dep, to: node.id });
    }
  }
  return computeCompositionSignature(capabilityTypes, edges);
}

/** Build a DemandEnvelope from a fully-decomposed CapabilityRequest */
function buildEnvelopeFromRequest(
  request: CapabilityRequest,
  source: IntentSource,
): DemandEnvelope {
  const capabilityTypes = request.capabilityDag.map((n) => n.capabilityType);
  const edges: Array<{ from: string; to: string }> = [];
  for (const node of request.capabilityDag) {
    for (const dep of node.dependencies) {
      edges.push({ from: dep, to: node.id });
    }
  }
  const signature = computeCompositionSignature(capabilityTypes, edges);

  const requesterRaw = request.requesterEmail ?? request.requesterWallet;
  const requesterIdHash = requesterRaw ? sha256Hex(requesterRaw) : undefined;

  // Summary: title + 1st line of description, trim to 200 chars
  const summary = `${request.title}: ${request.description}`
    .replace(/\s+/g, " ")
    .slice(0, 200);

  return {
    id: `intent-${request.id}`,
    source,
    compositionSignature: signature,
    capabilityTypes,
    summary,
    budgetBand: budgetToBand(request.budget),
    urgencyBand: request.urgency,
    requesterIdHash,
    createdAt: request.createdAt,
  };
}

function emitIntent(envelope: DemandEnvelope, actor: string, actorType: AnalyticsEvent["actorType"]) {
  try {
    getEventBus().publish({
      eventType:
        envelope.source === "requests_api"
          ? "intent.composite_request"
          : envelope.source === "negotiate_api"
          ? "intent.atomic_session"
          : "intent.synthetic_query",
      category: "intent",
      actorId: actor,
      actorType,
      resourceType: "intent",
      resourceId: envelope.id,
      payload: envelope as unknown as Record<string, unknown>,
    });
  } catch {
    // Event-bus failures must NEVER break the original request. Telemetry is
    // best-effort; demand-intel can replay from analytics_events as needed.
  }
}

// ---------------------------------------------------------------------------
// Seed — moltpod example, persisted via the repo
// ---------------------------------------------------------------------------

const SEED_ID = "req-moltpod-001";

function seedRequests(): void {
  const repos = getRepos();
  if (repos.requests.findById(SEED_ID)) return;

  const now = new Date().toISOString();
  const seed: CapabilityRequest = {
    id: SEED_ID,
    title: "Cute Animatronic Plush Desk Robot",
    description:
      "Design and build a friendly animatronic plush desk robot for moltpod (team@moltpod.com). Cute, interactive, head movement + arm wave + idle breathing animations. Needs to be a plush/soft exterior with internal servo mechanism. Rush: needed by end of day.",
    requesterEmail: "team@moltpod.com",
    budget: 2500,
    currency: "USDC",
    deadline: "2026-03-31T23:59:59Z",
    urgency: "emergency",
    status: "decomposing",
    capabilityDag: [],
    totalEstimatedCost: 0,
    totalEstimatedHours: 0,
    createdAt: now,
    updatedAt: now,
  };

  const result = decomposeRequest(seed);
  seed.capabilityDag = result.nodes;
  seed.totalEstimatedCost = result.totalEstimatedCost;
  seed.totalEstimatedHours = result.totalEstimatedHours;
  seed.status = "published";

  const signature = signatureFromDag(seed.capabilityDag);

  repos.requests.insert({
    id: seed.id,
    title: seed.title,
    description: seed.description,
    requesterEmail: seed.requesterEmail ?? null,
    requesterWallet: seed.requesterWallet ?? null,
    budget: seed.budget,
    currency: seed.currency,
    deadline: seed.deadline,
    urgency: seed.urgency,
    status: seed.status,
    capabilityDag: seed.capabilityDag,
    totalEstimatedCost: seed.totalEstimatedCost,
    totalEstimatedHours: seed.totalEstimatedHours,
    compositionSignature: signature,
    createdAt: seed.createdAt,
    updatedAt: seed.updatedAt,
  });
}

/**
 * Reset the requests store for tests. Wipes all rows and re-seeds the
 * moltpod example. Idempotent.
 */
export function resetRequestsStore(): void {
  const store = getStore();
  (store.db as any).delete(schema.capabilityRequests).run();
  seedRequests();
}

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

export async function requestRoutes(app: FastifyInstance) {
  // Preserve this demo's existing always-on default; explicit false opts out.
  try {
    if (shouldSeedDemoData(process.env.PCC_SEED_DATA, process.env.NODE_ENV, true)) {
      seedRequests();
    }
  } catch (err) {
    // If repos aren't initialized yet in some test paths, skip silently.
    // The route handlers will fail loudly if the DB is truly missing.
    app.log?.warn?.({ err }, "[requests] seed deferred");
  }

  // ── POST /api/requests ────────────────────────────────────────────
  // Submit a new request and auto-decompose it
  app.post("/api/requests", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<CapabilityRequest> & {
      /** When set, route the request directly to a registered listing of this
       *  capability type (ad-hoc or built-in) instead of NL template decomposition. */
      capabilityType?: string;
      /** Pin the direct match to a specific capability row. */
      capabilityId?: string;
      /** Constrain the direct match to a specific kernel. */
      kernelId?: string;
      /** Units to order (direct-match pricing = basePrice * quantity). */
      quantity?: number;
      /** Exact buyer request (same shape /api/requests/match accepts). When
       *  present, the order goes only to the one listing meeting every requirement. */
      request?: unknown;
    };

    if (!body.title || !body.description) {
      return reply.status(400).send({
        error: "bad_request",
        message: "title and description are required",
      });
    }

    if (body.budget !== undefined && body.budget <= 0) {
      return reply.status(400).send({
        error: "bad_request",
        message: "budget must be a positive number",
      });
    }

    // Exact buyer request: select the one listing that meets every requirement
    // before anything is stored, produced or emitted. The system never picks
    // among several eligible sellers; the buyer pins capabilityId instead.
    let exactListing: RoutedListing | undefined;
    let exactSelection: Record<string, unknown> | undefined;
    if (Object.hasOwn(body, "request")) {
      for (const field of ["capabilityType", "capabilityId", "kernelId"] as const) {
        if (Object.hasOwn(body, field) && (typeof body[field] !== "string" || body[field]!.length > 256)) {
          return reply.status(400).send({
            error: "bad_request",
            message: `${field} must be a string of at most 256 characters`,
          });
        }
      }
      if (!body.capabilityType) {
        // The composite path would drop the exact requirements.
        return reply.status(400).send({ error: "bad_request", message: "capabilityType is required" });
      }
      if (exactRequestTooLarge(body.request)) {
        return reply.status(400).send({ error: "request_too_large" });
      }
      const selection = selectListingsForExactRequest(body.capabilityType, body.request, {
        capabilityId: body.capabilityId,
        kernelId: body.kernelId,
      });
      if ("error" in selection) {
        const status = selection.error === "listing_store_unavailable" ? 503
          : selection.error === "no_matching_listing" ? 404 : 400;
        return reply.status(status).send(selection);
      }
      const { request: exactRequest, asOf, scope, eligible, unresolved, excludedCount } = selection;
      if (eligible.length === 0) {
        return reply.status(404).send({
          error: "no_matching_listing", request: exactRequest, asOf, scope, eligible: [], unresolved, excludedCount,
        });
      }
      if (eligible.length > 1) {
        return reply.status(409).send({
          error: "listing_choice_required", request: exactRequest, asOf, scope, eligible, unresolved, excludedCount,
        });
      }
      const chosen = eligible[0]!;
      const pinned = matchListings(body.capabilityType, { capabilityId: chosen.offerId, kernelId: body.kernelId });
      if (pinned.matches.length === 0) {
        return reply.status(409).send({ error: "listing_changed" });
      }
      exactListing = pinned.matches[0];
      exactSelection = { request: exactRequest, asOf, scope, offerId: chosen.offerId, results: chosen.results };
    }

    const now = new Date().toISOString();
    const request: CapabilityRequest = {
      id: newId("req"),
      title: body.title,
      description: body.description,
      requesterEmail: body.requesterEmail,
      requesterWallet: body.requesterWallet,
      budget: body.budget ?? 1000,
      currency: body.currency ?? "USDC",
      deadline: body.deadline ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      urgency: body.urgency ?? "standard",
      status: "decomposing",
      capabilityDag: [],
      totalEstimatedCost: 0,
      totalEstimatedHours: 0,
      createdAt: now,
      updatedAt: now,
    };

    // Routing decision: if the buyer named a capability type, route the request
    // straight to a matching registered listing (keyed off the capability's own
    // type + pricing model — ad-hoc types match exactly like built-in ones).
    // Otherwise fall back to natural-language composite decomposition with
    // live-vocab-aware DAG construction (B1 fix from 2026-06-17 — see romeo's
    // food_delivery template).
    let result: DecompositionResult;
    let publishNow = true;
    if (exactListing) {
      result = decomposeDirectMatch(request, exactListing, body.quantity);
    } else if (body.capabilityType) {
      const match = matchListings(body.capabilityType, {
        capabilityId: body.capabilityId,
        kernelId: body.kernelId,
      });
      if (match.matches.length === 0) {
        return reply.status(404).send({
          error: "no_matching_listing",
          message:
            match.reason ??
            `No registered listing offers capability type "${body.capabilityType}"`,
        });
      }
      result = decomposeDirectMatch(request, match.matches[0], body.quantity);
    } else {
      // Composite path: try agentic (LLM + semantic matcher) first, else
      // fall through to the legacy live-vocab-aware template decomposer.
      // Composite decomposes NEVER auto-publish — buyer explicitly publishes
      // after reviewing the DAG. This is the composition-keystone fix per
      // coord bulletin 223 / inbox lane 133.
      const agentic = await tryAgenticDecompose(request);
      result =
        agentic ??
        decomposeRequest(request, { availableTypes: liveCapabilityTypes() });
      publishNow = false;
    }


    request.capabilityDag = result.nodes;
    request.totalEstimatedCost = result.totalEstimatedCost;
    request.totalEstimatedHours = result.totalEstimatedHours;
    request.status = publishNow ? "published" : "decomposed";
    if (result.derivedBudget !== undefined && result.derivedBudget > 0) {
      request.budget = result.derivedBudget;
    }

    const signature = signatureFromDag(request.capabilityDag);

    const repos = getRepos();
    repos.requests.insert({
      id: request.id,
      title: request.title,
      description: request.description,
      requesterEmail: request.requesterEmail ?? null,
      requesterWallet: request.requesterWallet ?? null,
      budget: request.budget,
      currency: request.currency,
      deadline: request.deadline,
      urgency: request.urgency,
      status: request.status,
      capabilityDag: request.capabilityDag,
      totalEstimatedCost: request.totalEstimatedCost,
      totalEstimatedHours: request.totalEstimatedHours,
      compositionSignature: signature,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
    });

    // ── Demand-intel capture point A — composite request ───────────
    // With PCC_UNMET_CAPTURE_ENABLED (R44 D2) the server records which types
    // no live supply serves, off the response path, and the authenticated
    // principal instead of the body-supplied requester. Off: unchanged.
    const envelope = buildEnvelopeFromRequest(request, "requests_api");
    const actor = intentActor(capturePrincipal(req), {
      actorId: request.requesterEmail ?? request.requesterWallet ?? "anonymous",
      actorType: "requestor",
    });
    if (isUnmetCaptureEnabled()) {
      void captureUnmetThenEmit(envelope, (env) => emitIntent(env, actor.actorId, actor.actorType));
    } else {
      emitIntent(envelope, actor.actorId, actor.actorType);
    }

    // ── Bridge (coord #1276) ────────────────────────────────────────
    // Direct-match requests publish immediately: the buyer already named an
    // exact capabilityType/listing, so there is no separate review step and
    // the node is matched by construction. Composite (NL) requests stay
    // status="decomposed" and only produce job-offers at explicit /publish
    // (composition 8a0f4de0's #1289 mapping — buyer consents before offers
    // go live).
    const jobOffers = publishNow ? await produceJobOffersForRequest(request) : undefined;

    return reply.status(201).send(
      exactSelection
        ? { request, decomposition: result, jobOffers, exactSelection }
        : { request, decomposition: result, jobOffers },
    );
  });

  // ── POST /api/requests/match ──────────────────────────────────────
  // Resolve a buyer's capability-type request to the operator listings that can
  // fulfil it — WITHOUT creating a request. This is the routing primitive behind
  // POST /api/requests's direct-match path: it keys off the capability's own type
  // + pricing model, so ad-hoc types (rideshare-driver, wood-fired-pizza) resolve
  // to their listing exactly like built-in ones. Lets an agent confirm an operator
  // is reachable (and at what price) before committing to an order.
  app.post("/api/requests/match", { bodyLimit: 16384 }, async (req, reply) => {
    const body = (req.body ?? {}) as {
      capabilityType?: string;
      capabilityId?: string;
      kernelId?: string;
      request?: unknown;
    };

    if (Object.hasOwn(body, "request")) {
      for (const field of ["capabilityType", "capabilityId", "kernelId"] as const) {
        if (Object.hasOwn(body, field) && (typeof body[field] !== "string" || body[field]!.length > 256)) {
          return reply.status(400).send({
            error: "bad_request",
            message: `${field} must be a string of at most 256 characters`,
          });
        }
      }
      if (!body.capabilityType) {
        return reply.status(400).send({ error: "bad_request", message: "capabilityType is required" });
      }
      if (exactRequestTooLarge(body.request)) {
        return reply.status(400).send({ error: "request_too_large" });
      }
      const selection = selectListingsForExactRequest(body.capabilityType, body.request, {
        capabilityId: body.capabilityId,
        kernelId: body.kernelId,
      });
      if ("error" in selection) {
        const status = selection.error === "listing_store_unavailable" ? 503
          : selection.error === "no_matching_listing" ? 404 : 400;
        return reply.status(status).send(selection);
      }
      return selection;
    }

    if (!body.capabilityType) {
      return reply.status(400).send({
        error: "bad_request",
        message: "capabilityType is required",
      });
    }

    const match = matchListings(body.capabilityType, {
      capabilityId: body.capabilityId,
      kernelId: body.kernelId,
    });

    if (match.matches.length === 0) {
      return reply.status(404).send({
        error: "no_matching_listing",
        message: match.reason,
        matches: [],
        count: 0,
      });
    }

    return { matches: match.matches, count: match.matches.length };
  });

  // ── GET /api/requests ─────────────────────────────────────────────
  app.get("/api/requests", async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q.requesterEmail !== undefined && !isAdminCaller(req)) {
      return reply.status(403).send({ error: "forbidden", reason: "requester_filter_admin_only" });
    }
    const repos = getRepos();
    const rows = repos.requests.findAll({
      status: q.status,
      urgency: q.urgency,
      requesterEmail: q.requesterEmail,
    });
    const results = rows.map((row) => servedRequest(req, rowToRequest(row)));
    return { requests: results, count: results.length };
  });

  // ── GET /api/requests/:id ─────────────────────────────────────────
  app.get<{ Params: { id: string } }>("/api/requests/:id", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    return { request: servedRequest(req, rowToRequest(row)) };
  });

  // ── POST /api/requests/:id/decompose ──────────────────────────────
  app.post<{ Params: { id: string } }>("/api/requests/:id/decompose", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    const request = rowToRequest(row);

    if (request.status === "cancelled") {
      return reply.status(409).send({ error: "conflict", message: "Cannot decompose a cancelled request" });
    }

    request.status = "decomposing";
    request.updatedAt = new Date().toISOString();

    // Try agentic (LLM + semantic match) first; fall through to template.
    // Composition-keystone fix: NEVER auto-publish here; leave the request in
    // status="decomposed" for the buyer to review + explicit publish.
    const agentic = await tryAgenticDecompose(request);
    const result =
      agentic ??
      decomposeRequest(request, { availableTypes: liveCapabilityTypes() });
    request.capabilityDag = result.nodes;
    request.totalEstimatedCost = result.totalEstimatedCost;
    request.totalEstimatedHours = result.totalEstimatedHours;
    request.status = "decomposed";
    if (result.derivedBudget !== undefined && result.derivedBudget > 0) {
      request.budget = result.derivedBudget;
    }
    request.updatedAt = new Date().toISOString();

    const signature = signatureFromDag(request.capabilityDag);
    repos.requests.update(request.id, {
      status: request.status,
      capabilityDag: request.capabilityDag,
      totalEstimatedCost: request.totalEstimatedCost,
      totalEstimatedHours: request.totalEstimatedHours,
      budget: request.budget,
      compositionSignature: signature,
      updatedAt: request.updatedAt,
    });

    return { request: servedRequest(req, request), decomposition: result };
  });

  // ── POST /api/requests/:id/publish ───────────────────────────────
  app.post<{ Params: { id: string } }>("/api/requests/:id/publish", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    const request = rowToRequest(row);

    if (request.status === "cancelled") {
      return reply.status(409).send({ error: "conflict", message: "Cannot publish a cancelled request" });
    }

    if (request.capabilityDag.length === 0) {
      return reply.status(409).send({
        error: "conflict",
        message: "Request has no decomposed nodes. Run /decompose first.",
      });
    }

    const now = new Date().toISOString();
    const publishedBounties: Array<{ nodeId: string; bountyId: string }> = [];

    for (const node of request.capabilityDag) {
      if (node.status === "pending") {
        const bountyId = newId("bounty");
        node.bountyId = bountyId;
        node.status = "bidding";
        publishedBounties.push({ nodeId: node.id, bountyId });
      }
    }

    request.status = "in_progress";
    request.updatedAt = now;

    repos.requests.update(request.id, {
      status: request.status,
      capabilityDag: request.capabilityDag,
      updatedAt: now,
    });

    // ── Bridge (coord #1276) ────────────────────────────────────────
    // Matched nodes become claimable job-offers here — this IS the
    // buyer-consent step composition 8a0f4de0's #1289 mapping asked for.
    // Unmatched nodes are untouched (fail-closed, per #1289) — they already
    // got a bounty above via the existing, unchanged loop.
    const jobOffers = await produceJobOffersForRequest(request);

    return {
      request: servedRequest(req, request),
      publishedBounties,
      publishedCount: publishedBounties.length,
      jobOffers,
    };
  });

  // ── PUT /api/requests/:id ─────────────────────────────────────────
  app.put<{ Params: { id: string } }>("/api/requests/:id", async (req, reply) => {
    if (namesAdminOnlyRequestField(req.body) && !isAdminCaller(req)) {
      return reply.status(403).send({ error: "forbidden", reason: "requester_fields_admin_only" });
    }
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    const request = rowToRequest(row);

    if (request.status === "cancelled") {
      return reply.status(409).send({ error: "conflict", message: "Cannot update a cancelled request" });
    }

    const body = (req.body ?? {}) as Partial<CapabilityRequest>;
    const updates: Record<string, unknown> = {};
    const allowed: Array<keyof CapabilityRequest> = [
      "title", "description", "budget", "deadline", "urgency",
      "requesterEmail", "requesterWallet", "currency",
    ];
    for (const key of allowed) {
      if (body[key] !== undefined) {
        // drizzle column names match camelCase via $type, so direct map works
        updates[key] = body[key];
      }
    }

    const updatedAt = new Date().toISOString();
    updates.updatedAt = updatedAt;
    repos.requests.update(request.id, updates);

    const refreshed = repos.requests.findById(request.id);
    return { request: servedRequest(req, refreshed ? rowToRequest(refreshed) : request) };
  });

  // ── DELETE /api/requests/:id ──────────────────────────────────────
  app.delete<{ Params: { id: string } }>("/api/requests/:id", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    repos.requests.softDelete(req.params.id);
    return { deleted: true, id: req.params.id };
  });

  // ── GET /api/requests/:id/dag ─────────────────────────────────────
  app.get<{ Params: { id: string } }>("/api/requests/:id/dag", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    const request = rowToRequest(row);
    const nodes = request.capabilityDag;
    const edges = nodes.flatMap((n) => n.dependencies.map((dep) => ({ from: dep, to: n.id })));
    return {
      requestId: request.id,
      nodes,
      edges,
      nodeCount: nodes.length,
      edgeCount: edges.length,
    };
  });

  // ── GET /api/requests/:id/commitment ─────────────────────────────
  // Composition's trust surface (lane 8a0f4de0): what the buyer AGREED (capabilityContractRoot,
  // provider-agnostic) and what the fleet AGREED for this run (compositionRoot, provider-bound),
  // recomputed from the STORED DAG — never from client input. Fail-closed: a partially matched plan
  // reports its unmatched nodes, and a fully matched plan whose nodes carry no matchedCapabilityDigest
  // reports `blockedOn` — a root is never fabricated. `legacyCompositionSignature` is the pre-existing
  // shape key (types + edges, sha256) returned alongside for comparison; the contract root supersets it.
  // Anyone can recompute: GET /api/requests/:id/dag -> matchedDagFromCapabilityNodes ->
  // deriveCompositionCommitment (@pcc/spec), and check the conformance corpus in
  // packages/spec/src/csd/composition-commitment.vectors.json.
  app.get<{ Params: { id: string } }>("/api/requests/:id/commitment", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    const request = rowToRequest(row);
    // Both matched conventions, ONE normalization (#1827 Finding B): direct-match/routed nodes
    // (bare capabilityId/kernelId, no matchStatus) previously read as UNMATCHED here while the
    // job-offer producer normalized them privately — so this endpoint refused to reproduce the
    // very roots those offers stamp. Same shared @pcc/spec normalize on both paths closes that.
    const report = commitmentReportForRequest(request.id, normalizeCapabilityNodeConventions(request.capabilityDag), {
      currency: request.currency,
      goal: request.title,
    });
    const body = {
      ...report,
      // Provenance (gateway #1472 condition 2): this is a LIVE recompute from the stored request row,
      // not a cached claim. `as_of` is the recompute time; `source` names what was recomputed from.
      as_of: new Date().toISOString(),
      source: { kind: "stored-request-dag", requestId: request.id, requestUpdatedAt: request.updatedAt, requestStatus: request.status },
      legacyCompositionSignature: signatureFromDag(request.capabilityDag),
      verify: {
        recompute: "GET /api/requests/:id/dag -> normalizeCapabilityNodeConventions -> matchedDagFromCapabilityNodes -> deriveCompositionCommitment (@pcc/spec)",
        corpus: "packages/spec/src/csd/composition-commitment.vectors.json",
      },
    };
    // Fail CLOSED at the HTTP layer too (gateway #1472 condition 1): an uncommittable plan is 422 with the
    // reason and the node ids — never a 200 carrying a null or placeholder root.
    if (!report.commitment.committable) {
      return reply.status(422).send({ error: "uncommittable", ...body });
    }
    return body;
  });

  // ── GET /api/requests/:id/critical-path ──────────────────────────
  app.get<{ Params: { id: string } }>("/api/requests/:id/critical-path", async (req, reply) => {
    const repos = getRepos();
    const row = repos.requests.findById(req.params.id);
    if (!row) {
      return reply.status(404).send({ error: "request_not_found" });
    }
    const request = rowToRequest(row);

    if (request.capabilityDag.length === 0) {
      return { requestId: request.id, criticalPath: [], totalHours: 0 };
    }

    const result = decomposeRequest(request, { availableTypes: liveCapabilityTypes() });
    const criticalNodes = result.criticalPath
      .map((id) => request.capabilityDag.find((n) => n.id === id))
      .filter(Boolean) as CapabilityNode[];

    const totalHours = criticalNodes.reduce((sum, n) => sum + n.estimatedHours, 0);

    return {
      requestId: request.id,
      criticalPath: result.criticalPath,
      criticalNodes,
      totalHours,
    };
  });

  // ── POST /api/requests/:id/nodes/:nodeId/assign ───────────────────
  app.post<{ Params: { id: string; nodeId: string } }>(
    "/api/requests/:id/nodes/:nodeId/assign",
    async (req, reply) => {
      const repos = getRepos();
      const row = repos.requests.findById(req.params.id);
      if (!row) {
        return reply.status(404).send({ error: "request_not_found" });
      }
      const request = rowToRequest(row);

      const node = request.capabilityDag.find((n) => n.id === req.params.nodeId);
      if (!node) {
        return reply.status(404).send({ error: "node_not_found" });
      }

      const callerId = (req as any).operatorId ?? (req as any).userId;
      if (!callerId) {
        return reply.status(401).send({ error: "authentication_required" });
      }

      const { checkCallerRate, isBrokerOperator } = await import("../middleware/security-hardening.js");
      if (!checkCallerRate(callerId, "request_assign", 30, 60_000)) {
        return reply.status(429).send({ error: "rate_limited", message: "Too many node assignments" });
      }

      const body = (req.body ?? {}) as { operatorId?: string };
      let targetOperator: string;

      if (body.operatorId && body.operatorId !== callerId) {
        if (!isBrokerOperator(callerId)) {
          return reply.status(403).send({
            error: "forbidden",
            message: "Only broker operators can assign nodes to other operators. " +
                     "Set BROKER_OPERATORS env var to allowlist callers.",
          });
        }
        if (typeof body.operatorId !== "string") {
          return reply.status(400).send({ error: "invalid_type", message: "operatorId must be a string" });
        }
        targetOperator = body.operatorId;
      } else {
        targetOperator = callerId;
      }

      node.assignedOperator = targetOperator;
      node.status = "assigned";

      try {
        const { auditService } = await import("../services/audit-service.js");
        auditService.log({
          eventType: "request.node.assigned",
          actor: callerId,
          resourceType: "request_node",
          resourceId: node.id,
          action: "assign",
          metadata: { requestId: request.id, targetOperator, broker: callerId !== targetOperator },
          ip: req.ip,
        });
      } catch { /* non-fatal */ }

      const updatedAt = new Date().toISOString();
      repos.requests.update(request.id, {
        capabilityDag: request.capabilityDag,
        updatedAt,
      });

      return { node, requestId: request.id };
    },
  );

  // ── PUT /api/requests/:id/nodes/:nodeId/status ────────────────────
  app.put<{ Params: { id: string; nodeId: string } }>(
    "/api/requests/:id/nodes/:nodeId/status",
    async (req, reply) => {
      const callerId = (req as any).operatorId ?? (req as any).userId;
      if (!callerId) {
        return reply.status(401).send({ error: "authentication_required" });
      }

      const repos = getRepos();
      const row = repos.requests.findById(req.params.id);
      if (!row) {
        return reply.status(404).send({ error: "request_not_found" });
      }
      const request = rowToRequest(row);

      const node = request.capabilityDag.find((n) => n.id === req.params.nodeId);
      if (!node) {
        return reply.status(404).send({ error: "node_not_found" });
      }

      const { isBrokerOperator } = await import("../middleware/security-hardening.js");
      if (node.assignedOperator && node.assignedOperator !== callerId && !isBrokerOperator(callerId)) {
        return reply.status(403).send({
          error: "forbidden",
          message: "Only the assigned operator can update this node's status",
        });
      }

      const body = (req.body ?? {}) as { status?: CapabilityNodeStatus };
      const validStatuses: CapabilityNodeStatus[] = [
        "pending", "bidding", "assigned", "in_progress", "completed", "failed",
      ];

      if (!body.status || !validStatuses.includes(body.status)) {
        return reply.status(400).send({
          error: "bad_request",
          message: `status must be one of: ${validStatuses.join(", ")}`,
        });
      }

      node.status = body.status;

      // Cascade: if all nodes completed, mark request completed
      let newStatus: RequestStatus = request.status;
      if (request.capabilityDag.every((n) => n.status === "completed")) {
        newStatus = "completed";
      }

      const updatedAt = new Date().toISOString();
      repos.requests.update(request.id, {
        status: newStatus,
        capabilityDag: request.capabilityDag,
        updatedAt,
      });

      return { node, requestId: request.id };
    },
  );
}
