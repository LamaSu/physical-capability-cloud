/**
 * Capability Kit registry (kits K1 slice 1; ledger R5/R6, row 6: "no
 * in-memory-only production catalog").
 *
 * A kit version is the EXACT canonical bytes of its normalized manifest
 * (@pcc/spec capability-kit.ts), keyed by kitDigest = sha256 of those bytes.
 * Who published it and when is registry metadata, stamped by the server and
 * never part of the hashed bytes.
 *
 * Authority lives in write-once files on the durable volume, never in a mutable
 * table or an in-memory cache. Every file is created EXCLUSIVELY (written to a
 * unique temp file, then hard-linked to its final name; EEXIST means another
 * writer got there first) and is never overwritten:
 *   - `<root>/manifests/<shard>/<hex>.json`: the manifest bytes. A second
 *     writer of the same digest must carry identical bytes.
 *   - `<root>/publications/<shard>/<hex>.json`: one publication record per
 *     digest, so the first publisher of a digest wins, across processes too.
 *   - `<root>/retirements/<shard>/<hex>.json`: an optional publisher-owned
 *     retirement; it prevents new bindings without changing a manifest.
 *   - `<root>/quota/<sha256(publisher)>/<n>.json`: the publisher's n-th claim.
 *     Claim n needs claim n - dailyLimit to be at least 24 hours old, so the
 *     rolling quota is exact across processes without a lock (astra k1-511).
 * Before its first write, a registry probes that the volume supports hard
 * links, and refuses to publish (503) if it does not, so a failed link never
 * leaves an orphan manifest (astra k1-511).
 *
 * The kit index is deliberately NOT a capability_template_store row: on master
 * any key can rewrite any template row through the generic template routes
 * (kits D5), and a kit row there would also surface in their list, fork and
 * rate routes.
 *
 * Integrity: every read (get, list, the existence check and the quota count)
 * reads the files afresh; nothing is cached, so another process's publish is
 * seen and a file that stops verifying stops being listed (astra k1-511). A
 * read requires that the bytes hash to their digest, that they are exactly the
 * canonical form of a valid manifest, and that a well-formed publication record
 * names the same digest; anything else is a KitIntegrityError, and a listing
 * skips it. Files are opened with O_NOFOLLOW and every registry directory is
 * checked with lstat, so a symlink planted under the root is refused, never
 * followed (astra k1-511). The configured root itself may be a symlink (a
 * volume mount): it is resolved once.
 *
 * Privacy: the publisher (an email or a wallet) stays in the server-side
 * record; no kit route returns it. The audit log records it as `actor` for
 * authorized audit queries.
 */

import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  canonicalize,
  CSD_CAPABILITY_URL_PATTERN,
  computeKitDigest,
  isAllowedLicenseExpression,
  normalizeKitManifest,
  validateKitCompleteness,
  type CapabilityKitManifestV1,
} from "@pcc/spec";
import { auditService, type AuditEntry } from "./audit-service.js";
import { isValidRegistryDigest } from "./registry-snapshot-store.js";

/** Largest canonical manifest the registry stores. */
export const MAX_KIT_MANIFEST_BYTES = 256 * 1024;
export const KIT_LIST_FULL_PASS_MS = 10 * 60 * 1000;
/** Default number of NEW kits one publisher may create in a rolling 24 hours. */
export const DEFAULT_KIT_PUBLISH_DAILY_LIMIT = 20;
/** Default number of bindings one principal may create in a rolling 24 hours. */
export const DEFAULT_KIT_BIND_DAILY_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const PUBLICATION_SCHEMA = "pcc.kit-publication.v1" as const;
const RETIREMENT_SCHEMA = "pcc.kit-retirement.v1" as const;
const BINDING_SCHEMA = "pcc.kit-binding.v0" as const;
const WITHDRAWAL_SCHEMA = "pcc.kit-binding-withdrawal.v0" as const;
const BINDING_ID = /^kb_[0-9a-f]{32}$/;

/** The server-side publication record. Never returned by a route. */
export interface KitPublicationRecord {
  schema: typeof PUBLICATION_SCHEMA;
  kitDigest: string;
  publisher: string;
  publishedAt: string;
}

const PublicationRecordSchema = z
  .object({
    schema: z.literal(PUBLICATION_SCHEMA),
    kitDigest: z.string().refine(isValidRegistryDigest),
    publisher: z.string().min(1).max(512),
    publishedAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s),
  })
  .strict();

const RetirementRecordSchema = z.object({
  schema: z.literal(RETIREMENT_SCHEMA),
  kitDigest: z.string().refine(isValidRegistryDigest),
  successorKitDigest: z.string().refine(isValidRegistryDigest).nullable(),
  retiredBy: z.string().regex(/^[0-9a-f]{64}$/),
  retiredAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s),
}).strict();

const RetireOptionsSchema = z.object({ successorKitDigest: z.string().optional() }).strict();
type KitRetirementRecord = z.infer<typeof RetirementRecordSchema>;

/** The retirement projection omits the principal and its hash. */
export type KitRetirementView = Pick<KitRetirementRecord, "retiredAt" | "successorKitDigest">;

export interface RetireResult extends KitRetirementView {
  kitDigest: string;
  created: boolean;
}

const BindingRecordSchema = z.object({
  schema: z.literal(BINDING_SCHEMA),
  bindingId: z.string().regex(BINDING_ID),
  kitDigest: z.string().refine(isValidRegistryDigest),
  csdUrl: z.string().regex(CSD_CAPABILITY_URL_PATTERN),
  target: z.object({
    kind: z.literal("kernel"),
    kernelId: z.string().min(1).max(200),
    capabilityId: z.string().min(1).max(200),
  }).strict(),
  identityStatus: z.literal("proven"),
  boundBy: z.string().regex(/^[0-9a-f]{64}$/),
  boundAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s),
}).strict();

const BindingWithdrawalRecordSchema = z.object({
  schema: z.literal(WITHDRAWAL_SCHEMA),
  bindingId: z.string().regex(BINDING_ID),
  withdrawnAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s),
  withdrawnAs: z.enum(["owner", "admin"]),
  withdrawnBy: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

/** Server-side records; principal hashes are omitted from route responses. */
export type KitBindingRecord = z.infer<typeof BindingRecordSchema>;
export type KitBindingWithdrawalRecord = z.infer<typeof BindingWithdrawalRecordSchema>;
export interface KitBindingEntry {
  binding: KitBindingRecord;
  withdrawal: KitBindingWithdrawalRecord | null;
}
export type BindingRead = KitBindingEntry;

type CreateBindingInput = Omit<KitBindingRecord, "schema" | "bindingId" | "boundAt">
  & Partial<Pick<KitBindingRecord, "schema" | "bindingId" | "boundAt">>;
type WithdrawBindingInput = Omit<KitBindingWithdrawalRecord, "schema" | "withdrawnAt">
  & Partial<Pick<KitBindingWithdrawalRecord, "schema" | "withdrawnAt">>;

/** A verified kit as the routes return it: content and publication time, no publisher. */
export interface KitView {
  kitDigest: string;
  manifest: CapabilityKitManifestV1;
  publishedAt: string;
}

/** One row of the listing. */
export interface KitSummary {
  kitDigest: string;
  name: string;
  version: string;
  parentKitDigest: string | null;
  csdUrls: string[];
  compatibility?: CapabilityKitManifestV1["compatibility"];
  declaredAssuranceTiers?: number[];
  publishedAt: string;
}

export interface KitListFilter {
  csdUrl?: string;
  deviceFamily?: string;
  interface?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface PublishResult {
  kitDigest: string;
  /** True when this call created the publication; false when the digest was already published. */
  created: boolean;
  publishedAt: string;
}

/** A request the registry refuses, with the HTTP status a route should answer. */
export class KitRegistryError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "KitRegistryError";
  }
}

/** Stored bytes or records that fail verification. The registry fails closed on these. */
export class KitIntegrityError extends Error {
  readonly code = "kit_integrity_failure" as const;
  constructor(
    readonly kitDigest: string,
    reason: string,
  ) {
    super(`kit ${kitDigest}: ${reason}`);
    this.name = "KitIntegrityError";
  }
}

export interface KitRegistryOptions {
  /** Root directory; default resolveKitRegistryRoot(). */
  rootDir?: string;
  /** Clock; default the system clock. */
  now?: () => Date;
  /** New kits per publisher per rolling 24 h; default PCC_KIT_PUBLISH_DAILY_LIMIT or 20. */
  dailyLimit?: number;
  /** New bindings per principal per rolling 24 h; default PCC_KIT_BIND_DAILY_LIMIT or 50. */
  bindDailyLimit?: number;
  /** Audit sink; default auditService.log. */
  audit?: (entry: AuditEntry) => void;
  /** Whether the root is durable enough to publish to; default isDurableKitRoot(). */
  durable?: () => boolean;
  /** The open flag that refuses a symlink; default fs.constants.O_NOFOLLOW. 0 or absent means the runtime has none (tests). */
  noFollowFlag?: number;
}

/**
 * The registry root, durable-volume first:
 *   1. PCC_KIT_REGISTRY_DIR (explicit; tests point it at a temp dir)
 *   2. $RAILWAY_VOLUME_MOUNT_PATH/kit-registry (the durable Railway volume)
 *   3. ./data/kit-registry (local development)
 */
export function resolveKitRegistryRoot(): string {
  if (process.env.PCC_KIT_REGISTRY_DIR) return process.env.PCC_KIT_REGISTRY_DIR;
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) return path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "kit-registry");
  return path.join("./data", "kit-registry");
}

/** In production, publishing needs a durable root: the Railway volume or an explicit directory. */
export function isDurableKitRoot(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  return Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.PCC_KIT_REGISTRY_DIR);
}

function configuredDailyLimit(): number {
  const raw = process.env.PCC_KIT_PUBLISH_DAILY_LIMIT;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_KIT_PUBLISH_DAILY_LIMIT;
}

function configuredBindDailyLimit(): number {
  const raw = process.env.PCC_KIT_BIND_DAILY_LIMIT;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_KIT_BIND_DAILY_LIMIT;
}

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

interface IndexEntry {
  record: KitPublicationRecord;
  manifest: CapabilityKitManifestV1;
}

interface ListedKit {
  fingerprint: string;
  summary: KitSummary;
  nameLower: string;
  descriptionLower: string;
}

const CLAIM_NAME = /^(0|[1-9][0-9]{0,15})\.json$/;
const ClaimSchema = z
  .object({ claimedAt: z.string().refine((s) => !Number.isNaN(Date.parse(s))), kitDigest: z.string().refine(isValidRegistryDigest) })
  .strict();

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

export class KitRegistry {
  private readonly rootDir: string;
  private readonly now: () => Date;
  private readonly dailyLimit: number;
  private readonly bindDailyLimit: number;
  private readonly audit: (entry: AuditEntry) => void;
  private readonly durable: () => boolean;
  /** O_NOFOLLOW, or 0 when this runtime has none: then the registry refuses to read or publish (astra k1b). */
  private readonly noFollow: number;
  private realRoot: Promise<string> | null = null;
  private linksChecked = false;
  private queue: Promise<unknown> = Promise.resolve();
  private lastSkipped: string[] = [];
  private lastSkippedBindings: string[] = [];

  constructor(options: KitRegistryOptions = {}) {
    this.rootDir = options.rootDir ?? resolveKitRegistryRoot();
    this.now = options.now ?? (() => new Date());
    this.dailyLimit = options.dailyLimit ?? configuredDailyLimit();
    this.bindDailyLimit = options.bindDailyLimit ?? configuredBindDailyLimit();
    this.audit = options.audit ?? ((entry) => auditService.log(entry));
    this.durable = options.durable ?? isDurableKitRoot;
    this.noFollow = options.noFollowFlag ?? fsConstants.O_NOFOLLOW ?? 0;
  }

  /** Digests the latest listing skipped because they failed verification. */
  get skipped(): readonly string[] {
    return this.lastSkipped;
  }

  /** Binding ids or shards the latest binding scan skipped because they failed verification. */
  get skippedBindings(): readonly string[] {
    return this.lastSkippedBindings;
  }

  /** The registry's clock, shared by binding records and their projections. */
  timestamp(): Date {
    return this.now();
  }

  /** Binding events use the same audit sink as publications. */
  auditBinding(entry: AuditEntry): void {
    this.audit(entry);
  }

  // ── Reads ──────────────────────────────────────────────────────────

  /** The verified kit, or null when the digest is not published. Throws KitIntegrityError on bad bytes. */
  async get(kitDigest: string): Promise<KitView | null> {
    if (!isValidRegistryDigest(kitDigest)) {
      throw new KitRegistryError("invalid_digest", 400, "a kit digest is sha256: followed by 64 lowercase hex digits");
    }
    const entry = await this.readVerified(kitDigest);
    await this.readRetirement(kitDigest);
    return entry ? { kitDigest, manifest: entry.manifest, publishedAt: entry.record.publishedAt } : null;
  }

  /** The current retirement, read afresh; no server-side identity leaves the registry. */
  async retirement(kitDigest: string): Promise<KitRetirementView | null> {
    if (!isValidRegistryDigest(kitDigest)) {
      throw new KitRegistryError("invalid_digest", 400, "a kit digest is sha256: followed by 64 lowercase hex digits");
    }
    const record = await this.readRetirement(kitDigest);
    return record ? { retiredAt: record.retiredAt, successorKitDigest: record.successorKitDigest } : null;
  }

  /** Published kits matching every given filter, newest first (then by digest), read from the files now. */
  async list(filter: KitListFilter = {}): Promise<{ kits: KitSummary[]; total: number }> {
    const now = this.now().getTime();
    const full = now - this.lastFullPassAt >= KIT_LIST_FULL_PASS_MS;
    const entries = await this.scan(full);
    this.listed = entries;
    if (full) this.lastFullPassAt = now;
    const q = filter.q?.toLowerCase();
    const matching = [...entries.entries()]
      .filter(([, { summary, nameLower, descriptionLower }]) => {
        if (filter.csdUrl !== undefined && !summary.csdUrls.includes(filter.csdUrl)) return false;
        if (filter.deviceFamily !== undefined && !(summary.compatibility?.deviceFamilies ?? []).includes(filter.deviceFamily)) return false;
        if (filter.interface !== undefined && !(summary.compatibility?.interfaces ?? []).includes(filter.interface)) return false;
        if (q !== undefined && !nameLower.includes(q) && !descriptionLower.includes(q)) return false;
        return true;
      })
      .sort(([da, a], [db, b]) => {
        const byTime = Date.parse(b.summary.publishedAt) - Date.parse(a.summary.publishedAt);
        return byTime !== 0 ? byTime : da < db ? -1 : da > db ? 1 : 0;
      });
    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? 50;
    return { kits: matching.slice(offset, offset + limit).map(([, e]) => structuredClone(e.summary)), total: matching.length };
  }

  /** The recorded publisher of a published digest. Server-side only (ownership checks, audits). */
  async publisherOf(kitDigest: string): Promise<string | null> {
    if (!isValidRegistryDigest(kitDigest)) return null;
    return (await this.readVerified(kitDigest))?.record.publisher ?? null;
  }

  /** A verified binding and its withdrawal, or null when the binding is absent. */
  async readBinding(bindingId: string): Promise<KitBindingEntry | null> {
    if (!BINDING_ID.test(bindingId)) return null;
    const binding = await this.readBindingRecord("bindings", bindingId, BindingRecordSchema);
    if (!binding) return null;
    const withdrawal = await this.readBindingRecord("binding-withdrawals", bindingId, BindingWithdrawalRecordSchema);
    return { binding, withdrawal };
  }

  /** Verified bindings read from disk now, including any first withdrawal. */
  async listBindings(filter: { kitDigest?: string; kernelIds?: readonly string[] } = {}): Promise<KitBindingEntry[]> {
    const entries = await this.scanBindings();
    const kernels = filter.kernelIds === undefined ? null : new Set(filter.kernelIds);
    return entries.filter(({ binding }) =>
      (filter.kitDigest === undefined || binding.kitDigest === filter.kitDigest)
      && (kernels === null || kernels.has(binding.target.kernelId)));
  }

  /** Check the active tuple, claim quota and create on one write queue entry. */
  createBindingIfAbsent(input: CreateBindingInput, principal: string, now: Date): Promise<{ binding: KitBindingRecord; created: boolean }> {
    const run = this.queue.then(async () => {
      if (await this.readRetirement(input.kitDigest)) {
        throw new KitRegistryError("kit_retired", 409, "a retired kit cannot accept new bindings");
      }
      const existing = (await this.listBindings({ kitDigest: input.kitDigest, kernelIds: [input.target.kernelId] }))
        .filter(({ binding, withdrawal }) => withdrawal === null && binding.csdUrl === input.csdUrl
          && binding.target.capabilityId === input.target.capabilityId && binding.boundBy === input.boundBy)
        .map(({ binding }) => binding)
        .sort((a, b) => Date.parse(a.boundAt) - Date.parse(b.boundAt)
          || (a.bindingId < b.bindingId ? -1 : a.bindingId > b.bindingId ? 1 : 0))[0];
      if (existing) return { binding: existing, created: false };
      await this.ensureBindingWritesSupported();
      await this.claimQuota(principal.toLowerCase(), input.kitDigest, now, "binding-quota", this.bindDailyLimit,
        () => new KitRegistryError("bind_quota", 429, `at most ${this.bindDailyLimit} new bindings per principal per 24 hours`));
      return { binding: await this.createBinding(input), created: true };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Unqueued immutable create; production calls it only inside createBindingIfAbsent's queue entry. */
  private async createBinding(input: CreateBindingInput): Promise<KitBindingRecord> {
    await this.ensureBindingWritesSupported();
    const parsed = BindingRecordSchema.safeParse({
      schema: BINDING_SCHEMA,
      bindingId: `kb_${randomUUID().replaceAll("-", "")}`,
      boundAt: this.now().toISOString(),
      ...input,
    });
    if (!parsed.success) throw new KitRegistryError("invalid_binding", 400, "the binding record is invalid");
    const record = parsed.data;
    const dir = (await this.dirFor("bindings", record.bindingId.slice(3, 5), true))!;
    if (!(await this.createOnce(dir, `${record.bindingId}.json`, canonicalize(record)))) {
      throw new KitRegistryError("binding_exists", 409, "a binding with that id already exists");
    }
    const stored = await this.readBindingRecord("bindings", record.bindingId, BindingRecordSchema);
    if (!stored) throw new KitIntegrityError(record.bindingId, "the binding record vanished after it was written");
    return stored;
  }

  /** The first immutable withdrawal wins; subsequent calls return its original time. */
  withdrawBinding(input: WithdrawBindingInput): Promise<{ record: KitBindingWithdrawalRecord; created: boolean }> {
    const run = this.queue.then(async () => {
      await this.ensureBindingWritesSupported();
      const parsed = BindingWithdrawalRecordSchema.safeParse({
        schema: WITHDRAWAL_SCHEMA,
        withdrawnAt: this.now().toISOString(),
        ...input,
      });
      if (!parsed.success) throw new KitRegistryError("invalid_binding", 400, "the binding withdrawal record is invalid");
      const record = parsed.data;
      const dir = (await this.dirFor("binding-withdrawals", record.bindingId.slice(3, 5), true))!;
      const created = await this.createOnce(dir, `${record.bindingId}.json`, canonicalize(record));
      const stored = await this.readBindingRecord("binding-withdrawals", record.bindingId, BindingWithdrawalRecordSchema);
      if (!stored) throw new KitIntegrityError(record.bindingId, "the withdrawal record vanished after it was written");
      return { record: stored, created };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async ensureBindingWritesSupported(): Promise<void> {
    if (!this.durable()) {
      throw new KitRegistryError("registry_not_durable", 503, "the kit registry has no durable storage in this environment");
    }
    await this.ensureLinksSupported();
  }

  /** The recorded publisher may retire a version once; the first successor is immutable. */
  retire(kitDigest: string, principal: string, options: { successorKitDigest?: string } = {}): Promise<RetireResult> {
    const run = this.queue.then(async () => {
      if (!isValidRegistryDigest(kitDigest)) {
        throw new KitRegistryError("invalid_digest", 400, "a kit digest is sha256: followed by 64 lowercase hex digits");
      }
      if (typeof principal !== "string" || principal.trim() === "") {
        throw new KitRegistryError("missing_identity", 401, "retiring a kit needs an authenticated principal");
      }
      if (!this.durable()) {
        throw new KitRegistryError("registry_not_durable", 503, "the kit registry has no durable storage in this environment");
      }
      const parsed = RetireOptionsSchema.safeParse(options);
      if (!parsed.success) throw new KitRegistryError("invalid_body", 400, "retirement accepts only an optional successorKitDigest string");
      const kit = await this.readVerified(kitDigest);
      if (!kit) throw new KitRegistryError("not_found", 404, "no published kit has that digest");
      if (kit.record.publisher !== principal) {
        throw new KitRegistryError("not_kit_publisher", 403, "only this kit's recorded publisher may retire it");
      }
      const successorKitDigest = parsed.data.successorKitDigest ?? null;
      const result = (record: KitRetirementRecord, created: boolean): RetireResult => {
        if (record.successorKitDigest !== successorKitDigest) {
          throw new KitRegistryError("already_retired", 409, "the kit was already retired with a different successor");
        }
        return { kitDigest, successorKitDigest: record.successorKitDigest, retiredAt: record.retiredAt, created };
      };
      const existing = await this.readRetirement(kitDigest);
      if (existing) return result(existing, false);
      if (successorKitDigest !== null) {
        if (successorKitDigest === kitDigest) {
          throw new KitRegistryError("successor_not_a_fork", 422, "a kit cannot be its own successor");
        }
        const successor = isValidRegistryDigest(successorKitDigest) ? await this.readVerified(successorKitDigest) : null;
        if (!successor) throw new KitRegistryError("unknown_successor", 422, "successorKitDigest names no published kit");
        if (successor.manifest.parentKitDigest !== kitDigest) {
          throw new KitRegistryError("successor_not_a_fork", 422, "the successor must be a fork of the retiring kit");
        }
        if (successor.record.publisher !== principal) {
          throw new KitRegistryError("not_kit_publisher", 403, "the successor must have the same recorded publisher");
        }
      }
      await this.ensureLinksSupported();
      const record: KitRetirementRecord = {
        schema: RETIREMENT_SCHEMA, kitDigest, successorKitDigest,
        retiredBy: createHash("sha256").update(principal, "utf8").digest("hex"),
        retiredAt: this.now().toISOString(),
      };
      const { shard, name } = KitRegistry.nameOf(kitDigest);
      const dir = (await this.dirFor("retirements", shard, true))!;
      const created = await this.createOnce(dir, name, canonicalize(record));
      const winner = await this.readRetirement(kitDigest);
      if (!winner) throw new KitIntegrityError(kitDigest, "the retirement record vanished after it was written");
      const response = result(winner, created);
      if (created) {
        this.audit({
          eventType: "kit.retired", actor: principal, resourceType: "capability-kit", resourceId: kitDigest,
          action: "retire", metadata: { successorKitDigest },
        });
      }
      return response;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ── Publish ────────────────────────────────────────────────────────

  /**
   * Publish a complete kit for `publisher` (the authenticated principal). With
   * `forkOf`, the manifest's parentKitDigest must equal it and that kit must
   * exist. Re-publishing an existing digest is not an error: it returns the
   * existing publication (created: false), never re-stamps it, and costs no
   * quota.
   */
  publish(input: unknown, publisher: string, options: { forkOf?: string } = {}): Promise<PublishResult> {
    const run = this.queue.then(() => this.publishNow(input, publisher, options));
    // Serialize this process's publishes; a failed one doesn't block the next.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async publishNow(input: unknown, publisher: string, options: { forkOf?: string }): Promise<PublishResult> {
    if (typeof publisher !== "string" || publisher.trim() === "") {
      throw new KitRegistryError("missing_identity", 401, "publishing a kit needs an authenticated principal");
    }
    if (!this.durable()) {
      throw new KitRegistryError("registry_not_durable", 503, "the kit registry has no durable storage in this environment");
    }
    let manifest: CapabilityKitManifestV1;
    try {
      manifest = normalizeKitManifest(input);
    } catch (err) {
      const issues =
        err instanceof z.ZodError ? err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) : [{ path: "", message: "not a manifest" }];
      throw new KitRegistryError("invalid_manifest", 400, "the manifest is not a valid pcc.capability-kit/v1", { issues });
    }
    const completeness = validateKitCompleteness(manifest);
    if (!completeness.complete) {
      throw new KitRegistryError("incomplete_kit", 422, "only a complete, reusable kit can be published", { missing: completeness.missing });
    }
    const text = canonicalize(manifest);
    const bytes = utf8.encode(text);
    if (bytes.length > MAX_KIT_MANIFEST_BYTES) {
      throw new KitRegistryError("manifest_too_large", 413, `a kit manifest may be at most ${MAX_KIT_MANIFEST_BYTES} bytes`);
    }
    const kitDigest = await computeKitDigest(manifest);
    if (kitDigest !== sha256Digest(bytes)) throw new KitIntegrityError(kitDigest, "the digest does not cover the stored bytes");

    if (options.forkOf !== undefined) {
      if (!isValidRegistryDigest(options.forkOf)) {
        throw new KitRegistryError("invalid_digest", 400, "a kit digest is sha256: followed by 64 lowercase hex digits");
      }
      if (!(await this.readVerified(options.forkOf))) throw new KitRegistryError("not_found", 404, "no published kit has that digest");
      if (manifest.parentKitDigest !== options.forkOf) {
        throw new KitRegistryError("parent_mismatch", 400, "a fork's parentKitDigest must name the kit it forks");
      }
    }
    const parent = manifest.parentKitDigest === null ? null : await this.readVerified(manifest.parentKitDigest);
    if (manifest.parentKitDigest !== null && !parent) {
      throw new KitRegistryError("unknown_parent", 422, "parentKitDigest names no published kit");
    }

    // Read from the files, not a cache: another process may have published it.
    const existing = await this.readVerified(kitDigest);
    if (existing) return { kitDigest, created: false, publishedAt: existing.record.publishedAt };

    if (parent && parent.record.publisher !== publisher) {
      const license = parent.manifest.economics?.spdxLicense;
      if (!license || !isAllowedLicenseExpression(license)
        || license.match(/\(|\)|[^\s()]+/g)?.some((token) => token.startsWith("LicenseRef-"))
        || parent.manifest.economics?.rightsTermsHash !== undefined) {
        throw new KitRegistryError("fork_not_licensed", 403, "the parent kit does not grant an open license for this fork");
      }
      if (manifest.economics?.spdxLicense !== license) {
        throw new KitRegistryError("fork_license_changed", 422, "a fork must keep the parent kit's license unchanged");
      }
    }

    await this.ensureLinksSupported();
    const now = this.now();
    await this.claimQuota(publisher, kitDigest, now, "quota", this.dailyLimit,
      () => new KitRegistryError("publish_quota", 429, `at most ${this.dailyLimit} new kits per publisher per 24 hours`));
    await this.writeManifestOnce(kitDigest, bytes);
    const { record, created } = await this.writePublicationOnce({
      schema: PUBLICATION_SCHEMA,
      kitDigest,
      publisher,
      publishedAt: now.toISOString(),
    });
    if (created) {
      this.audit({
        eventType: options.forkOf !== undefined ? "kit.forked" : "kit.published",
        actor: publisher,
        resourceType: "capability-kit",
        resourceId: kitDigest,
        action: options.forkOf !== undefined ? "fork" : "publish",
        metadata: { parentKitDigest: manifest.parentKitDigest },
      });
    }
    return { kitDigest, created, publishedAt: record.publishedAt };
  }

  // ── Storage: exclusive creates, no symlinks ───────────────────────

  /** The configured root, created if absent and resolved once (the root itself may be a mount symlink). */
  private root(): Promise<string> {
    if (!this.realRoot) {
      this.realRoot = (async () => {
        await fs.mkdir(this.rootDir, { recursive: true });
        return fs.realpath(this.rootDir);
      })();
    }
    return this.realRoot;
  }

  /** `<root>/<area>/<shard>`; every component below the root must be a real directory, never a symlink. */
  private async dirFor(area: string, shard: string, create: boolean): Promise<string | null> {
    const root = await this.root();
    let dir = root;
    for (const part of [area, shard]) {
      dir = path.join(dir, part);
      if (create) await fs.mkdir(dir, { recursive: true }).catch((err) => (errnoOf(err) === "EEXIST" ? undefined : Promise.reject(err)));
      let st;
      try {
        st = await fs.lstat(dir);
      } catch (err) {
        if (errnoOf(err) === "ENOENT" && !create) return null;
        throw err;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new KitIntegrityError(`(${area}/${shard})`, "a registry directory is a symlink or not a directory");
    }
    return dir;
  }

  /** A file's bytes, opened without following a symlink; null when absent. Fails closed on a runtime without O_NOFOLLOW. */
  private async readNoFollow(dir: string, name: string, kitDigest: string): Promise<Uint8Array | null> {
    if (!this.noFollow) throw new KitIntegrityError(kitDigest, "this runtime cannot open a file without following a symlink");
    let handle;
    try {
      handle = await fs.open(path.join(dir, name), fsConstants.O_RDONLY | this.noFollow);
    } catch (err) {
      const code = errnoOf(err);
      if (code === "ENOENT") return null;
      if (code === "ELOOP" || code === "EMLINK") throw new KitIntegrityError(kitDigest, "a registry file is a symlink");
      throw err;
    }
    try {
      if (!(await handle.stat()).isFile()) throw new KitIntegrityError(kitDigest, "a registry file is not a regular file");
      return new Uint8Array(await handle.readFile());
    } finally {
      await handle.close();
    }
  }

  /** Create `<dir>/<name>` exclusively with `bytes`; false when it already exists. Never overwrites. */
  private async createOnce(dir: string, name: string, bytes: Uint8Array | string): Promise<boolean> {
    const tmp = path.join(dir, `.${name}.tmp-${randomUUID()}`);
    await fs.writeFile(tmp, bytes, { flag: "wx" });
    try {
      await fs.link(tmp, path.join(dir, name));
      return true;
    } catch (err) {
      if (errnoOf(err) === "EEXIST") return false;
      throw err;
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  /**
   * Probe once, before anything is written, that this runtime and volume can keep the registry
   * write-once and symlink-free: O_NOFOLLOW exists and hard links work. 503 if not (astra k1-511, k1b).
   */
  private async ensureLinksSupported(): Promise<void> {
    if (this.linksChecked) return;
    if (!this.noFollow) {
      throw new KitRegistryError("registry_unsupported_fs", 503, "this runtime has no O_NOFOLLOW, so the registry cannot refuse symlinks");
    }
    const root = await this.root();
    const probe = path.join(root, `.link-probe-${randomUUID()}`);
    try {
      await fs.writeFile(probe, "", { flag: "wx" });
      await fs.link(probe, `${probe}.link`);
    } catch (err) {
      throw new KitRegistryError("registry_unsupported_fs", 503, `the registry's volume cannot create hard links (${errnoOf(err) ?? "error"}), so it cannot publish write-once`);
    } finally {
      await fs.unlink(probe).catch(() => undefined);
      await fs.unlink(`${probe}.link`).catch(() => undefined);
    }
    this.linksChecked = true;
  }

  private static nameOf(kitDigest: string): { shard: string; name: string } {
    const hex = kitDigest.slice("sha256:".length);
    return { shard: hex.slice(0, 2), name: `${hex}.json` };
  }

  /** Store the manifest bytes once; an existing file for the digest must hold exactly these bytes. */
  private async writeManifestOnce(kitDigest: string, bytes: Uint8Array): Promise<void> {
    const { shard, name } = KitRegistry.nameOf(kitDigest);
    const dir = (await this.dirFor("manifests", shard, true))!;
    if (await this.createOnce(dir, name, bytes)) return;
    const stored = await this.readNoFollow(dir, name, kitDigest);
    if (!stored || stored.length !== bytes.length || stored.some((b, i) => b !== bytes[i])) {
      throw new KitIntegrityError(kitDigest, "different bytes are already stored under this digest");
    }
  }

  /** The first record for a digest wins; a later one never overwrites it. */
  private async writePublicationOnce(record: KitPublicationRecord): Promise<{ record: KitPublicationRecord; created: boolean }> {
    const { shard, name } = KitRegistry.nameOf(record.kitDigest);
    const dir = (await this.dirFor("publications", shard, true))!;
    const created = await this.createOnce(dir, name, canonicalize(record));
    const winner = await this.readPublication(record.kitDigest);
    if (!winner) throw new KitIntegrityError(record.kitDigest, "the publication record vanished after it was written");
    return { record: winner, created };
  }

  /**
   * Claim the principal's next quota slot, exactly across processes: claim n
   * (an exclusive create) needs claim n - limit to be at least 24 hours old.
   * A claim is spent even if the subsequent record write fails.
   */
  private async claimQuota(
    publisher: string, kitDigest: string, now: Date, area: string, limit: number, refused: () => KitRegistryError,
  ): Promise<void> {
    const owner = createHash("sha256").update(publisher, "utf8").digest("hex");
    const root = await this.root();
    const quotaDir = path.join(root, area);
    await fs.mkdir(quotaDir, { recursive: true });
    const dir = (await this.dirFor(area, owner, true))!;
    for (let attempt = 0; attempt < 16; attempt++) {
      let next = 0;
      for (const entry of await fs.readdir(dir)) {
        const m = CLAIM_NAME.exec(entry);
        if (m) next = Math.max(next, Number(m[1]) + 1);
      }
      const back = next - limit;
      if (back >= 0) {
        const old = await this.readNoFollow(dir, `${back}.json`, kitDigest);
        let claimedAt = Number.POSITIVE_INFINITY;
        try {
          if (old) claimedAt = Date.parse(ClaimSchema.parse(JSON.parse(strictUtf8.decode(old))).claimedAt);
        } catch {
          // a malformed claim counts as recent: fail closed
        }
        if (!(claimedAt <= now.getTime() - DAY_MS)) throw refused();
      }
      if (await this.createOnce(dir, `${next}.json`, canonicalize({ claimedAt: now.toISOString(), kitDigest }))) return;
      // Another process took claim `next`; look again.
    }
    throw area === "quota"
      ? new KitRegistryError("publish_busy", 503, "too many concurrent publishes for this publisher; retry")
      : new KitRegistryError("bind_busy", 503, "too many concurrent binding claims for this principal; retry");
  }

  /** Verify a binding record's UTF-8, schema, canonical bytes and file identity. */
  private async readBindingRecord<T extends { bindingId: string }>(area: string, bindingId: string, schema: z.ZodType<T>): Promise<T | null> {
    const dir = await this.dirFor(area, bindingId.slice(3, 5), false);
    if (!dir) return null;
    const raw = await this.readNoFollow(dir, `${bindingId}.json`, bindingId);
    if (!raw) return null;
    let text: string;
    let record: T;
    try {
      text = strictUtf8.decode(raw);
      record = schema.parse(JSON.parse(text));
    } catch {
      throw new KitIntegrityError(bindingId, "the binding record is malformed");
    }
    const canonical = utf8.encode(canonicalize(record));
    if (record.bindingId !== bindingId || raw.length !== canonical.length || raw.some((byte, i) => byte !== canonical[i])) {
      throw new KitIntegrityError(bindingId, "the binding record does not match its file identity or canonical form");
    }
    return record;
  }

  /** Scan bindings afresh and remember records or shards that fail verification. */
  private async scanBindings(): Promise<KitBindingEntry[]> {
    const entries: KitBindingEntry[] = [];
    const skipped: string[] = [];
    const area = path.join(await this.root(), "bindings");
    let st;
    try {
      st = await fs.lstat(area);
    } catch (err) {
      if (errnoOf(err) === "ENOENT") {
        this.lastSkippedBindings = skipped;
        return entries;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new KitIntegrityError("(bindings)", "a registry directory is a symlink or not a directory");
    for (const shard of (await fs.readdir(area)).sort()) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      let names: string[];
      try {
        const dir = await this.dirFor("bindings", shard, false);
        names = dir ? (await fs.readdir(dir)).sort() : [];
      } catch {
        skipped.push(`(bindings/${shard})`);
        continue;
      }
      for (const name of names) {
        const match = /^(kb_([0-9a-f]{32}))\.json$/.exec(name);
        if (!match || !match[2]!.startsWith(shard)) continue;
        const bindingId = match[1]!;
        try {
          const entry = await this.readBinding(bindingId);
          if (entry) entries.push(entry);
        } catch {
          skipped.push(bindingId);
        }
      }
    }
    this.lastSkippedBindings = skipped;
    return entries;
  }

  /** The publication record, or null when absent. Throws KitIntegrityError on a malformed record or a symlink. */
  private async readPublication(kitDigest: string): Promise<KitPublicationRecord | null> {
    const { shard, name } = KitRegistry.nameOf(kitDigest);
    const dir = await this.dirFor("publications", shard, false);
    if (!dir) return null;
    const raw = await this.readNoFollow(dir, name, kitDigest);
    if (!raw) return null;
    let text: string;
    let parsed: z.infer<typeof PublicationRecordSchema>;
    try {
      text = strictUtf8.decode(raw);
      parsed = PublicationRecordSchema.parse(JSON.parse(text));
    } catch {
      throw new KitIntegrityError(kitDigest, "the publication record is malformed");
    }
    if (parsed.kitDigest !== kitDigest || canonicalize(parsed) !== text) {
      throw new KitIntegrityError(kitDigest, "the publication record does not match its digest");
    }
    return parsed;
  }

  /** Every retirement read validates fresh bytes and file identity, including absent-record checks. */
  private async readRetirement(kitDigest: string): Promise<KitRetirementRecord | null> {
    const { shard, name } = KitRegistry.nameOf(kitDigest);
    const dir = await this.dirFor("retirements", shard, false);
    if (!dir) return null;
    const raw = await this.readNoFollow(dir, name, kitDigest);
    if (!raw) return null;
    let text: string;
    let record: KitRetirementRecord;
    try {
      text = strictUtf8.decode(raw);
      record = RetirementRecordSchema.parse(JSON.parse(text));
    } catch {
      throw new KitIntegrityError(kitDigest, "the retirement record is malformed");
    }
    if (record.kitDigest !== kitDigest || canonicalize(record) !== text || record.successorKitDigest === kitDigest) {
      throw new KitIntegrityError(kitDigest, "the retirement record does not match its digest or canonical form");
    }
    return record;
  }

  /** Read and verify one published kit; null when it is not published. */
  private async readVerified(kitDigest: string): Promise<IndexEntry | null> {
    const record = await this.readPublication(kitDigest);
    if (!record) return null;
    const { shard, name } = KitRegistry.nameOf(kitDigest);
    const dir = await this.dirFor("manifests", shard, false);
    const bytes = dir ? await this.readNoFollow(dir, name, kitDigest) : null;
    if (!bytes) throw new KitIntegrityError(kitDigest, "the manifest bytes are missing");
    if (sha256Digest(bytes) !== kitDigest) throw new KitIntegrityError(kitDigest, "the manifest bytes do not hash to their digest");
    let manifest: CapabilityKitManifestV1;
    let text: string;
    try {
      text = strictUtf8.decode(bytes);
      manifest = normalizeKitManifest(JSON.parse(text));
    } catch {
      throw new KitIntegrityError(kitDigest, "the stored manifest is not a valid kit");
    }
    // With the hash check above, this also proves computeKitDigest(manifest) === kitDigest.
    if (canonicalize(manifest) !== text) throw new KitIntegrityError(kitDigest, "the stored bytes are not the canonical manifest");
    return { record, manifest };
  }

  private listed: Map<string, ListedKit> = new Map();
  private lastFullPassAt: number = Number.NEGATIVE_INFINITY;

  private async fingerprint(kitDigest: string): Promise<string | null> {
    const { shard, name } = KitRegistry.nameOf(kitDigest);
    const parts: string[] = [];
    for (const area of ["publications", "manifests"]) {
      const dir = await this.dirFor(area, shard, false);
      if (!dir) return null;
      try {
        const st = await fs.lstat(path.join(dir, name), { bigint: true });
        if (!st.isFile()) return null;
        parts.push([st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":"));
      } catch (err) {
        if (errnoOf(err) === "ENOENT") return null;
        throw err;
      }
    }
    return parts.join("|");
  }

  // Size, inode and timestamp changes at the filesystem's grain are seen on the next call.
  // A same-size rewrite within one coarse timestamp tick waits for the 10-minute full pass
  // or get(), which always verifies. Registry writes only link new files, never rewrite them.
  /** Every published kit that verifies, read from the files now; failures are skipped and remembered. */
  private async scan(full: boolean): Promise<Map<string, ListedKit>> {
    const entries = new Map<string, ListedKit>();
    const skipped: string[] = [];
    const root = await this.root();
    const area = path.join(root, "publications");
    // The area itself must be a real directory before it is listed: a symlink here is refused, never read (astra k1b).
    let st;
    try {
      st = await fs.lstat(area);
    } catch (err) {
      if (errnoOf(err) === "ENOENT") {
        this.lastSkipped = skipped;
        return entries;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new KitIntegrityError("(publications)", "a registry directory is a symlink or not a directory");
    const shards = await fs.readdir(area);
    for (const shard of shards.sort()) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      let names: string[];
      try {
        const dir = await this.dirFor("publications", shard, false);
        names = dir ? (await fs.readdir(dir)).sort() : [];
      } catch {
        skipped.push(`(publications/${shard})`);
        continue;
      }
      for (const name of names) {
        const match = /^([0-9a-f]{64})\.json$/.exec(name);
        if (!match || !match[1]!.startsWith(shard)) continue;
        const kitDigest = `sha256:${match[1]}`;
        // Retirement is never cached, and a bad record is an integrity failure,
        // rather than one of the malformed publications the listing skips.
        if (await this.readRetirement(kitDigest)) continue;
        try {
          const fingerprint = await this.fingerprint(kitDigest);
          const previous = this.listed.get(kitDigest);
          if (!full && fingerprint !== null && previous?.fingerprint === fingerprint) {
            entries.set(kitDigest, previous);
            continue;
          }
          const entry = await this.readVerified(kitDigest);
          if (entry) entries.set(kitDigest, {
            // A file appearing during verification has no reusable pre-read fingerprint.
            fingerprint: fingerprint ?? "",
            summary: summarize(kitDigest, entry),
            nameLower: entry.manifest.name.toLowerCase(),
            descriptionLower: (entry.manifest.description ?? "").toLowerCase(),
          });
        } catch {
          skipped.push(kitDigest);
        }
      }
    }
    this.lastSkipped = skipped;
    return entries;
  }
}

function summarize(kitDigest: string, { record, manifest: m }: IndexEntry): KitSummary {
  return {
    kitDigest,
    name: m.name,
    version: m.version,
    parentKitDigest: m.parentKitDigest,
    csdUrls: m.capabilities.map((c) => c.csdUrl),
    ...(m.compatibility !== undefined ? { compatibility: m.compatibility } : {}),
    ...(m.declaredAssuranceTiers !== undefined ? { declaredAssuranceTiers: m.declaredAssuranceTiers } : {}),
    publishedAt: record.publishedAt,
  };
}

// ── Process singleton ──────────────────────────────────────────────

let registry: KitRegistry | null = null;

/** The process-wide registry (root resolved from the environment on first use). */
export function getKitRegistry(): KitRegistry {
  if (!registry) registry = new KitRegistry();
  return registry;
}

/** Test helper: reset the singleton, optionally to a replacement rooted in a temp dir. */
export function _resetKitRegistryForTests(replacement?: KitRegistry): void {
  registry = replacement ?? null;
}
