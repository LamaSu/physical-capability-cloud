import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCatalogEntry } from "@pcc/spec";
import { toolCatalogRoutes } from "../routes/tool-catalog.js";

const SAMPLE = {
  packageName: "@lamasu/trilobio-adapter",
  name: "Trilobio fleet-controller adapter",
  description: "Talks to a Trilobio fleet controller via tcode-api HTTP.",
  repoUrl: "https://github.com/LamaSu/trilobio-adapter",
  capabilityTypes: ["lab-automation/v1", "liquid-handling"],
  maintainerDid: "did:erc8004:0xLAMASU",
  license: "Apache-2.0",
  language: "typescript",
  status: "experimental" as const,
};

const SECOND_SAMPLE = {
  ...SAMPLE,
  packageName: "@lamasu/kernel-automata-linq",
  name: "Automata LINQ kernel",
  repoUrl: "https://github.com/LamaSu/kernel-automata-linq",
  capabilityTypes: ["lab-automation/v1"],
};

let temporaryRoot: string;
let rootDir: string;
let apps: FastifyInstance[];

function makeApp() {
  const app = Fastify({ logger: false });
  apps.push(app);
  void app.register(toolCatalogRoutes, { rootDir });
  return app;
}

async function register(app: FastifyInstance, payload = SAMPLE) {
  const response = await app.inject({
    method: "POST",
    url: "/api/tool-catalog/register",
    payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json<ToolCatalogEntry>();
}

async function files() {
  const names = (await fs.readdir(rootDir)).sort();
  return Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(rootDir, name), "utf8")]));
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "test");
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-tool-catalog-"));
  rootDir = path.join(temporaryRoot, "tool-catalog");
  apps = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(apps.map((app) => app.close()));
  await fs.rm(temporaryRoot, { recursive: true, force: true });
});

describe("durable tool catalog", () => {
  it("reloads two tools with identical list, filter, paging and detail responses after a restart", async () => {
    // A shared wall-clock tick must still preserve registration order on reload.
    vi.useFakeTimers({ toFake: ["Date"] });
    const firstApp = makeApp();
    const first = await register(firstApp);
    const second = await register(firstApp, SECOND_SAMPLE);
    const urls = [
      "/api/tool-catalog",
      "/api/tool-catalog?capabilityType=liquid-handling",
      "/api/tool-catalog?status=experimental&language=typescript&search=Trilobio",
      "/api/tool-catalog?offset=1&limit=1",
      "/api/tool-catalog/by-type/liquid-handling",
      `/api/tool-catalog/by-type/${encodeURIComponent("lab-automation/v1")}`,
      ...[first, second].flatMap((entry) => [
        `/api/tool-catalog/${entry.id}`,
        `/api/tool-catalog/${encodeURIComponent(entry.packageName!)}`,
      ]),
    ];
    const before = await Promise.all(urls.map(async (url) => {
      const response = await firstApp.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      return response.json();
    }));
    expect((await fs.readdir(rootDir)).sort()).toEqual([`${first.id}.json`, `${second.id}.json`].sort());
    for (const entry of [first, second]) {
      expect(JSON.parse(await fs.readFile(path.join(rootDir, `${entry.id}.json`), "utf8"))).toEqual(entry);
    }
    await firstApp.close();

    const restartedApp = makeApp();
    for (const [index, url] of urls.entries()) {
      const response = await restartedApp.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(before[index]);
    }

    const updated = await restartedApp.inject({
      method: "POST",
      url: "/api/tool-catalog/register",
      payload: { ...SAMPLE, description: "updated desc", status: "beta" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      id: first.id,
      registeredAt: first.registeredAt,
      description: "updated desc",
      status: "beta",
    });
    const thirdApp = makeApp();
    expect((await thirdApp.inject({ method: "GET", url: `/api/tool-catalog/${first.id}` })).json()).toEqual(updated.json());
  });

  it("serves an update only after its same-folder temporary file is renamed", async () => {
    const app = makeApp();
    const entry = await register(app);
    const originalRename = fs.rename.bind(fs);
    let releaseRename!: () => void;
    let renameStarted!: () => void;
    const started = new Promise<void>((resolve) => { renameStarted = resolve; });
    const released = new Promise<void>((resolve) => { releaseRename = resolve; });
    const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async (source, destination) => {
      expect(path.dirname(String(source))).toBe(rootDir);
      expect(String(destination)).toBe(path.join(rootDir, `${entry.id}.json`));
      expect(String(source)).not.toBe(String(destination));
      renameStarted();
      await released;
      await originalRename(source, destination);
    });
    const pending = app.inject({
      method: "POST",
      url: "/api/tool-catalog/register",
      payload: { ...SAMPLE, description: "updated desc" },
    });

    try {
      await started;
      const during = await app.inject({ method: "GET", url: `/api/tool-catalog/${entry.id}` });
      expect(during.json()).toEqual(entry);
      expect(JSON.parse(await fs.readFile(path.join(rootDir, `${entry.id}.json`), "utf8"))).toEqual(entry);
    } finally {
      releaseRename();
    }
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(rename).toHaveBeenCalledOnce();
    expect((await app.inject({ method: "GET", url: `/api/tool-catalog/${entry.id}` })).json()).toEqual(response.json());
    expect((await fs.readdir(rootDir))).toEqual([`${entry.id}.json`]);
  });

  it("keeps old live and durable entries when an update or creation cannot be renamed", async () => {
    const app = makeApp();
    const entry = await register(app);
    const before = await files();
    const rename = vi.spyOn(fs, "rename");

    for (const payload of [{ ...SAMPLE, description: "updated desc" }, SECOND_SAMPLE]) {
      rename.mockRejectedValueOnce(new Error("rename failed"));
      const response = await app.inject({ method: "POST", url: "/api/tool-catalog/register", payload });
      expect(response.statusCode).toBe(500);
      expect(response.json().error).toBe("catalog_write_failed");
      expect((await app.inject({ method: "GET", url: "/api/tool-catalog" })).json().entries).toEqual([entry]);
      expect(await files()).toEqual(before);
    }
    const restartedApp = makeApp();
    expect((await restartedApp.inject({ method: "GET", url: "/api/tool-catalog" })).json().entries).toEqual([entry]);
  });

  it("keeps concurrent registrations of one package as a single durable upsert", async () => {
    const app = makeApp();
    const responses = await Promise.all([SAMPLE, { ...SAMPLE, description: "updated desc" }].map((payload) =>
      app.inject({ method: "POST", url: "/api/tool-catalog/register", payload }),
    ));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 201]);
    const created = responses.find((response) => response.statusCode === 201)!.json<ToolCatalogEntry>();
    const updated = responses.find((response) => response.statusCode === 200)!.json<ToolCatalogEntry>();
    expect(updated.id).toBe(created.id);
    expect(updated.registeredAt).toBe(created.registeredAt);
    expect((await fs.readdir(rootDir))).toEqual([`${created.id}.json`]);
    const restartedApp = makeApp();
    expect((await restartedApp.inject({ method: "GET", url: "/api/tool-catalog" })).json().entries).toEqual([updated]);
  });

  it("preserves the old entry after a temporary-file write fails and allows a successful retry", async () => {
    const app = makeApp();
    const entry = await register(app);
    const before = await files();
    const originalOpen = fs.open.bind(fs);
    let failWrite = true;
    vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      const handle = await originalOpen(file, flags, mode);
      if (failWrite && String(file).includes(".tmp-")) {
        failWrite = false;
        vi.spyOn(handle, "writeFile").mockRejectedValueOnce(new Error("write failed"));
      }
      return handle;
    });
    const payload = { ...SAMPLE, description: "updated desc" };

    const failed = await app.inject({ method: "POST", url: "/api/tool-catalog/register", payload });
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toBe("catalog_write_failed");
    expect((await app.inject({ method: "GET", url: `/api/tool-catalog/${entry.id}` })).json()).toEqual(entry);
    expect(await files()).toEqual(before);

    const retry = await app.inject({ method: "POST", url: "/api/tool-catalog/register", payload });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ id: entry.id, registeredAt: entry.registeredAt, description: payload.description });
    const restartedApp = makeApp();
    expect((await restartedApp.inject({ method: "GET", url: `/api/tool-catalog/${entry.id}` })).json()).toEqual(retry.json());
  });

  it.each([
    ["malformed JSON", () => "{"],
    ["null", () => "null"],
    ["missing status", (entry: ToolCatalogEntry) => {
      const { status: _status, ...rest } = entry;
      return JSON.stringify(rest);
    }],
    ["wrong registration field type", (entry: ToolCatalogEntry) => JSON.stringify({ ...entry, capabilityTypes: SAMPLE.capabilityTypes[0] })],
    ["invalid registration field", (entry: ToolCatalogEntry) => JSON.stringify({ ...entry, repoUrl: "" })],
    ["invalid registration timestamp", (entry: ToolCatalogEntry) => JSON.stringify({ ...entry, registeredAt: "" })],
    ["missing update timestamp", (entry: ToolCatalogEntry) => {
      const { updatedAt: _updatedAt, ...rest } = entry;
      return JSON.stringify(rest);
    }],
    ["invalid live count", (entry: ToolCatalogEntry) => JSON.stringify({ ...entry, liveOperatorCount: -1 })],
    ["invalid id", (entry: ToolCatalogEntry) => JSON.stringify({ ...entry, id: `${entry.id}/` })],
  ])("skips and logs %s without rewriting or removing the file", async (_label, corrupt) => {
    const app = makeApp();
    const entry = await register(app);
    const good = await register(app, SECOND_SAMPLE);
    const filename = `${entry.id}.json`;
    const badBytes = corrupt(entry);
    await fs.writeFile(path.join(rootDir, filename), badBytes);
    const restartedApp = makeApp();
    const warn = vi.spyOn(restartedApp.log, "warn");

    const response = await restartedApp.inject({ method: "GET", url: "/api/tool-catalog" });
    expect(response.statusCode).toBe(200);
    expect(response.json().entries).toEqual([good]);
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.some((call) => JSON.stringify(call).includes(filename))).toBe(true);
    expect(await fs.readFile(path.join(rootDir, filename), "utf8")).toBe(badBytes);
    expect((await fs.readdir(rootDir)).sort()).toEqual([filename, `${good.id}.json`].sort());
  });

  it("skips a valid entry stored under another entry's filename", async () => {
    const app = makeApp();
    const entry = await register(app);
    const other = await register(app, SECOND_SAMPLE);
    const filename = `${entry.id}.json`;
    const bytes = JSON.stringify(other);
    await fs.writeFile(path.join(rootDir, filename), bytes);
    const restartedApp = makeApp();
    const warn = vi.spyOn(restartedApp.log, "warn");

    expect((await restartedApp.inject({ method: "GET", url: "/api/tool-catalog" })).json().entries).toEqual([other]);
    expect(warn.mock.calls.some((call) => JSON.stringify(call).includes(filename))).toBe(true);
    expect(await fs.readFile(path.join(rootDir, filename), "utf8")).toBe(bytes);
  });

  it("refuses entry symlinks on reload and update while leaving their temporary-tree target unchanged", async () => {
    const app = makeApp();
    const entry = await register(app);
    const filename = `${entry.id}.json`;
    const entryPath = path.join(rootDir, filename);
    const targetPath = path.join(temporaryRoot, filename);
    await fs.copyFile(entryPath, targetPath);
    const before = await fs.readFile(targetPath, "utf8");
    await fs.unlink(entryPath);
    await fs.symlink(targetPath, entryPath);
    const restartedApp = makeApp();
    const warn = vi.spyOn(restartedApp.log, "warn");

    expect((await restartedApp.inject({ method: "GET", url: "/api/tool-catalog" })).json().entries).toEqual([]);
    expect(warn.mock.calls.some((call) => JSON.stringify(call).includes(filename))).toBe(true);
    const update = await app.inject({
      method: "POST",
      url: "/api/tool-catalog/register",
      payload: { ...SAMPLE, description: "updated desc" },
    });
    expect(update.statusCode).toBe(500);
    expect(update.json().error).toBe("catalog_write_failed");
    expect((await app.inject({ method: "GET", url: `/api/tool-catalog/${entry.id}` })).json()).toEqual(entry);
    expect((await fs.lstat(entryPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(targetPath, "utf8")).toBe(before);
  });

  it("skips non-file entries without traversing or removing them", async () => {
    const app = makeApp();
    const entry = await register(app);
    const filename = `${entry.id}.json`;
    const entryPath = path.join(rootDir, filename);
    await fs.unlink(entryPath);
    await fs.mkdir(entryPath);
    const nestedPath = path.join(entryPath, filename);
    const bytes = JSON.stringify(entry);
    await fs.writeFile(nestedPath, bytes);
    const restartedApp = makeApp();
    const warn = vi.spyOn(restartedApp.log, "warn");

    expect((await restartedApp.inject({ method: "GET", url: "/api/tool-catalog" })).json().entries).toEqual([]);
    expect(warn.mock.calls.some((call) => JSON.stringify(call).includes(filename))).toBe(true);
    expect((await fs.lstat(entryPath)).isDirectory()).toBe(true);
    expect(await fs.readFile(nestedPath, "utf8")).toBe(bytes);
  });

  it("rejects registration in production without a volume while keeping reads available", async () => {
    const app = makeApp();
    const entry = await register(app);
    const before = await files();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RAILWAY_VOLUME_MOUNT_PATH", "");
    const restartedApp = makeApp();

    for (const payload of [{ ...SAMPLE, description: "updated desc" }, SECOND_SAMPLE]) {
      const response = await restartedApp.inject({ method: "POST", url: "/api/tool-catalog/register", payload });
      expect(response.statusCode).toBe(503);
      expect(response.json().error).toBe("catalog_not_durable");
    }
    for (const url of [
      "/api/tool-catalog",
      "/api/tool-catalog/by-type/liquid-handling",
      `/api/tool-catalog/${entry.id}`,
      `/api/tool-catalog/${encodeURIComponent(SAMPLE.packageName)}`,
    ]) {
      expect((await restartedApp.inject({ method: "GET", url })).statusCode).toBe(200);
    }
    expect(await files()).toEqual(before);
  });

  it("keeps the bounty ephemeral without adding or changing catalog files", async () => {
    const app = makeApp();
    await register(app);
    const before = await files();
    const response = await app.inject({
      method: "POST",
      url: "/api/tool-catalog/bounty",
      payload: {
        capabilityType: "lab-automation/v1",
        description: "Need automated plating for screening 96-well plates.",
        budgetUSD: 500,
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ persisted: false, notified: false, funded: false });
    expect(await files()).toEqual(before);
    const restartedApp = makeApp();
    expect((await restartedApp.inject({ method: "GET", url: `/api/tool-catalog/${response.json().bountyId}` })).statusCode).toBe(404);
    expect(await files()).toEqual(before);
  });
});
