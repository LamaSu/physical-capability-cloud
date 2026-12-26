import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCatalogEntry, ToolCatalogRegistration } from "@pcc/spec";
import { toolCatalogRoutes } from "../routes/tool-catalog.js";
import {
  MAX_TOOL_CATALOG_ENTRIES,
  MAX_TOOL_CATALOG_ENTRY_BYTES,
  MAX_TOOL_CATALOG_FIELD_CHARS,
  TOOL_CATALOG_REGISTER_DAILY_LIMIT,
  ToolCatalogStore,
} from "../services/tool-catalog-store.js";

const OWNER = "catalog-owner";
const OTHER = "catalog-other-caller";
const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP = "2026-01-01T00:00:00.000Z";
const SAMPLE: ToolCatalogRegistration = {
  packageName: "@catalog/adapter",
  name: "Catalog adapter",
  description: "Connects an instrument to a kernel.",
  repoUrl: "https://example.invalid/catalog/adapter",
  capabilityTypes: ["lab-automation/v1", "liquid-handling"],
  maintainerDid: "did:pcc:catalog-maintainer",
  status: "experimental",
};

let tempDir: string;
let rootDir: string;
const apps: ReturnType<typeof Fastify>[] = [];

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(tmpdir(), "pcc-tool-catalog-store-"));
  rootDir = path.join(tempDir, "catalog");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", "");
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(tempDir, { recursive: true, force: true });
});

function makeApp(options: {
  operatorId?: string | null;
  userId?: string;
  useDefaultRoot?: boolean;
  /** False models a caller whose operatorId/userId is only named, with nothing proven. */
  proven?: boolean;
} = {}) {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async function STAND_IN_apiGate(req) {
    const identity = req as typeof req & { operatorId?: string; userId?: string; provenWallet?: string };
    const operatorId = options.operatorId === undefined ? OWNER : options.operatorId;
    if (operatorId !== null) identity.operatorId = operatorId;
    if (options.userId !== undefined) identity.userId = options.userId;
    const proven = operatorId ?? options.userId;
    if (options.proven !== false && proven) identity.provenWallet = proven;
  });
  void app.register(toolCatalogRoutes, options.useDefaultRoot ? {} : { rootDir });
  apps.push(app);
  return app;
}

function registration(index: number): ToolCatalogRegistration {
  return {
    ...SAMPLE,
    packageName: `@catalog/adapter-${index}`,
    repoUrl: `https://example.invalid/catalog/adapter-${index}`,
  };
}

function register(app: ReturnType<typeof Fastify>, payload: ToolCatalogRegistration = SAMPLE) {
  return app.inject({ method: "POST", url: "/api/tool-catalog/register", payload });
}

function hash(principal: string) {
  return createHash("sha256").update(principal, "utf8").digest("hex");
}

async function seed(index = 0, extra: Record<string, unknown> = {}) {
  const entry: ToolCatalogEntry = {
    ...registration(index),
    id: `tool_${randomUUID()}`,
    registeredAt: STAMP,
    updatedAt: STAMP,
  };
  const file = path.join(rootDir, `${entry.id}.json`);
  const bytes = JSON.stringify({ ...entry, ownerHash: hash(OWNER), ...extra });
  await fs.mkdir(rootDir, { recursive: true });
  await fs.writeFile(file, bytes);
  return { entry, file, bytes };
}

async function entryFiles(dir = rootDir) {
  return (await fs.readdir(dir)).filter((name) => /^tool_.*\.json$/.test(name));
}

describe("durable tool catalog routes", () => {
  it("restores all lookup responses with the same identifiers and timestamps", async () => {
    const first = makeApp();
    const a = await register(first);
    const b = await register(first, {
      ...registration(1),
      capabilityTypes: ["lab-automation/v1"],
    });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    const paths = [
      "/api/tool-catalog",
      "/api/tool-catalog?capabilityType=liquid-handling",
      "/api/tool-catalog?offset=1&limit=1",
      "/api/tool-catalog/by-type/liquid-handling",
      "/api/tool-catalog/by-type/lab-automation%2Fv1",
      `/api/tool-catalog/${a.json().id}`,
      `/api/tool-catalog/${b.json().id}`,
      `/api/tool-catalog/${encodeURIComponent(SAMPLE.packageName!)}`,
      `/api/tool-catalog/${encodeURIComponent(registration(1).packageName!)}`,
    ];
    const before = await Promise.all(paths.map((url) => first.inject({ method: "GET", url })));
    await first.close();
    const second = makeApp();
    const after = await Promise.all(paths.map((url) => second.inject({ method: "GET", url })));
    for (let index = 0; index < paths.length; index++) {
      expect(after[index].statusCode).toBe(before[index].statusCode);
      expect(after[index].json()).toEqual(before[index].json());
      expect(after[index].body).not.toContain("ownerHash");
    }
    const files = await entryFiles();
    expect(files.sort()).toEqual([`${a.json().id}.json`, `${b.json().id}.json`].sort());
    for (const filename of files) {
      const raw = await fs.readFile(path.join(rootDir, filename), "utf8");
      expect(JSON.parse(raw).ownerHash).toBe(hash(OWNER));
      expect(raw).not.toContain(OWNER);
    }
  });

  it("loads the directory once for each route registration", async () => {
    await fs.mkdir(rootDir);
    const readdir = vi.spyOn(fs, "readdir");
    const first = makeApp();
    await first.ready();
    const { entry } = await seed();
    expect((await first.inject("/api/tool-catalog")).json().total).toBe(0);
    expect(readdir.mock.calls.filter(([dir]) => String(dir) === rootDir)).toHaveLength(1);
    const second = makeApp();
    expect((await second.inject("/api/tool-catalog")).json().entries).toEqual([entry]);
    expect(readdir.mock.calls.filter(([dir]) => String(dir) === rootDir)).toHaveLength(2);
  });

  it("uses the existing durable volume setting without a route override", async () => {
    vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", tempDir);
    vi.stubEnv("NODE_ENV", "production");
    const response = await register(makeApp({ useDefaultRoot: true }));
    expect(response.statusCode).toBe(201);
    expect(await entryFiles(path.join(tempDir, "tool-catalog"))).toEqual([
      `${response.json().id}.json`,
    ]);
  });

  it("refuses production writes without a durable mount while keeping reads available", async () => {
    const { entry } = await seed();
    vi.stubEnv("NODE_ENV", "production");
    const app = makeApp();
    const response = await register(app, registration(1));
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toBe("catalog_not_durable");
    expect((await app.inject("/api/tool-catalog")).json().entries).toEqual([entry]);
    expect(await entryFiles()).toEqual([`${entry.id}.json`]);
    expect(await fs.readdir(rootDir)).toEqual([`${entry.id}.json`]);
  });

  it("requires an authenticated principal before writing", async () => {
    const app = makeApp({ operatorId: null });
    const response = await register(app);
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toBe("missing_identity");
    expect((await app.inject("/api/tool-catalog")).json().total).toBe(0);
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it("an operatorId or userId that is only named owns nothing: the write needs a proven identity", async () => {
    for (const app of [makeApp({ operatorId: OWNER, proven: false }), makeApp({ operatorId: null, userId: OWNER, proven: false })]) {
      const response = await register(app);
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toBe("missing_identity");
    }
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it("the owner is the proven wallet, carried by a key or by a session", async () => {
    const first = await register(makeApp({ operatorId: OWNER, userId: OTHER }));
    expect(first.statusCode).toBe(201);
    const second = makeApp({ operatorId: null, userId: OWNER });
    const update = await register(second, { ...SAMPLE, description: "Updated metadata." });
    expect(update.statusCode).toBe(200);
    expect(update.json().id).toBe(first.json().id);
    expect(update.json().registeredAt).toBe(first.json().registeredAt);
    expect(update.json()).not.toHaveProperty("ownerHash");
    const raw = JSON.parse(await fs.readFile(path.join(rootDir, `${first.json().id}.json`), "utf8"));
    expect(raw.ownerHash).toBe(hash(OWNER));
  });

  it.each(["packageName", "repoUrl"] as const)("refuses another caller's update matched by %s", async (match) => {
    const payload = { ...SAMPLE };
    if (match === "repoUrl") delete payload.packageName;
    const first = await register(makeApp(), payload);
    expect(first.statusCode).toBe(201);
    const file = path.join(rootDir, `${first.json().id}.json`);
    const bytes = await fs.readFile(file, "utf8");
    const other = makeApp({ operatorId: OTHER });
    const denied = await register(other, { ...payload, description: "Unowned update." });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe("not_entry_owner");
    expect(await fs.readFile(file, "utf8")).toBe(bytes);
    expect((await other.inject(`/api/tool-catalog/${first.json().id}`)).json()).toEqual(first.json());
    expect((await fs.readdir(path.join(rootDir, "quota"))).sort()).toEqual([hash(OWNER)]);
  });

  it.each(["packageName", "repoUrl", "homepageUrl", "maintainerDid", "capabilityTypes"] as const)(
    "accepts %s at the character cap and rejects one character beyond it",
    async (field) => {
      expect(MAX_TOOL_CATALOG_FIELD_CHARS).toBe(512);
      const value = (length: number) => field === "repoUrl" || field === "homepageUrl"
        ? `https://example.invalid/${"x".repeat(length - "https://example.invalid/".length)}`
        : "x".repeat(length);
      const payload = (length: number): ToolCatalogRegistration => ({
        ...SAMPLE,
        [field]: field === "capabilityTypes" ? [value(length)] : value(length),
      });
      const app = makeApp();
      const accepted = await register(app, payload(MAX_TOOL_CATALOG_FIELD_CHARS));
      expect(accepted.statusCode).toBe(201);
      const denied = await register(app, payload(MAX_TOOL_CATALOG_FIELD_CHARS + 1));
      expect(denied.statusCode).toBe(400);
      expect(denied.json().error).toBe("validation_failed");
      expect((await app.inject("/api/tool-catalog")).json().entries).toEqual([accepted.json()]);
      expect(await entryFiles()).toHaveLength(1);
    },
  );

  it("keeps the new-entry quota across a restart without charging owner updates", async () => {
    expect(TOOL_CATALOG_REGISTER_DAILY_LIMIT).toBe(20);
    const first = makeApp();
    const initial = await register(first, registration(0));
    expect(initial.statusCode).toBe(201);
    for (let index = 1; index < TOOL_CATALOG_REGISTER_DAILY_LIMIT; index++) {
      expect((await register(first, registration(index))).statusCode).toBe(201);
    }
    await first.close();
    const second = makeApp();
    const update = await register(second, { ...registration(0), description: "Owner refresh." });
    expect(update.statusCode).toBe(200);
    expect(update.json().id).toBe(initial.json().id);
    expect(update.json().registeredAt).toBe(initial.json().registeredAt);
    const refused = await register(second, registration(TOOL_CATALOG_REGISTER_DAILY_LIMIT));
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("register_quota");
    expect((await second.inject("/api/tool-catalog")).json().total).toBe(TOOL_CATALOG_REGISTER_DAILY_LIMIT);
    const claimDir = path.join(rootDir, "quota", hash(OWNER));
    const claims = await fs.readdir(claimDir);
    expect(claims).toHaveLength(TOOL_CATALOG_REGISTER_DAILY_LIMIT);
    for (const claim of claims) {
      const raw = await fs.readFile(path.join(claimDir, claim), "utf8");
      expect(JSON.parse(raw).claimedAt).toBeDefined();
      expect(raw).not.toContain(OWNER);
    }
    const separateCaller = await register(makeApp({ operatorId: OTHER }), registration(100));
    expect(separateCaller.statusCode).toBe(201);
  });

  it("allows the entry at the total cap and refuses the next without writing", async () => {
    expect(MAX_TOOL_CATALOG_ENTRIES).toBe(1_000);
    await Promise.all(Array.from({ length: MAX_TOOL_CATALOG_ENTRIES - 1 }, (_, index) => seed(index)));
    const app = makeApp();
    const last = await register(app, registration(MAX_TOOL_CATALOG_ENTRIES));
    expect(last.statusCode).toBe(201);
    const before = (await fs.readdir(rootDir)).sort();
    const claims = await fs.readdir(path.join(rootDir, "quota", hash(OWNER)));
    const refused = await register(app, registration(MAX_TOOL_CATALOG_ENTRIES + 1));
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toBe("catalog_full");
    expect((await app.inject("/api/tool-catalog")).json().total).toBe(MAX_TOOL_CATALOG_ENTRIES);
    expect((await fs.readdir(rootDir)).sort()).toEqual(before);
    expect(await fs.readdir(path.join(rootDir, "quota", hash(OWNER)))).toEqual(claims);
    expect((await register(app, { ...registration(MAX_TOOL_CATALOG_ENTRIES), description: "Owner refresh." })).statusCode).toBe(200);
    expect(await entryFiles()).toHaveLength(MAX_TOOL_CATALOG_ENTRIES);
  });

  it("keeps the previous entry in memory and on disk when the atomic rename fails", async () => {
    const app = makeApp();
    const first = await register(app);
    expect(first.statusCode).toBe(201);
    const file = path.join(rootDir, `${first.json().id}.json`);
    const before = await fs.readFile(file, "utf8");
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("write unavailable"), { code: "EIO" }));
    const refused = await register(app, { ...SAMPLE, description: "Failed refresh." });
    expect(refused.statusCode).toBeGreaterThanOrEqual(500);
    expect(refused.json().error).toBeDefined();
    expect(rename).toHaveBeenCalled();
    rename.mockRestore();
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect((await app.inject(`/api/tool-catalog/${first.json().id}`)).json()).toEqual(first.json());
    expect(await entryFiles()).toHaveLength(1);
  });

  it("serves the old entry until its flushed temporary file is renamed into place", async () => {
    const app = makeApp();
    const first = await register(app);
    expect(first.statusCode).toBe(201);
    const synced = new Set<string>();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      const filename = String(args[0]);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        await sync();
        synced.add(filename);
      });
      return handle;
    });
    const rename = fs.rename.bind(fs);
    let release!: () => void;
    let reached!: () => void;
    const renamed = new Promise<void>((resolve) => { reached = resolve; });
    const allowed = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      expect(path.dirname(String(from))).toBe(rootDir);
      expect(path.dirname(String(to))).toBe(rootDir);
      expect(synced.has(String(from))).toBe(true);
      reached();
      await allowed;
      return rename(from, to);
    });
    const pending = register(app, { ...SAMPLE, description: "Published refresh." });
    try {
      await renamed;
      expect((await app.inject(`/api/tool-catalog/${first.json().id}`)).json()).toEqual(first.json());
    } finally {
      release();
    }
    const updated = await pending;
    expect(updated.statusCode).toBe(200);
    expect((await app.inject(`/api/tool-catalog/${first.json().id}`)).json()).toEqual(updated.json());
  });
});

describe("tool catalog file loading", () => {
  it("drops unknown fields on load without rewriting the stored file", async () => {
    const { entry, file, bytes } = await seed(0, { futureField: { version: 2 } });
    const app = makeApp();
    expect((await app.inject(`/api/tool-catalog/${entry.id}`)).json()).toEqual(entry);
    expect(await fs.readFile(file, "utf8")).toBe(bytes);
  });

  it("skips and logs invalid entries by filename without deleting or rewriting them", async () => {
    const { entry } = await seed();
    const invalidName = `tool_${randomUUID()}.json`;
    const invalid = "{\"name\":false}";
    await fs.writeFile(path.join(rootDir, invalidName), invalid);
    const log = { warn: vi.fn(), error: vi.fn() };
    const store = new ToolCatalogStore({ rootDir, log });
    await store.load();
    expect(store.entries()).toEqual([entry]);
    expect(JSON.stringify(log.warn.mock.calls)).toContain(invalidName);
    expect(await fs.readFile(path.join(rootDir, invalidName), "utf8")).toBe(invalid);
  });

  it("accepts a stored file at the byte cap and skips one byte beyond it", async () => {
    expect(MAX_TOOL_CATALOG_ENTRY_BYTES).toBe(256 * 1024);
    const accepted = await seed(0);
    const oversized = await seed(1);
    await fs.writeFile(accepted.file, accepted.bytes.padEnd(MAX_TOOL_CATALOG_ENTRY_BYTES, " "));
    await fs.writeFile(oversized.file, oversized.bytes.padEnd(MAX_TOOL_CATALOG_ENTRY_BYTES + 1, " "));
    const log = { warn: vi.fn(), error: vi.fn() };
    const store = new ToolCatalogStore({ rootDir, log });
    await store.load();
    expect(store.entries()).toEqual([accepted.entry]);
    expect(JSON.stringify(log.warn.mock.calls)).toContain(path.basename(oversized.file));
    expect((await fs.stat(accepted.file)).size).toBe(MAX_TOOL_CATALOG_ENTRY_BYTES);
    expect((await fs.stat(oversized.file)).size).toBe(MAX_TOOL_CATALOG_ENTRY_BYTES + 1);
  });

  it("never loads quota claim files as catalog entries", async () => {
    const { entry, bytes } = await seed();
    const dir = path.join(rootDir, "quota", hash(OWNER));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "0.json"), bytes);
    await fs.unlink(path.join(rootDir, `${entry.id}.json`));
    const open = vi.spyOn(fs, "open");
    const readFile = vi.spyOn(fs, "readFile");
    const app = makeApp();
    expect((await app.inject("/api/tool-catalog")).json().total).toBe(0);
    expect(open.mock.calls.some(([filename]) => String(filename).includes(`${path.sep}quota${path.sep}`))).toBe(false);
    expect(readFile.mock.calls.some(([filename]) => String(filename).includes(`${path.sep}quota${path.sep}`))).toBe(false);
  });

  it("refuses a symlinked entry without following or changing its target", async () => {
    const { entry, file, bytes } = await seed();
    const target = path.join(tempDir, "entry-target.json");
    await fs.rename(file, target);
    await fs.symlink(target, file);
    const app = makeApp();
    expect((await app.inject("/api/tool-catalog")).json().total).toBe(0);
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe(bytes);
    expect((await app.inject(`/api/tool-catalog/${entry.id}`)).statusCode).toBe(404);
  });

  it.each(["file", "symlink"] as const)("starts with an empty unavailable catalog when the root is a %s", async (kind) => {
    const target = path.join(tempDir, "root-target");
    if (kind === "file") await fs.writeFile(rootDir, "unavailable");
    else {
      await fs.mkdir(target);
      await fs.symlink(target, rootDir);
    }
    const app = makeApp();
    await expect(app.ready()).resolves.toBeDefined();
    expect((await app.inject("/api/tool-catalog")).json().total).toBe(0);
    const refused = await register(app);
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toBe("catalog_unavailable");
    if (kind === "file") expect(await fs.readFile(rootDir, "utf8")).toBe("unavailable");
    else expect(await fs.readdir(target)).toEqual([]);
  });

  it("starts and refuses writes when directory reading fails with EACCES", async () => {
    const { file, bytes } = await seed();
    const read = vi.spyOn(fs, "readdir").mockRejectedValueOnce(Object.assign(new Error("unreadable directory"), { code: "EACCES" }));
    const app = makeApp();
    await expect(app.ready()).resolves.toBeDefined();
    expect(read).toHaveBeenCalled();
    read.mockRestore();
    expect((await app.inject("/api/tool-catalog")).json().total).toBe(0);
    const refused = await register(app);
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toBe("catalog_unavailable");
    expect(await fs.readFile(file, "utf8")).toBe(bytes);
  });

  it("refuses a symlink in the quota path without writing into its target", async () => {
    await fs.mkdir(rootDir);
    const target = path.join(tempDir, "quota-target");
    await fs.mkdir(target);
    await fs.symlink(target, path.join(rootDir, "quota"));
    const refused = await register(makeApp());
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toBe("catalog_unavailable");
    expect(await fs.readdir(target)).toEqual([]);
    expect(await entryFiles()).toEqual([]);
  });
});

describe("rolling registration claims", () => {
  it("caps stored bytes at the boundary and preserves the old entry on an oversized update", async () => {
    // Exercise the store's byte guard directly: route validation already bounds
    // individual fields, so ordinary valid HTTP registrations are much smaller.
    const store = new ToolCatalogStore({ rootDir });
    await store.load();
    const initial = await store.register(SAMPLE, OWNER);
    const file = path.join(rootDir, `${initial.entry.id}.json`);
    const initialBytes = await fs.readFile(file, "utf8");
    const overhead = Buffer.byteLength(initialBytes) - SAMPLE.description.length;
    const atLimit = { ...SAMPLE, description: "x".repeat(MAX_TOOL_CATALOG_ENTRY_BYTES - overhead) };
    const accepted = await store.register(atLimit, OWNER);
    expect(accepted.created).toBe(false);
    expect((await fs.stat(file)).size).toBe(MAX_TOOL_CATALOG_ENTRY_BYTES);
    const before = await fs.readFile(file, "utf8");
    await expect(store.register({ ...atLimit, description: `${atLimit.description}x` }, OWNER)).rejects.toMatchObject({
      status: 413,
      code: "entry_too_large",
    });
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(store.get(initial.entry.id)).toEqual(accepted.entry);
    expect(await fs.readdir(path.join(rootDir, "quota", hash(OWNER)))).toHaveLength(1);
  });

  it("keeps a full rolling day across stores and frees the oldest slot exactly after 24 hours", async () => {
    let time = Date.parse(STAMP);
    const now = () => new Date(time);
    const first = new ToolCatalogStore({ rootDir, now });
    await first.load();
    for (let index = 0; index < TOOL_CATALOG_REGISTER_DAILY_LIMIT; index++) {
      await first.register(registration(index), OWNER);
    }
    const second = new ToolCatalogStore({ rootDir, now });
    await second.load();
    time += DAY_MS - 1;
    await expect(second.register(registration(100), OWNER)).rejects.toMatchObject({
      status: 429,
      code: "register_quota",
    });
    time += 1;
    expect((await second.register(registration(100), OWNER)).created).toBe(true);
    expect(await fs.readdir(path.join(rootDir, "quota", hash(OWNER)))).toHaveLength(TOOL_CATALOG_REGISTER_DAILY_LIMIT + 1);
  });
});
