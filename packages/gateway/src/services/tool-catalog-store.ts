/** Per-app tool catalog, loaded from one JSON file per entry on the kit registry's volume. */
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ToolCatalogRegistrationSchema,
  type ToolCatalogEntry,
  type ToolCatalogRegistration,
} from "@pcc/spec";

const TOOL_ID = /^tool_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EntrySchema = ToolCatalogRegistrationSchema.extend({
  // Defaults belong to registration input; a stored entry must have its status.
  status: ToolCatalogRegistrationSchema.shape.status.removeDefault(),
  id: z.string().regex(TOOL_ID),
  registeredAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  liveOperatorCount: z.number().int().nonnegative().optional(),
}).strict();

export function resolveToolCatalogRoot(): string {
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    return path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "tool-catalog");
  }
  return path.join("./data", "tool-catalog");
}

export function isDurableToolCatalogRoot(): boolean {
  return process.env.NODE_ENV !== "production" || Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH);
}

export class ToolCatalogStoreError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = "ToolCatalogStoreError";
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export class ToolCatalogStore {
  private readonly entries = new Map<string, ToolCatalogEntry>();
  private realRoot: string | undefined;
  private lastRegisteredAt = -Infinity;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly rootDir = resolveToolCatalogRoot()) {}

  /** Every route registration creates a store and scans disk afresh. Reads never create files. */
  async load(onInvalidEntry: (filename: string, error: unknown) => void): Promise<void> {
    const root = await this.root(false);
    if (!root) return;
    const loaded: ToolCatalogEntry[] = [];
    for (const filename of await fs.readdir(root)) {
      try {
        loaded.push(await this.readEntry(root, filename));
      } catch (error) {
        onInvalidEntry(filename, error);
      }
    }
    loaded.sort((a, b) => Date.parse(a.registeredAt) - Date.parse(b.registeredAt) || a.id.localeCompare(b.id));
    for (const entry of loaded) {
      this.entries.set(entry.id, entry);
      this.lastRegisteredAt = Math.max(this.lastRegisteredAt, Date.parse(entry.registeredAt));
    }
  }

  values(): IterableIterator<ToolCatalogEntry> {
    return this.entries.values();
  }

  get(id: string): ToolCatalogEntry | undefined {
    return this.entries.get(id);
  }

  findByPackageName(packageName: string): ToolCatalogEntry | undefined {
    return Array.from(this.entries.values()).find((entry) => entry.packageName === packageName);
  }

  /** Serialize lookup, persistence and publication, including concurrent registrations of one package. */
  register(reg: ToolCatalogRegistration): Promise<{ entry: ToolCatalogEntry; created: boolean }> {
    const run = this.queue.then(async () => {
      if (!isDurableToolCatalogRoot()) {
        throw new ToolCatalogStoreError("catalog_not_durable", 503, "The tool catalog has no durable storage in this environment");
      }
      const existing = reg.packageName
        ? this.findByPackageName(reg.packageName)
        : Array.from(this.entries.values()).find((entry) => entry.repoUrl === reg.repoUrl);
      // Keep insertion order across restarts even when the clock has not advanced.
      const timestamp = new Date(Math.max(Date.now(), this.lastRegisteredAt + 1)).toISOString();
      const entry: ToolCatalogEntry = existing
        ? { ...existing, ...reg, updatedAt: timestamp }
        : { ...reg, id: `tool_${randomUUID()}`, registeredAt: timestamp, updatedAt: timestamp };
      await this.write(entry);
      this.entries.set(entry.id, entry);
      this.lastRegisteredAt = Math.max(this.lastRegisteredAt, Date.parse(entry.registeredAt));
      return { entry, created: !existing };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Resolve a configured mount symlink once; refuse later symlinks at the resolved directory. */
  private async root(create: boolean): Promise<string | null> {
    if (!this.realRoot) {
      if (create) await fs.mkdir(this.rootDir, { recursive: true });
      try {
        this.realRoot = await fs.realpath(this.rootDir);
      } catch (error) {
        if (!create && isMissing(error)) return null;
        throw error;
      }
    }
    const stat = await fs.lstat(this.realRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Tool catalog root is a symlink or not a directory");
    }
    return this.realRoot;
  }

  private async readEntry(root: string, filename: string): Promise<ToolCatalogEntry> {
    if (!filename.endsWith(".json") || !TOOL_ID.test(filename.slice(0, -5))) {
      throw new Error("Invalid tool catalog filename");
    }
    if (!fsConstants.O_NOFOLLOW) throw new Error("This runtime cannot refuse file symlinks");
    const file = path.join(root, filename);
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Catalog entry is not a regular file");
    const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Catalog entry is not a regular file");
      const entry = EntrySchema.parse(JSON.parse(await handle.readFile("utf8")));
      if (filename !== `${entry.id}.json`) throw new Error("Catalog filename does not match its entry id");
      return entry;
    } finally {
      await handle.close();
    }
  }

  private async write(entry: ToolCatalogEntry): Promise<void> {
    const root = (await this.root(true))!;
    const filename = `${entry.id}.json`;
    // Never overwrite a file that was corrupted or replaced with a symlink.
    try {
      await this.readEntry(root, filename);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const temporary = path.join(root, `.${filename}.tmp-${randomUUID()}`);
    let created = false;
    try {
      const handle = await fs.open(temporary, "wx");
      created = true;
      try {
        await handle.writeFile(JSON.stringify(entry), "utf8");
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, path.join(root, filename));
    } finally {
      // Only this write's exclusively created temporary file may be removed.
      if (created) await fs.unlink(temporary).catch(() => undefined);
    }
  }
}
