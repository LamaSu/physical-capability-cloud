/**
 * CSD Registry API routes.
 *
 * GET    /api/csd               — list all registered CSDs
 * GET    /api/csd/:url          — get a specific CSD by URI (url-encoded)
 * POST   /api/csd               — register a new CSD
 * POST   /api/csd/resolve       — resolve a CSD with inheritance
 * POST   /api/csd/validate      — validate a CSD
 * DELETE /api/csd/:url          — retire a CSD (sets status to "retired")
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { loadBuiltinCsds, CsdRegistry, CsdSchema, dashboardV1Csd, buildContractRegistrySnapshot, computeContractDigest, type CSD, type CsdUsageRepository } from "@pcc/spec";
import { getRepos } from "../db.js";
import { gateCaller } from "../auth/ws-principal.js";
import { isAdminCaller } from "../auth/admin-caller.js";

// Module-level registry instance — initialized once at startup
let _registry: CsdRegistry | null = null;
/** URLs present when the registry was built: compiled in, never replaced or retired over HTTP. */
let _builtinUrls = new Set<string>();
/** url -> the principal that registered it over HTTP (in memory, like the registry itself). */
const _publishers = new Map<string, string>();

const CSD_AUTH_REQUIRED = {
  error: "authentication_required",
  message: "Registering or retiring a capability definition needs an API key or a signed-in wallet.",
} as const;
const CSD_BUILTIN = {
  error: "csd_builtin",
  message: "This capability definition is built in; it can't be replaced or retired.",
} as const;
const CSD_URL_TAKEN = {
  error: "csd_url_taken",
  message: "This capability definition URL is registered by another publisher.",
} as const;

/** Who may write: the administrator, or the caller's proven principal. */
function csdWriter(req: FastifyRequest): { admin: boolean; principal: string | null } {
  return { admin: isAdminCaller(req), principal: gateCaller(req)?.principal ?? null };
}

/**
 * Null when the registry with `candidate` in place of its URL still projects into the public
 * registry snapshot (GET /api/compose/registry-snapshot); otherwise the reason it would not.
 */
let _writeChain: Promise<unknown> = Promise.resolve();
/** Runs `task` after every earlier write has finished; a failed task doesn't stop the next. */
function serialWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = _writeChain.then(task, task);
  _writeChain = run.catch(() => undefined);
  return run;
}

async function snapshotBreakage(registry: CsdRegistry, candidate: CSD): Promise<string | null> {
  const trial = new CsdRegistry();
  for (const c of registry.list()) if (c.url !== candidate.url) trial.register(c);
  trial.register(candidate);
  try {
    await buildContractRegistrySnapshot(trial);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Get (or lazily initialize) the shared CSD registry.
 * Pre-loaded with all 5 built-in CSDs.
 *
 * Usage attribution storage: in-memory by default; SQLite-backed when
 * PCC_CSD_PERSIST=true (counters survive gateway restart). The fast
 * in-memory path remains the default so the suggest-templates tests
 * stay cheap and unrelated routes don't pay a SQLite cost they don't need.
 */
export function getCsdRegistry(): CsdRegistry {
  if (!_registry) {
    let usageRepo: CsdUsageRepository | undefined;
    if (process.env.PCC_CSD_PERSIST === "true") {
      try {
        // getRepos() throws if the store isn't initialized yet (boot-order
        // safety). Fall back to in-memory so tests/CLIs that don't initStore()
        // still work — log a warning to make the demotion visible.
        usageRepo = getRepos().csdUsage;
      } catch (err) {
        console.warn(
          `[csd] PCC_CSD_PERSIST=true but store not ready — falling back to in-memory usage:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    _registry = loadBuiltinCsds(usageRepo);
    // On-Ramp: register the compiled-in dashboard-manifest CSD
    // (pcc://artifacts/dashboard/v1) so the type is discoverable via /api/csd.
    // Durable (compiled-in constant), unlike a runtime registration (G5). Kept
    // out of the shared loadBuiltinCsds() so its builtin-count unit tests stay
    // green. Best-effort — a validation failure must never break the registry.
    try {
      _registry.register(dashboardV1Csd);
    } catch (err) {
      console.warn(
        "[csd] dashboard-v1 builtin registration failed (best-effort):",
        err instanceof Error ? err.message : err,
      );
    }
    _builtinUrls = new Set(_registry.list().map((c) => c.url));
    _publishers.clear();
  }
  return _registry;
}

/** Reset the registry (used in tests). */
export function resetCsdRegistry(): void {
  _registry = null;
  _builtinUrls = new Set();
  _publishers.clear();
}

export async function csdRoutes(app: FastifyInstance) {
  // ── GET /api/csd ────────────────────────────────────────────────
  // List all registered CSDs with optional filtering.
  // Query: ?kind=base|profile|extension|workflow  &status=active|draft|retired
  app.get<{
    Querystring: { kind?: string; status?: string };
  }>("/api/csd", async (req) => {
    const registry = getCsdRegistry();
    let csds = registry.list();

    const { kind, status } = req.query;
    if (kind) {
      csds = csds.filter((c) => c.kind === kind);
    }
    if (status) {
      csds = csds.filter((c) => c.status === status);
    }

    return { csds };
  });

  // ── GET /api/csd/suggest ────────────────────────────────────────
  // Bidirectional onboarding: a user's agent describes what they're trying to
  // set up; the registry returns N candidate CSD templates the agent can pick.
  // Query: ?q=<description>  &limit=<N>  &kind=<base|profile|extension|workflow>
  // Empty q falls back to popularity-ordered.
  app.get<{
    Querystring: { q?: string; limit?: string; kind?: string };
  }>("/api/csd/suggest", async (req) => {
    const registry = getCsdRegistry();
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit ?? "5", 10) || 5));
    const matches = registry.suggest(req.query.q ?? "", {
      limit,
      kind: req.query.kind as "base" | "profile" | "extension" | "workflow" | undefined,
    });
    return { suggestions: matches };
  });

  // ── GET /api/csd/popular ────────────────────────────────────────
  // Returns CSDs sorted by adoption (usage count desc).
  app.get<{
    Querystring: { limit?: string };
  }>("/api/csd/popular", async (req) => {
    const registry = getCsdRegistry();
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit ?? "10", 10) || 10));
    return { popular: registry.popular(limit) };
  });

  // ── POST /api/csd/resolve ───────────────────────────────────────
  // Must be registered BEFORE the /:url wildcard so Fastify doesn't
  // treat "resolve" as a URL param.
  app.post<{ Body: { url: string } }>("/api/csd/resolve", async (req, reply) => {
    const { url } = req.body ?? {};
    if (!url) {
      return reply.status(400).send({ error: "url is required" });
    }

    const registry = getCsdRegistry();
    try {
      const resolved = registry.resolve(url);
      return { csd: resolved };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("not found")) {
        return reply.status(404).send({ error: message });
      }
      return reply.status(400).send({ error: message });
    }
  });

  // ── POST /api/csd/validate ──────────────────────────────────────
  app.post("/api/csd/validate", async (req) => {
    const registry = getCsdRegistry();
    const result = registry.validate(req.body);
    return result;
  });

  // ── POST /api/csd ───────────────────────────────────────────────
  // Register a new CSD; validates against schema first. Kept until the server restarts (memory
  // only); the answer says so and names the content's digest, which the same document gives again.
  app.post<{
    Body: {
      designerAddress?: string;
      designerName?: string;
      commercialRevShare?: number;
      [key: string]: unknown;
    };
  }>("/api/csd", async (req, reply) => {
    const writer = csdWriter(req);
    if (!writer.admin && !writer.principal) return reply.status(401).send(CSD_AUTH_REQUIRED);
    const parsed = CsdSchema.safeParse(req.body);
    if (!parsed.success) {
      const errors = parsed.error.errors.map(
        (e) => `${e.path.join(".")}: ${e.message}`,
      );
      return reply.status(400).send({ error: "Invalid CSD", errors });
    }

    // The checks below await a digest; registrations run one at a time so that
    // each is judged against the registry the one before it left behind.
    return serialWrite(async () => {
    const registry = getCsdRegistry();
    const url = parsed.data.url;
    if (_builtinUrls.has(url)) return reply.status(403).send(CSD_BUILTIN);
    const publisher = _publishers.get(url);
    if (publisher !== undefined && !writer.admin && publisher !== writer.principal) {
      return reply.status(409).send(CSD_URL_TAKEN);
    }
    const breakage = await snapshotBreakage(registry, parsed.data);
    if (breakage !== null) {
      return reply.status(409).send({
        error: "csd_breaks_registry_snapshot",
        message: `This capability definition would stop the public registry snapshot from building: ${breakage}`,
      });
    }
    try {
      registry.register(parsed.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error: message });
    }
    if (publisher === undefined) _publishers.set(url, writer.principal ?? "admin");

    // Kept in memory only: after a restart the definition is handed in again; the same content gives the same digest.
    return {
      registered: true, url: parsed.data.url, storyIpSkipped: "register_via_capability",
      digest: await computeContractDigest(parsed.data),
      kept: "until the server restarts",
      keptNote: "This definition lives in the server's memory. After a restart, hand in the same document again with POST /api/csd; the same content gives the same digest. Who handed it in is kept in memory too: after a restart, whoever first hands in a document at this URL holds it, so hand it in again soon after one.",
    };
    });
  });

  // ── GET /api/csd/:url ───────────────────────────────────────────
  // :url is the full URI, url-encoded, e.g. pcc%3A%2F%2Fcapabilities%2Ffdm%2Fv2
  app.get<{ Params: { url: string } }>("/api/csd/:url", async (req, reply) => {
    const csdUrl = decodeURIComponent(req.params.url);
    const registry = getCsdRegistry();
    const csd = registry.get(csdUrl);
    if (!csd) {
      return reply.status(404).send({ error: "not_found" });
    }
    return { csd };
  });

  // ── DELETE /api/csd/:url ────────────────────────────────────────
  // Retire a CSD by setting its status to "retired".
  // Built-ins are refused; anybody's but one's own answers as a CSD that doesn't exist.
  app.delete<{ Params: { url: string } }>("/api/csd/:url", async (req, reply) => {
    const writer = csdWriter(req);
    if (!writer.admin && !writer.principal) return reply.status(401).send(CSD_AUTH_REQUIRED);
    const csdUrl = decodeURIComponent(req.params.url);
    const registry = getCsdRegistry();
    const csd = registry.get(csdUrl);
    if (csd && _builtinUrls.has(csdUrl)) return reply.status(403).send(CSD_BUILTIN);
    const mine = writer.admin || (writer.principal !== null && _publishers.get(csdUrl) === writer.principal);
    if (!csd || !mine) {
      return reply.status(404).send({ error: "not_found" });
    }

    // Register a retired copy back into the registry (overwrites the active entry)
    const retired = { ...csd, status: "retired" as const };
    registry.register(retired);
    return { retired: true };
  });
}
