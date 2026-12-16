import { constants as fsConstants, promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import {
  ToolCatalogRegistrationSchema,
  type ToolCatalogEntry,
  type ToolCatalogRegistration,
} from "@pcc/spec";

/** Same byte and caller limits as the kit registry; deliberately no env overrides. */
export const MAX_TOOL_CATALOG_ENTRY_BYTES = 256 * 1024;
export const TOOL_CATALOG_REGISTER_DAILY_LIMIT = 20;
export const MAX_TOOL_CATALOG_FIELD_CHARS = 512;
export const MAX_TOOL_CATALOG_ENTRIES = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENTRY_ID = /^tool_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLAIM_NAME = /^(0|[1-9][0-9]{0,15})\.json$/;

/** Gateway storage bounds supplement the shared registration schema. */
export const CatalogRegistrationSchema = ToolCatalogRegistrationSchema.extend({
  packageName: ToolCatalogRegistrationSchema.shape.packageName.unwrap().max(MAX_TOOL_CATALOG_FIELD_CHARS).optional(),
  repoUrl: ToolCatalogRegistrationSchema.shape.repoUrl.max(MAX_TOOL_CATALOG_FIELD_CHARS),
  homepageUrl: ToolCatalogRegistrationSchema.shape.homepageUrl.unwrap().max(MAX_TOOL_CATALOG_FIELD_CHARS).optional(),
  maintainerDid: ToolCatalogRegistrationSchema.shape.maintainerDid.max(MAX_TOOL_CATALOG_FIELD_CHARS),
  capabilityTypes: z.array(z.string().min(1).max(MAX_TOOL_CATALOG_FIELD_CHARS)).min(1).max(50),
});

// Zod objects strip unknown keys, allowing a newer build's records to load after rollback.
const StoredEntrySchema = CatalogRegistrationSchema.extend({
  id: z.string().regex(ENTRY_ID),
  registeredAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  ownerHash: z.string().regex(/^[0-9a-f]{64}$/),
});
type StoredEntry = z.infer<typeof StoredEntrySchema>;

const ClaimSchema = z.object({
  claimedAt: z.string().datetime(),
  entryId: z.string().regex(ENTRY_ID),
}).strict();

export class ToolCatalogStoreError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = "ToolCatalogStoreError";
  }
}

export function resolveToolCatalogRoot(): string {
  return process.env.RAILWAY_VOLUME_MOUNT_PATH
    ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "tool-catalog")
    : path.join("./data", "tool-catalog");
}

export function isDurableToolCatalogRoot(): boolean {
  return process.env.NODE_ENV !== "production" || Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH);
}

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function publicEntry(record: StoredEntry): ToolCatalogEntry {
  const { ownerHash: _ownerHash, ...entry } = record;
  return entry;
}

/** One startup snapshot, updated only after a complete file has been renamed into place. */
export class ToolCatalogStore {
  private readonly rootDir: string;
  private readonly now: () => Date;
  private readonly log?: Pick<FastifyBaseLogger, "warn" | "error">;
  private readonly catalog = new Map<string, StoredEntry>();
  private loaded: Promise<void> | undefined;
  private unavailable = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    rootDir?: string;
    now?: () => Date;
    log?: Pick<FastifyBaseLogger, "warn" | "error">;
  } = {}) {
    this.rootDir = path.resolve(options.rootDir ?? resolveToolCatalogRoot());
    this.now = options.now ?? (() => new Date());
    this.log = options.log;
  }

  /** Repeated calls share the same load; requests never rescan the entry directory. */
  load(): Promise<void> {
    return this.loaded ??= this.loadOnce();
  }

  entries(): ToolCatalogEntry[] {
    // A deterministic tie break preserves paging across restarts, even for same-ms registrations.
    return Array.from(this.catalog.values())
      .sort((a, b) => a.registeredAt.localeCompare(b.registeredAt) || a.id.localeCompare(b.id))
      .map(publicEntry);
  }

  get(id: string): ToolCatalogEntry | undefined {
    const entry = this.catalog.get(id);
    return entry && publicEntry(entry);
  }

  findByPackageName(packageName: string): ToolCatalogEntry | undefined {
    const entry = Array.from(this.catalog.values()).find((e) => e.packageName === packageName);
    return entry && publicEntry(entry);
  }

  register(reg: ToolCatalogRegistration, principal: string): Promise<{ entry: ToolCatalogEntry; created: boolean }> {
    const run = this.queue.then(() => this.registerNow(reg, principal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async loadOnce(): Promise<void> {
    try {
      if (!(await this.checkedDirectory(this.rootDir, false))) return;
      const names = (await fs.readdir(this.rootDir)).sort();
      for (const name of names) {
        // In particular, never descend into quota or read its claim files as entries.
        if (!name.endsWith(".json")) continue;
        try {
          const record = StoredEntrySchema.parse(JSON.parse(await this.readFile(this.rootDir, name)));
          if (name !== `${record.id}.json`) throw new Error("entry filename does not match its id");
          if (this.catalog.size >= MAX_TOOL_CATALOG_ENTRIES) throw new Error("catalog entry limit exceeded");
          this.catalog.set(record.id, record);
        } catch {
          this.log?.warn({ file: name }, "skipping invalid tool catalog entry");
        }
      }
    } catch (error) {
      this.catalog.clear();
      this.unavailable = true;
      this.log?.error({ code: errnoOf(error) }, "tool catalog folder is unavailable");
    }
  }

  private async registerNow(reg: ToolCatalogRegistration, principal: string): Promise<{ entry: ToolCatalogEntry; created: boolean }> {
    if (typeof principal !== "string" || principal.trim() === "") {
      throw new ToolCatalogStoreError("missing_identity", 401, "registering a tool needs an authenticated principal");
    }
    if (!isDurableToolCatalogRoot()) {
      throw new ToolCatalogStoreError("catalog_not_durable", 503, "the tool catalog has no durable storage in this environment");
    }
    await this.load();
    if (this.unavailable) throw this.unavailableError();

    const ownerHash = createHash("sha256").update(principal, "utf8").digest("hex");
    const existing = Array.from(this.catalog.values()).find((entry) => reg.packageName
      ? entry.packageName === reg.packageName
      : entry.repoUrl === reg.repoUrl);
    if (existing && existing.ownerHash !== ownerHash) {
      throw new ToolCatalogStoreError("not_entry_owner", 403, "only the entry owner may update this tool");
    }
    if (!existing && this.catalog.size >= MAX_TOOL_CATALOG_ENTRIES) {
      throw new ToolCatalogStoreError("catalog_full", 503, "the tool catalog is full");
    }
    const now = this.now();
    const record: StoredEntry = {
      ...existing,
      ...reg,
      id: existing?.id ?? `tool_${randomUUID()}`,
      registeredAt: existing?.registeredAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
      ownerHash,
    };
    const bytes = JSON.stringify(record);
    if (Buffer.byteLength(bytes, "utf8") > MAX_TOOL_CATALOG_ENTRY_BYTES) {
      throw new ToolCatalogStoreError("entry_too_large", 413, `a tool catalog entry may be at most ${MAX_TOOL_CATALOG_ENTRY_BYTES} bytes`);
    }
    try {
      await this.checkedDirectory(this.rootDir, true);
      if (!existing) await this.claimQuota(ownerHash, record.id, now);
      await this.replaceEntry(record.id, bytes);
    } catch (error) {
      if (error instanceof ToolCatalogStoreError) throw error;
      this.log?.error({ code: errnoOf(error) }, "tool catalog write failed");
      throw this.unavailableError();
    }
    this.catalog.set(record.id, record);
    return { entry: publicEntry(record), created: existing === undefined };
  }

  private unavailableError(): ToolCatalogStoreError {
    return new ToolCatalogStoreError("catalog_unavailable", 503, "the tool catalog storage is unavailable");
  }

  /** Check every directory component with lstat; never follow a planted directory symlink. */
  private async checkedDirectory(dir: string, create: boolean): Promise<boolean> {
    if (!fsConstants.O_NOFOLLOW) throw new Error("this runtime cannot refuse symlinks");
    const absolute = path.resolve(dir);
    let current = path.parse(absolute).root;
    for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      let st;
      try {
        st = await fs.lstat(current);
      } catch (error) {
        if (errnoOf(error) !== "ENOENT") throw error;
        if (!create) return false;
        try {
          await fs.mkdir(current);
        } catch (mkdirError) {
          if (errnoOf(mkdirError) !== "EEXIST") throw mkdirError;
        }
        st = await fs.lstat(current);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("catalog directory is a symlink or not a directory");
    }
    return true;
  }

  /** Bounded regular-file reads, with both lstat and O_NOFOLLOW protection. */
  private async readFile(dir: string, name: string): Promise<string> {
    const filename = path.join(dir, name);
    const st = await fs.lstat(filename);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("catalog file is not a regular file");
    const handle = await fs.open(filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_TOOL_CATALOG_ENTRY_BYTES) throw new Error("invalid catalog file size or type");
      const bytes = Buffer.alloc(MAX_TOOL_CATALOG_ENTRY_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_TOOL_CATALOG_ENTRY_BYTES) throw new Error("catalog file is too large");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } finally {
      await handle.close();
    }
  }

  /** A temp file is exclusive, in the destination folder, and flushed before publication. */
  private async writeTemp(dir: string, bytes: string): Promise<string> {
    const filename = path.join(dir, `.tmp-${randomUUID()}`);
    const handle = await fs.open(filename, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(bytes, "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await fs.unlink(filename).catch(() => undefined);
      throw error;
    }
    try {
      await handle.close();
    } catch (error) {
      await fs.unlink(filename).catch(() => undefined);
      throw error;
    }
    return filename;
  }

  private async replaceEntry(id: string, bytes: string): Promise<void> {
    const destination = path.join(this.rootDir, `${id}.json`);
    try {
      const st = await fs.lstat(destination);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error("catalog destination is not a regular file");
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") throw error;
    }
    const temporary = await this.writeTemp(this.rootDir, bytes);
    try {
      await fs.rename(temporary, destination);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }

  /** Like kit-registry claimQuota: claim n needs claim n - limit to be at least 24h old. */
  private async claimQuota(ownerHash: string, entryId: string, now: Date): Promise<void> {
    const dir = path.join(this.rootDir, "quota", ownerHash);
    await this.checkedDirectory(dir, true);
    for (let attempt = 0; attempt < 16; attempt++) {
      let next = 0;
      for (const name of await fs.readdir(dir)) {
        const match = CLAIM_NAME.exec(name);
        if (match) next = Math.max(next, Number(match[1]) + 1);
      }
      if (!Number.isSafeInteger(next)) throw this.unavailableError();
      const back = next - TOOL_CATALOG_REGISTER_DAILY_LIMIT;
      if (back >= 0) {
        let claimedAt = Number.POSITIVE_INFINITY;
        try {
          const claim = ClaimSchema.parse(JSON.parse(await this.readFile(dir, `${back}.json`)));
          claimedAt = Date.parse(claim.claimedAt);
        } catch {
          // Missing, malformed or unsafe claims count as recent, as in the kit registry.
        }
        if (!(claimedAt <= now.getTime() - DAY_MS)) {
          throw new ToolCatalogStoreError("register_quota", 429, `at most ${TOOL_CATALOG_REGISTER_DAILY_LIMIT} new entries per caller per 24 hours`);
        }
      }
      const temporary = await this.writeTemp(dir, JSON.stringify({ claimedAt: now.toISOString(), entryId }));
      try {
        // Publishing a complete claim via an exclusive link also handles competing processes.
        await fs.link(temporary, path.join(dir, `${next}.json`));
        return;
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
      } finally {
        await fs.unlink(temporary).catch(() => undefined);
      }
    }
    throw this.unavailableError();
  }
}
