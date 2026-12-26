import { addressKeyOf } from "../middleware/address-key.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { appendFileSync, readFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SUMMIT_HTML } from "./summit-page.js";
import { publicOrigin } from "../services/public-origin.js";
import { reviewTokenOk } from "../auth/review-token.js";
import { OwnerShareFullError, StoreFullError, fileShareStore, takeFileShare } from "../services/bounded-store.js";

// Durable storage on the mounted volume (same dir as the gateway DB / WORKFLOW_DB).
// One JSONL line per submission — churn-proof: optional fields ride in `details`,
// so the form can add/remove fields with no migration. Migrate to a table later if needed.
const DATA_DIR = dirname(process.env.PCC_DB_PATH ?? "/app/data/pcc.sqlite");
const WAITLIST_FILE = `${DATA_DIR}/waitlist.jsonl`;
const BETA_FILE = `${DATA_DIR}/beta-applications.jsonl`;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const BETA_WRITE = { bodyLimit: 4096, logLevel: "silent", config: { auditOmitsClient: true } } as const;
const BETA_ROLES = new Set(["buyer", "operator", "builder"]);
const BETA_FORBIDDEN = new Set([...'<>()[],;:"', String.fromCharCode(92)]);
const BETA_KEYS = ["id", "kind", "email", "name", "role", "status", "createdAt"];
const betaHits = new Map<string, number[]>();
let betaWindowStart = 0;
let betaWindowCount = 0;

function hasControlChar(text: string): boolean {
  return [...text].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 32 || (c >= 0x7f && c <= 0x9f) || c === 0x061c || c === 0x200e || c === 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
  });
}

function betaSignup(body: unknown): { email: string; name: string; role: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { email, name, role } = body as Record<string, unknown>;
  if (typeof email !== "string" || typeof name !== "string" || typeof role !== "string") return null;
  const e = email.trim().toLowerCase();
  const n = name.trim();
  if (e.length > 254 || !EMAIL_RE.test(e) || [...e].some((c) => BETA_FORBIDDEN.has(c)) || hasControlChar(e)) return null;
  if (n.length < 1 || n.length > 100 || hasControlChar(n) || !BETA_ROLES.has(role)) return null;
  return { email: e, name: n, role };
}

function betaRateLimited(ip: string): boolean {
  const now = Date.now();
  if (now - betaWindowStart >= 60_000) {
    betaWindowStart = now;
    betaWindowCount = 0;
  }
  if (betaHits.size > 10_000) betaHits.clear();
  const recent = (betaHits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 10 || betaWindowCount >= 30) return true;
  betaHits.set(ip, [...recent, now]);
  betaWindowCount++;
  return false;
}

function readBetaByEmail(): Record<string, unknown>[] {
  const byEmail = new Map<string, Record<string, unknown>>();
  for (const row of readAll(BETA_FILE) as Record<string, unknown>[]) {
    if (typeof row.email !== "string") continue;
    const merged = byEmail.get(row.email) ?? {};
    for (const key of BETA_KEYS) if (row[key] !== null && row[key] !== undefined && row[key] !== "") merged[key] = row[key];
    byEmail.set(row.email, merged);
  }
  return [...byEmail.values()];
}

export function __resetBetaSignupLimits(): void {
  betaHits.clear();
  betaWindowStart = betaWindowCount = 0;
}

// Public-form limits: per IP (generous, a packed room shares NAT'd IPs) and for
// all callers together. The first step of a lead counts in both; a later step of
// a lead this server has stored (by the leadId a stored row carries) counts in neither, because
// the summit form sends one POST per step and a sign-up refused halfway is lost.
// Such steps stay bounded by the calls of their network (middleware/rate-limiter.ts),
// their address's share of the file and the file's size. The tracked-IP map is
// bounded: past MAX_TRACKED_IPS it drops idle entries and then refuses a new IP
// rather than forgetting a live one.
const WAITLIST_IP_MAX = 80;
const WAITLIST_GLOBAL_MAX = 600; // the same all-callers ceiling the feedback sink uses per minute
const WAITLIST_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 10_000;
const hits = new Map<string, number[]>();
let globalWindowStart = 0;
let globalWindowCount = 0;
function rateLimited(ip: string): boolean {
  const now = Date.now();
  if (now - globalWindowStart >= WAITLIST_WINDOW_MS) {
    globalWindowStart = now;
    globalWindowCount = 0;
  }
  if (globalWindowCount >= WAITLIST_GLOBAL_MAX) return true;
  if (!hits.has(ip) && hits.size >= MAX_TRACKED_IPS) {
    for (const [k, arr] of hits) if (now - (arr[arr.length - 1] ?? 0) >= WAITLIST_WINDOW_MS) hits.delete(k);
    if (hits.size >= MAX_TRACKED_IPS) return true;
  }
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < WAITLIST_WINDOW_MS);
  if (arr.length >= WAITLIST_IP_MAX) return true;
  arr.push(now);
  hits.set(ip, arr);
  globalWindowCount++;
  return false;
}

/** Test-only: reset the waitlist limits. */
export function __resetWaitlistLimits(): void {
  hits.clear();
  globalWindowStart = globalWindowCount = 0;
}

// Both public files share the beta file's size ceiling, checked with one stat
// per append. The counts below are read from disk once, when the routes are
// registered, and then kept in memory: no public call reads a whole file.
const FILE_MAX_BYTES = 10 * 1024 * 1024;
const WAITLIST_BODY = 4096;
const TEXT_MAX = 200;
const USE_CASE_MAX = 1000;
const TEXT_FIELDS: Record<string, number> = {
  name: TEXT_MAX, company: TEXT_MAX, country: TEXT_MAX, role: TEXT_MAX, useCase: USE_CASE_MAX,
  inviteCode: TEXT_MAX, referral: TEXT_MAX, source: TEXT_MAX, ref: TEXT_MAX, leadId: 64,
};
/** Rows and leads, for the statistics; `leadIds` holds only the `leadId` a stored row carries, for the limit. */
interface Tally { rows: number; leads: Set<string>; leadIds: Set<string> }
const waitlistTally: Tally = { rows: 0, leads: new Set(), leadIds: new Set() };
const betaTally: Tally = { rows: 0, leads: new Set(), leadIds: new Set() };
// Each address holds its own share of the waitlist file (a quarter of its size, counted
// for a day from the address's latest signup), so one address cannot fill the file.
const waitlistShare = fileShareStore("The waitlist", FILE_MAX_BYTES);
/** Test-only: the waitlist's count of each address's share. */
export function __waitlistShare(): typeof waitlistShare {
  return waitlistShare;
}
function fileFull(file: string): boolean {
  return existsSync(file) && statSync(file).size >= FILE_MAX_BYTES;
}
function leadKey(row: Record<string, unknown>, rowIndex: number): string {
  return String(row.leadId ?? row.id ?? row.email ?? `anon-${rowIndex}`);
}
/** The `leadId` a stored row itself carries, or null: never its id or e-mail address. */
function storedLeadId(row: Record<string, unknown>): string | null {
  return typeof row.leadId === "string" && row.leadId !== "" ? row.leadId : null;
}
function loadTally(file: string, tally: Tally): void {
  const rows = readAll(file) as Record<string, unknown>[];
  tally.rows = rows.length;
  tally.leads = new Set(rows.map((row, i) => leadKey(row, i)));
  tally.leadIds = new Set(rows.map(storedLeadId).filter((id): id is string => id !== null));
}
/** Fields the summit page sends empty when the person cleared them: stored as "", read as removed. */
const CLEARED_BY_EMPTY = new Set(["name", "company"]);
/** A text field is absent, or a string within its limit; anything else names the field. */
function textField(b: Record<string, unknown>, key: string): { ok: true; value: string | null } | { ok: false } {
  const v = b[key];
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false };
  // The free-text pitch may span lines; it is stored on one.
  const t = (key === "useCase" ? v.replace(/[\r\n\t]+/g, " ") : v).trim();
  if (t.length > TEXT_FIELDS[key] || hasControlChar(t)) return { ok: false };
  return { ok: true, value: t || null };
}

function append(file: string, rec: unknown, tally?: Tally): void {
  mkdirSync(DATA_DIR, { recursive: true });
  const line = JSON.stringify(rec) + "\n";
  appendFileSync(file, line, "utf8");
  if (tally) {
    tally.rows++;
    tally.leads.add(leadKey(rec as Record<string, unknown>, tally.rows));
    const leadId = storedLeadId(rec as Record<string, unknown>);
    if (leadId !== null) tally.leadIds.add(leadId);
  }
}
function readAll(file: string): unknown[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// Progressive capture appends one row per step. Coalesce by leadId (fallback id/email)
// so each lead is ONE record with the fullest data entered. Last non-empty value wins.
// Old rows (no leadId) keep their own id key, so they stay distinct — no data loss.
function readCoalesced(file: string): Record<string, any>[] {
  const byKey = new Map<string, Record<string, any>>();
  const order: string[] = [];
  let anon = 0;
  for (const raw of readAll(file)) {
    const row = raw as Record<string, any>;
    const key = String(row.leadId ?? row.id ?? row.email ?? `anon-${anon++}`);
    if (!byKey.has(key)) {
      byKey.set(key, {});
      order.push(key);
    }
    const merged = byKey.get(key)!;
    for (const k of Object.keys(row)) {
      if (k === "ip") continue; // a caller address in a row stored before signups stopped recording one is not exported
      const v = row[k];
      if (v === "" && CLEARED_BY_EMPTY.has(k)) delete merged[k];
      else if (v !== null && v !== undefined && v !== "") merged[k] = v;
    }
  }
  return order.map((k) => byKey.get(k)!);
}

function rid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// Admin review is gated by a shared token (X-Admin-Token === WAITLIST_ADMIN_TOKEN),
// independent of the API-key scope system so it works even mounted before apiGate.
const adminOk = reviewTokenOk;

export async function waitlistRoutes(app: FastifyInstance): Promise<void> {
  // The one whole-file read: when the routes are registered at boot.
  loadTally(WAITLIST_FILE, waitlistTally);
  loadTally(BETA_FILE, betaTally);
  // Mobile-first summit signup page (self-contained; public — mounted before apiGate).
  app.get("/summit", { config: { cspInlineScripts: true } }, async (_req, reply) => {
    return reply.header("content-type", "text/html; charset=utf-8").send(SUMMIT_HTML.split(">capability.network<").join(`>${publicOrigin().host}<`));
  });

  // Low-friction, progressive waitlist signup (PUBLIC). Only requirement: a valid email.
  // Send a stable `leadId` with every step and each call upserts one record (coalesced
  // on read), so partial signups (email only, email+name, ...) are still captured.
  app.post("/api/waitlist", { bodyLimit: WAITLIST_BODY, logLevel: "silent", config: { auditOmitsClient: true } }, async (req, reply) => {
    const b = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, any>;
    if (b.website || b.hp) return { status: "ok" }; // honeypot — accept silently, drop
    // The caller's address is read for the limit only; the stored signup does not record it.
    const knownLead = typeof b.leadId === "string" && waitlistTally.leadIds.has(b.leadId.trim());
    if (!knownLead && rateLimited(addressKeyOf(req.ip))) {
      return reply.code(429).send({ error: "rate_limited", message: "Too many submissions — try again shortly." });
    }
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    if (email.length > 254 || !EMAIL_RE.test(email)) {
      return reply.code(400).send({ error: "bad_request", message: "A valid email is required." });
    }
    const text: Record<string, string | null> = {};
    for (const key of Object.keys(TEXT_FIELDS)) {
      const field = textField(b, key);
      if (!field.ok) {
        return reply.code(400).send({ error: "bad_request", field: key, message: `\`${key}\` must be text of at most ${TEXT_FIELDS[key]} characters.` });
      }
      // A name or company sent empty is the last word (the person cleared it); one not sent keeps the earlier value.
      text[key] = field.value ?? (CLEARED_BY_EMPTY.has(key) && typeof b[key] === "string" ? "" : null);
    }
    const leadId = text.leadId;
    const rec = {
      id: rid("wl"),
      leadId,
      kind: "waitlist",
      email,
      name: text.name,
      company: text.company,
      country: text.country,
      role: text.role,
      useCase: text.useCase,
      inviteCode: text.inviteCode,
      referral: text.referral,
      source: text.source ?? text.ref,
      completed: b.completed === true ? true : null,
      notifyConsent: typeof b.notifyConsent === "boolean" ? b.notifyConsent : null,
      contactConsent: typeof b.contactConsent === "boolean" ? b.contactConsent : null,
      status: "new",
      createdAt: new Date().toISOString(),
    };
    if (fileFull(WAITLIST_FILE)) {
      return reply.code(503).send({ error: "waitlist_full", message: "The waitlist has reached its storage limit; this signup was not stored." });
    }
    let giveBack: () => void;
    try {
      giveBack = takeFileShare(waitlistShare, addressKeyOf(req.ip), JSON.stringify(rec) + "\n");
    } catch (err) {
      if (err instanceof OwnerShareFullError) {
        return reply.code(429).send({ error: "waitlist_share_full", store: "waitlist", message: "The waitlist holds as much as it keeps for one address; this signup was not stored. The count starts again a day after this address's last signup." });
      }
      if (err instanceof StoreFullError) {
        return reply.code(503).send({ error: "waitlist_full", message: "The waitlist has reached its storage limit; this signup was not stored." });
      }
      throw err;
    }
    try {
      append(WAITLIST_FILE, rec, waitlistTally);
    } catch {
      giveBack();
      return reply.code(503).send({ error: "unavailable", message: "The waitlist could not store this signup." });
    }
    return { status: "ok", id: rec.id, leadId, message: "You're on the waitlist — we'll be in touch." };
  });

  // Beta signup (PUBLIC): name, email and role, all required; nothing else is kept.
  app.post("/api/beta-apply", BETA_WRITE, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    if (b.website || b.hp) return { status: "ok" }; // honeypot
    if (betaRateLimited(addressKeyOf(req.ip))) {
      return reply.code(429).send({ error: "rate_limited" });
    }
    const signup = betaSignup(req.body);
    if (!signup) return reply.code(400).send({ error: "bad_request" });
    try {
      if (fileFull(BETA_FILE)) return reply.code(503).send({ error: "unavailable" });
      append(BETA_FILE, { id: rid("beta"), kind: "beta-application", ...signup, status: "new", createdAt: new Date().toISOString() }, betaTally);
    } catch {
      return reply.code(503).send({ error: "unavailable" });
    }
    return { status: "ok" };
  });

  // Public live counter for the signup page (#N social proof + open-mic read-out). No auth.
  // Served from the in-memory tallies: distinct leads, and beta rows.
  app.get("/api/waitlist/count", async () => {
    return { count: waitlistTally.leads.size, beta: betaTally.rows };
  });

  // Admin review / export (gated by X-Admin-Token).
  app.get("/api/admin/waitlist", { logLevel: "silent" }, async (req, reply) => {
    if (!adminOk(req, reply)) return reply;
    const items = readCoalesced(WAITLIST_FILE); // one merged record per lead
    return { total: items.length, items };
  });
  app.get("/api/admin/beta-apply", { logLevel: "silent" }, async (req, reply) => {
    if (!adminOk(req, reply)) return reply;
    const items = readBetaByEmail();
    return { total: items.length, items };
  });

  app.post("/api/admin/beta-apply/remove", BETA_WRITE, async (req, reply) => {
    if (!adminOk(req, reply)) return reply;
    const b = (req.body ?? {}) as Record<string, any>;
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    if (!email) return reply.code(400).send({ error: "bad_request" });
    const rows = readAll(BETA_FILE) as Record<string, unknown>[];
    const kept = rows.filter((row) => row.email !== email);
    if (kept.length === rows.length) return { status: "ok" };
    try {
      writeFileSync(`${BETA_FILE}.tmp`, "");
      for (const row of kept) append(`${BETA_FILE}.tmp`, row);
      renameSync(`${BETA_FILE}.tmp`, BETA_FILE);
    } catch {
      return reply.code(503).send({ error: "unavailable" });
    } finally {
      loadTally(BETA_FILE, betaTally);
    }
    return { status: "ok" };
  });
}
