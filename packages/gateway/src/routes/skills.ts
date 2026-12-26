/**
 * Human-node skill capabilities — gateway routes.
 *
 * Ten endpoints under `/api/skills/*` that make humans first-class capability
 * providers: register a skill, discover skills by type / location / rate /
 * reputation, hire a skill (creates a `SkillJob`), and drive that job through
 * its accept → start → complete lifecycle, which the poster then confirms.
 * The skill's owner and the job's poster are the caller's proven identity; the
 * owner accepts, starts and completes; reputation moves only on the poster's
 * confirmation, and never when the owner hired their own skill. Completion proof rides the existing
 * capture flow's shape (photo + WebAuthn); payout rides the existing fiat-ramp
 * endpoints. Escrow wiring is a follow-on PR (the job carries an `escrowId`
 * slot).
 *
 * Storage: SQLite via @pcc/store (skill_capabilities + skill_jobs), following
 * the marketplace / requests persistence pattern — skills and jobs survive
 * gateway redeploys. The full SkillCapability / SkillJob lives in a JSON column
 * alongside the scalar columns the discovery filters use.
 *
 * Pattern fidelity: Zod `safeParse` guards every body/query, error responses
 * use the `{ error, message, details? }` shape, ids are minted with
 * `randomUUID()`, and the haversine helper is the same formula used by
 * `@pcc/dht`'s location filter.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  SkillRegistrationSchema,
  SkillUpdateSchema,
  SkillHireSchema,
  SkillJobAcceptSchema,
  CompletionProofSchema,
  type SkillCapability,
  type SkillJob,
} from "@pcc/spec";
import { schema, eq } from "@pcc/store";
import { getStore, initStore } from "../db.js";
import { offerCaller, identityDigest } from "../services/job-offer-event-rules.js";
import { isAdminCaller } from "../auth/admin-caller.js";
import { overlongList, overlongListMessage } from "../services/body-lists.js";

// ---------------------------------------------------------------------------
// Store access — see compose.ts for the lazy-init rationale.
// ---------------------------------------------------------------------------

function db() {
  try {
    return getStore().db;
  } catch {
    if (
      (process.env.VITEST || process.env.NODE_ENV === "test") &&
      !process.env.PCC_DB_PATH &&
      !process.env.DATABASE_URL
    ) {
      process.env.PCC_DB_PATH = ":memory:";
    }
    return initStore({ seed: false }).db;
  }
}

const DEFAULT_SERVICE_RADIUS_KM = 50;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const REPUTATION_PER_COMPLETION = 20;

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

function listSkills(): SkillCapability[] {
  const rows = db().select().from(schema.skillCapabilities).all();
  return rows.map((r) => r.data as SkillCapability);
}

function getSkill(id: string): SkillCapability | undefined {
  const row = db()
    .select()
    .from(schema.skillCapabilities)
    .where(eq(schema.skillCapabilities.id, id))
    .get();
  return row ? (row.data as SkillCapability) : undefined;
}

function saveSkill(s: SkillCapability): void {
  const cols = {
    humanDid: s.humanDid,
    skillType: s.skillType,
    hourlyRateUsd: s.hourlyRateUSD,
    reputation: s.reputation,
    active: s.active,
    updatedAt: s.updatedAt,
    data: s,
  };
  db()
    .insert(schema.skillCapabilities)
    .values({ id: s.id, createdAt: s.registeredAt, ...cols })
    .onConflictDoUpdate({ target: schema.skillCapabilities.id, set: cols })
    .run();
}

function getJob(jobId: string): SkillJob | undefined {
  const row = db()
    .select()
    .from(schema.skillJobs)
    .where(eq(schema.skillJobs.jobId, jobId))
    .get();
  return row ? (row.data as SkillJob) : undefined;
}

function listJobsForSkill(skillId: string): SkillJob[] {
  const rows = db()
    .select()
    .from(schema.skillJobs)
    .where(eq(schema.skillJobs.skillId, skillId))
    .all();
  return rows.map((r) => r.data as SkillJob);
}

function saveJob(j: SkillJob): void {
  const cols = {
    skillId: j.skillId,
    status: j.status,
    updatedAt: j.updatedAt,
    data: j,
  };
  db()
    .insert(schema.skillJobs)
    .values({ jobId: j.jobId, createdAt: j.createdAt, ...cols })
    .onConflictDoUpdate({ target: schema.skillJobs.jobId, set: cols })
    .run();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Haversine distance in km between two `{ lat, lng }` points. */
function haversineKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371; // Earth radius in km
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// ---------------------------------------------------------------------------
// Who is calling
// ---------------------------------------------------------------------------

/**
 * The caller's identity as a skill owner or job poster: its proven wallet, or for an API key
 * without one, a digest of the key's identity. Never a value from the body.
 */
function callerDid(req: FastifyRequest): string | null {
  const caller = offerCaller(req as unknown as Parameters<typeof offerCaller>[0]);
  if (!caller) return null;
  return caller.wallet ?? `key:${identityDigest(caller.identity).slice(0, 32)}`;
}

function sameDid(a: string | null, b: string | undefined): boolean {
  return a !== null && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

const IDENTITY_REQUIRED = {
  error: "identity_required",
  message: "This needs an API key or a signed-in wallet; the skill's owner or the job's poster is taken from it.",
};
const NOT_SKILL_OWNER = { error: "forbidden", message: "Only the skill's owner may do this." };

/** A skill job with the poster's confirmation, kept in the job's stored data. */
type ConfirmableJob = SkillJob & { confirmedAt?: string };

/** Clamp a reputation score to the inclusive 0..1000 range. */
function clampReputation(r: number): number {
  return Math.max(0, Math.min(1000, r));
}

/**
 * Send a 409 conflict with a `status` discriminator so callers can branch on
 * the specific business rule that failed (e.g. `"out_of_range"`). Carries the
 * same value in `error` for consumers that read the standard error shape.
 */
function conflict(reply: FastifyReply, status: string, message: string): FastifyReply {
  return reply.status(409).send({ error: status, status, message });
}

// ---------------------------------------------------------------------------
// Query schema (GET /api/skills filter + pagination)
// ---------------------------------------------------------------------------

const ListSkillsQuerySchema = z.object({
  skillType: z.string().min(1).optional(),
  lat: z.coerce.number().optional(),
  lng: z.coerce.number().optional(),
  radiusKm: z.coerce.number().nonnegative().optional(),
  minRate: z.coerce.number().optional(),
  maxRate: z.coerce.number().optional(),
  minReputation: z.coerce.number().optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().max(MAX_LIMIT).optional(),
});

const ListSkillJobsQuerySchema = z.object({
  status: z.string().min(1).optional(),
});

// ---------------------------------------------------------------------------
// Route plugin
// ---------------------------------------------------------------------------

function mayReadJob(req: FastifyRequest, job: SkillJob): boolean {
  if (isAdminCaller(req)) return true;
  const caller = callerDid(req);
  return sameDid(caller, job.posterDid) || sameDid(caller, getSkill(job.skillId)?.humanDid);
}

export async function skillsRoutes(app: FastifyInstance): Promise<void> {
  // ═════════════════════════════════════════════════════════════════
  // POST /api/skills/register — a human registers a skill
  // ═════════════════════════════════════════════════════════════════

  app.post("/api/skills/register", async (req, reply) => {
    const owner = callerDid(req);
    if (!owner) return reply.status(401).send(IDENTITY_REQUIRED);
    const tooLong = overlongList(req.body, { certifications: 64 });
    if (tooLong) return reply.status(400).send({ error: "invalid_body", field: tooLong.path, max: tooLong.max, message: overlongListMessage(tooLong) });
    // The owner is the caller; a humanDid in the body is replaced by it.
    const parsed = SkillRegistrationSchema.safeParse({ ...((req.body as object | null) ?? {}), humanDid: owner });
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_body",
        message: "Invalid skill registration body",
        details: parsed.error.flatten(),
      });
    }

    const now = new Date().toISOString();
    const skill: SkillCapability = {
      id: `skill_${randomUUID()}`,
      humanDid: parsed.data.humanDid,
      name: parsed.data.name,
      description: parsed.data.description,
      skillType: parsed.data.skillType,
      certifications: parsed.data.certifications ?? [],
      hourlyRateUSD: parsed.data.hourlyRateUSD,
      location: parsed.data.location,
      serviceRadiusKm: parsed.data.serviceRadiusKm ?? DEFAULT_SERVICE_RADIUS_KM,
      weeklyAvailableHours: parsed.data.weeklyAvailableHours,
      reputation: 0,
      completedJobs: 0,
      active: true,
      registeredAt: now,
      updatedAt: now,
    };
    saveSkill(skill);
    return reply.status(201).send(skill);
  });

  // ═════════════════════════════════════════════════════════════════
  // GET /api/skills — paginated discovery with filters
  // ═════════════════════════════════════════════════════════════════

  app.get("/api/skills", async (req, reply) => {
    const parsed = ListSkillsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_query",
        message: "Invalid query params",
        details: parsed.error.flatten(),
      });
    }
    const q = parsed.data;
    let list = listSkills();

    if (q.skillType !== undefined) {
      const t = q.skillType;
      list = list.filter((s) => s.skillType === t);
    }
    // Location intersection: the poster's point must be within
    // (radiusKm + skill.serviceRadiusKm) of the skill's location. radiusKm is
    // the poster's own search radius (0 if omitted) — added to the skill's
    // advertised service radius.
    if (q.lat !== undefined && q.lng !== undefined) {
      const point = { lat: q.lat, lng: q.lng };
      const extra = q.radiusKm ?? 0;
      list = list.filter(
        (s) => haversineKm(point, s.location) <= extra + s.serviceRadiusKm,
      );
    }
    if (q.minRate !== undefined) {
      const minRate = q.minRate;
      list = list.filter((s) => s.hourlyRateUSD >= minRate);
    }
    if (q.maxRate !== undefined) {
      const maxRate = q.maxRate;
      list = list.filter((s) => s.hourlyRateUSD <= maxRate);
    }
    if (q.minReputation !== undefined) {
      const minRep = q.minReputation;
      list = list.filter((s) => s.reputation >= minRep);
    }

    const offset = q.offset ?? 0;
    const limit = q.limit ?? DEFAULT_LIMIT;
    const total = list.length;
    const entries = list.slice(offset, offset + limit);
    return { entries, total, offset, limit };
  });

  // ═════════════════════════════════════════════════════════════════
  // GET /api/skills/:id — single skill
  // ═════════════════════════════════════════════════════════════════

  app.get<{ Params: { id: string } }>("/api/skills/:id", async (req, reply) => {
    const skill = getSkill(req.params.id);
    if (!skill) {
      return reply.status(404).send({
        error: "not_found",
        message: `No skill with id=${req.params.id}`,
      });
    }
    return skill;
  });

  // ═════════════════════════════════════════════════════════════════
  // PATCH /api/skills/:id — humanDid-gated edit
  // ═════════════════════════════════════════════════════════════════

  app.patch<{ Params: { id: string } }>("/api/skills/:id", async (req, reply) => {
    const caller = callerDid(req);
    const admin = isAdminCaller(req);
    if (!caller && !admin) return reply.status(401).send(IDENTITY_REQUIRED);
    const parsed = SkillUpdateSchema.safeParse({ ...((req.body as object | null) ?? {}), humanDid: caller ?? "admin" });
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_body",
        message: "Invalid skill update body",
        details: parsed.error.flatten(),
      });
    }

    const skill = getSkill(req.params.id);
    if (!skill) {
      return reply.status(404).send({
        error: "not_found",
        message: `No skill with id=${req.params.id}`,
      });
    }
    if (!admin && !sameDid(caller, skill.humanDid)) {
      return reply.status(403).send(NOT_SKILL_OWNER);
    }

    if (parsed.data.description !== undefined) skill.description = parsed.data.description;
    if (parsed.data.hourlyRateUSD !== undefined) skill.hourlyRateUSD = parsed.data.hourlyRateUSD;
    if (parsed.data.serviceRadiusKm !== undefined) skill.serviceRadiusKm = parsed.data.serviceRadiusKm;
    if (parsed.data.weeklyAvailableHours !== undefined)
      skill.weeklyAvailableHours = parsed.data.weeklyAvailableHours;
    if (parsed.data.active !== undefined) skill.active = parsed.data.active;
    skill.updatedAt = new Date().toISOString();
    saveSkill(skill);
    return skill;
  });

  // ═════════════════════════════════════════════════════════════════
  // POST /api/skills/:id/hire — poster creates a job for a skill
  // ═════════════════════════════════════════════════════════════════

  app.post<{ Params: { id: string } }>("/api/skills/:id/hire", async (req, reply) => {
    const poster = callerDid(req);
    if (!poster) return reply.status(401).send(IDENTITY_REQUIRED);
    // The poster is the caller; a posterDid in the body is replaced by it.
    const parsed = SkillHireSchema.safeParse({ ...((req.body as object | null) ?? {}), posterDid: poster });
    if (!parsed.success) {
      return reply.status(400).send({
        error: "invalid_body",
        message: "Invalid hire body",
        details: parsed.error.flatten(),
      });
    }
    const body = parsed.data;

    const skill = getSkill(req.params.id);
    if (!skill) {
      return reply.status(404).send({
        error: "not_found",
        message: `No skill with id=${req.params.id}`,
      });
    }
    if (!skill.active) {
      return conflict(reply, "inactive_skill", "Skill is not accepting jobs");
    }
    if (haversineKm(body.location, skill.location) > skill.serviceRadiusKm) {
      return conflict(
        reply,
        "out_of_range",
        `Job location is outside the skill's ${skill.serviceRadiusKm}km service radius`,
      );
    }
    if (body.minReputation !== undefined && skill.reputation < body.minReputation) {
      return conflict(
        reply,
        "reputation_too_low",
        `Skill reputation ${skill.reputation} is below required ${body.minReputation}`,
      );
    }
    const minBudget = skill.hourlyRateUSD * body.expectedDurationHours;
    if (body.budgetUSD < minBudget) {
      return conflict(
        reply,
        "budget_insufficient",
        `Budget ${body.budgetUSD} is below ${minBudget} (rate ${skill.hourlyRateUSD} × ${body.expectedDurationHours}h)`,
      );
    }

    const now = new Date().toISOString();
    const job: SkillJob = {
      jobId: `sjob_${randomUUID()}`,
      skillId: skill.id,
      posterDid: body.posterDid,
      description: body.description,
      budgetUSD: body.budgetUSD,
      expectedDurationHours: body.expectedDurationHours,
      location: body.location,
      status: "pending_acceptance",
      createdAt: now,
      updatedAt: now,
    };
    saveJob(job);
    return reply.status(201).send(job);
  });

  // ═════════════════════════════════════════════════════════════════
  // POST /api/skills/jobs/:jobId/accept — skill owner accepts the job
  // ═════════════════════════════════════════════════════════════════

  app.post<{ Params: { jobId: string } }>(
    "/api/skills/jobs/:jobId/accept",
    async (req, reply) => {
      const caller = callerDid(req);
      const admin = isAdminCaller(req);
      if (!caller && !admin) return reply.status(401).send(IDENTITY_REQUIRED);
      const parsed = SkillJobAcceptSchema.safeParse({ ...((req.body as object | null) ?? {}), humanDid: caller ?? "admin" });
      if (!parsed.success) {
        return reply.status(400).send({
          error: "invalid_body",
          message: "Invalid accept body",
          details: parsed.error.flatten(),
        });
      }

      const job = getJob(req.params.jobId);
      if (!job) {
        return reply.status(404).send({
          error: "not_found",
          message: `No job with jobId=${req.params.jobId}`,
        });
      }
      if (job.status !== "pending_acceptance") {
        return conflict(
          reply,
          "invalid_status",
          `Job is ${job.status}, expected pending_acceptance`,
        );
      }
      const skill = getSkill(job.skillId);
      if (!skill) {
        return reply.status(404).send({
          error: "not_found",
          message: `Skill ${job.skillId} for this job no longer exists`,
        });
      }
      if (!admin && !sameDid(caller, skill.humanDid)) {
        return reply.status(403).send(NOT_SKILL_OWNER);
      }

      const now = new Date().toISOString();
      job.status = "accepted";
      job.acceptedAt = now;
      job.updatedAt = now;
      saveJob(job);
      return job;
    },
  );

  // ═════════════════════════════════════════════════════════════════
  // POST /api/skills/jobs/:jobId/start — accepted → in_progress
  // ═════════════════════════════════════════════════════════════════

  app.post<{ Params: { jobId: string } }>(
    "/api/skills/jobs/:jobId/start",
    async (req, reply) => {
      const caller = callerDid(req);
      const admin = isAdminCaller(req);
      if (!caller && !admin) return reply.status(401).send(IDENTITY_REQUIRED);
      const job = getJob(req.params.jobId);
      if (!job) {
        return reply.status(404).send({
          error: "not_found",
          message: `No job with jobId=${req.params.jobId}`,
        });
      }
      if (!admin && !sameDid(caller, getSkill(job.skillId)?.humanDid)) {
        return reply.status(403).send(NOT_SKILL_OWNER);
      }
      if (job.status !== "accepted") {
        return conflict(
          reply,
          "invalid_status",
          `Job is ${job.status}, expected accepted`,
        );
      }

      const now = new Date().toISOString();
      job.status = "in_progress";
      job.startedAt = now;
      job.updatedAt = now;
      saveJob(job);
      return job;
    },
  );

  // ═════════════════════════════════════════════════════════════════
  // POST /api/skills/jobs/:jobId/complete — in_progress → completed
  // ═════════════════════════════════════════════════════════════════

  app.post<{ Params: { jobId: string } }>(
    "/api/skills/jobs/:jobId/complete",
    async (req, reply) => {
      const parsed = CompletionProofSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({
          error: "invalid_body",
          message: "Invalid completion proof body",
          details: parsed.error.flatten(),
        });
      }
      const proof = parsed.data;
      const caller = callerDid(req);
      const admin = isAdminCaller(req);
      if (!caller && !admin) return reply.status(401).send(IDENTITY_REQUIRED);

      const job = getJob(req.params.jobId);
      if (!job) {
        return reply.status(404).send({
          error: "not_found",
          message: `No job with jobId=${req.params.jobId}`,
        });
      }
      if (!admin && !sameDid(caller, getSkill(job.skillId)?.humanDid)) {
        return reply.status(403).send(NOT_SKILL_OWNER);
      }
      if (job.status !== "in_progress") {
        return conflict(
          reply,
          "invalid_status",
          `Job is ${job.status}, expected in_progress`,
        );
      }

      const now = new Date().toISOString();
      job.status = "completed";
      job.completedAt = now;
      job.updatedAt = now;
      if (proof.photoBase64 || proof.webauthnSignature) {
        job.proofBundleId = `proof_${randomUUID()}`;
      }
      saveJob(job);
      // Completion alone moves no reputation: the poster confirms it (POST .../confirm).
      return job;
    },
  );

  // ═════════════════════════════════════════════════════════════════
  // POST /api/skills/jobs/:jobId/confirm — the poster confirms a completed job
  // ═════════════════════════════════════════════════════════════════

  app.post<{ Params: { jobId: string } }>(
    "/api/skills/jobs/:jobId/confirm",
    async (req, reply) => {
      const caller = callerDid(req);
      if (!caller) return reply.status(401).send(IDENTITY_REQUIRED);
      const job = getJob(req.params.jobId) as ConfirmableJob | undefined;
      // Only the job's poster may confirm; anyone else is told the job does not exist.
      if (!job || !sameDid(caller, job.posterDid)) {
        return reply.status(404).send({
          error: "not_found",
          message: `No job with jobId=${req.params.jobId}`,
        });
      }
      if (job.status !== "completed") {
        return conflict(reply, "invalid_status", `Job is ${job.status}, expected completed`);
      }
      if (job.confirmedAt) {
        return conflict(reply, "already_confirmed", "This job's completion is already confirmed");
      }
      const skill = getSkill(job.skillId);
      if (!skill) {
        return reply.status(404).send({ error: "not_found", message: `Skill ${job.skillId} for this job no longer exists` });
      }
      // The owner hiring their own skill confirms nothing: reputation needs a second identity.
      if (sameDid(caller, skill.humanDid)) {
        return conflict(reply, "self_hire", "A skill's owner can't confirm a job on their own skill");
      }
      const now = new Date().toISOString();
      job.confirmedAt = now;
      job.updatedAt = now;
      saveJob(job);
      skill.completedJobs += 1;
      skill.reputation = clampReputation(skill.reputation + REPUTATION_PER_COMPLETION);
      skill.updatedAt = now;
      saveSkill(skill);
      return job;
    },
  );

  // ═════════════════════════════════════════════════════════════════
  // GET /api/skills/jobs/:jobId — single job
  // ═════════════════════════════════════════════════════════════════

  app.get<{ Params: { jobId: string } }>(
    "/api/skills/jobs/:jobId",
    async (req, reply) => {
      const job = getJob(req.params.jobId);
      // A job (its poster, budget and location) is shown to its poster, the skill's owner and the admin.
      if (!job || !mayReadJob(req, job)) {
        return reply.status(404).send({
          error: "not_found",
          message: `No job with jobId=${req.params.jobId}`,
        });
      }
      return job;
    },
  );

  // ═════════════════════════════════════════════════════════════════
  // GET /api/skills/:id/jobs — jobs for a skill (descending createdAt)
  // ═════════════════════════════════════════════════════════════════

  app.get<{ Params: { id: string } }>(
    "/api/skills/:id/jobs",
    async (req, reply) => {
      const parsed = ListSkillJobsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return reply.status(400).send({
          error: "invalid_query",
          message: "Invalid query params",
          details: parsed.error.flatten(),
        });
      }
      const { status } = parsed.data;
      let entries = listJobsForSkill(req.params.id).filter((j) => mayReadJob(req, j));
      if (status !== undefined) {
        entries = entries.filter((j) => j.status === status);
      }
      entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { entries, count: entries.length };
    },
  );
}

// ---------------------------------------------------------------------------
// Test-only exports
// ---------------------------------------------------------------------------

/** Clear both stores. Test reset hook. */
export function _clearSkillsForTests(): void {
  const d = db();
  d.delete(schema.skillCapabilities).run();
  d.delete(schema.skillJobs).run();
}

/** Preload a fully-formed skill into the store. Test helper. */
export function _seedSkillForTests(skill: SkillCapability): void {
  saveSkill(skill);
}
