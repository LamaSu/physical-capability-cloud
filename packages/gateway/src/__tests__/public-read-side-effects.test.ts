import Fastify, { type FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalize } from "@pcc/spec";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { KitRegistry, _resetKitRegistryForTests } from "../services/kit-registry.js";
import { _resetRegistrySnapshotStoreForTests } from "../services/registry-snapshot-store.js";
import { initJobOffersStore, _resetJobOffersStoreForTests, type SqliteDatabaseLike } from "../services/job-offers-store.js";

let app: FastifyInstance;
let root: string;
let registry: KitRegistry;
let kitDigest: string;
let raw: SqliteDatabaseLike;
const digest = (character: string) => `sha256:${character.repeat(64)}`;

// All records and identities in this file are synthetic fixtures.
const publisher = ["read-publisher", "example.invalid"].join("@");
const completeKit = {
  schema: "pcc.capability-kit/v1", name: "Read serial dilution", version: "1.0.0", parentKitDigest: null,
  capabilities: [{ csdUrl: "pcc://capabilities/liquid-handling/v1", capabilityContractDigest: digest("a") }],
  artifacts: [
    { role: "method", name: "method.py", mediaType: "text/x-python", digest: digest("1") },
    { role: "tests", name: "checks.json", mediaType: "application/json", digest: digest("5") },
    { role: "install-recipe", name: "INSTALL.md", mediaType: "text/markdown", digest: digest("6") },
    { role: "provenance-recipe", name: "provenance.json", mediaType: "application/json", digest: digest("7") },
  ],
  economics: { spdxLicense: "Apache-2.0" },
};

beforeAll(async () => {
  root = await fs.mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "public-reads-"));
  vi.stubEnv("DATABASE_URL", join(root, "database", "pcc.sqlite"));
  vi.stubEnv("PCC_DB_PATH", join(root, "database", "pcc.sqlite"));
  vi.stubEnv("PCC_REGISTRY_SNAPSHOT_DIR", join(root, "snapshots"));
  vi.stubEnv("PCC_CSD_PERSIST", "true");
  initStore({ seed: false });
  raw = (getStore().db as any).$client;
  _resetRegistrySnapshotStoreForTests();
  registry = new KitRegistry({ rootDir: join(root, "kits"), durable: () => true, audit: () => undefined });
  _resetKitRegistryForTests(registry);
  kitDigest = (await registry.publish(completeKit, publisher)).kitDigest;

  const repos = getRepos();
  const now = new Date().toISOString();
  repos.kernels.insert({ id: "read-kernel", name: "Read kernel", operatorAddress: publisher,
    location: { lat: 47.6204931, lng: -122.3492447 }, physicalAddress: "Synthetic workshop", maxAssuranceTier: 1,
    publicKey: "synthetic-key", status: "online", registeredAt: now, lastHeartbeat: now, version: "1.0.0" });
  repos.capabilities.insert({ id: "read-capability", kernelId: "read-kernel", type: "3d-printing", name: "Read sample",
    materials: ["PLA"], assuranceTiers: [0, 1], pricing: { currency: "USDC", baseCost: "1", minimum: "1" },
    availability: {}, location: { lat: 47.6204931, lng: -122.3492447 }, queueDepth: 0 });
  repos.registrations.insert({ id: "read-operator", name: "Read operator", category: "3d-printing", manufacturer: "Synthetic",
    model: "Sample", photos: [], capabilities: [], spaceRequirements: {},
    pricing: { currency: "USDC", baseCost: "1", minimum: "1" },
    operator: { walletAddress: "0x" + "56".repeat(20), displayName: "Sample", certifications: [], trainingAcknowledgments: {} },
    status: "active", createdAt: now });
  repos.ratings.insert({ id: "read-rating", operatorId: "read-operator", jobId: "synthetic-job", buyerId: "synthetic-buyer",
    rating: 5, comment: null, createdAt: now });
  const offers = initJobOffersStore({ sqlite: raw });
  expect((await offers.create({ id: "read-offer", capabilityType: "public.sample", requirements: { items: ["sample"] },
    pricing: { amount: 1, currency: "USD", model: "fixed" }, posterDid: publisher })).ok).toBe(true);

  app = Fastify({ logger: false });
  const [gate, caps, kernels, graph, templates, snapshots, kits, cards, operators, jobs, dht, waitlist, health] = await Promise.all([
    import("../middleware/api-gate.js"), import("../routes/capabilities.js"), import("../routes/kernels.js"),
    import("../routes/graph-search.js"), import("../routes/orchestrator-templates.js"), import("../routes/registry-snapshot.js"),
    import("../routes/kits.js"), import("../routes/well-known.js"), import("../routes/operators-public.js"),
    import("../routes/job-offers.js"), import("../routes/dht-ws.js"), import("../routes/waitlist.js"), import("../routes/health.js"),
  ]);
  await app.register(gate.apiGate);
  for (const plugin of [caps.capabilityRoutes, kernels.kernelRoutes, graph.graphSearchRoutes, templates.orchestratorTemplatesRoutes,
    snapshots.registrySnapshotRoutes, kits.kitRoutes, cards.wellKnownRoutes, operators.operatorsPublicRoutes,
    jobs.jobOffersRoutes, dht.dhtWebSocketRoutes, waitlist.waitlistRoutes, health.healthRoutes]) await app.register(plugin);
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  closeStore();
  _resetJobOffersStoreForTests();
  _resetKitRegistryForTests();
  _resetRegistrySnapshotStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function rowCounts(): Record<string, number> {
  const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name,
    (raw.prepare(`SELECT count(*) AS count FROM "${name.replaceAll('"', '""')}"`).get() as { count: number }).count]));
}

type Entry = { kind: "directory" } | { kind: "file"; bytes: string; mtime: string };
async function files(): Promise<Record<string, Entry>> {
  const result: Record<string, Entry> = {};
  async function visit(relative: string): Promise<void> {
    const absolute = join(root, relative);
    const stat = await fs.lstat(absolute, { bigint: true });
    if (stat.isDirectory()) {
      result[relative] = { kind: "directory" };
      for (const name of (await fs.readdir(absolute)).sort()) await visit(relative ? `${relative}/${name}` : name);
    } else {
      expect(stat.isFile(), absolute).toBe(true);
      result[relative] = { kind: "file", bytes: (await fs.readFile(absolute)).toString("base64"), mtime: stat.mtimeNs.toString() };
    }
  }
  await visit("");
  return result;
}

function unchangedFiles(actual: Record<string, Entry>, expected: Record<string, Entry>, label: string) {
  expect.soft(Object.keys(actual).sort(), `${label}: paths`).toEqual(Object.keys(expected).sort());
  for (const [name, entry] of Object.entries(expected)) {
    const found = actual[name];
    expect.soft(found?.kind, `${label}: ${name}: kind`).toBe(entry.kind);
    if (entry.kind === "file" && found?.kind === "file") {
      expect.soft(found.bytes === entry.bytes, `${label}: ${name}: bytes`).toBe(true);
      expect.soft(found.mtime, `${label}: ${name}: modification time`).toBe(entry.mtime);
    }
  }
}

describe("anonymous reads preserve stored state", () => {
  it("leaves all tables and files unchanged except the first snapshot artifact", async () => {
    const initialCounts = rowCounts();
    for (const table of ["api_keys", "jobs"]) expect(initialCounts[table], table).toBe(0);
    expect(initialCounts).not.toHaveProperty("users");
    expect(initialCounts.shop_kernels).toBe(1);
    expect(initialCounts.capabilities).toBe(1);
    expect(initialCounts.machine_registrations).toBe(1);
    expect(initialCounts.operator_ratings).toBe(1);
    expect(initialCounts.job_offers).toBe(1);

    const urls = [
      "/api/capabilities", "/api/capabilities/search?q=Read", "/api/capabilities/search?q=",
      "/api/capabilities/read-capability", "/api/capabilities/read-capability/button?format=json",
      "/api/capabilities/read-capability/td", "/api/capabilities/types", "/api/capabilities/templates",
      "/api/capabilities/graph-stats", "/api/orchestrator/templates", "/api/capabilities/templates/match",
      "/api/compose/registry-snapshot", "/api/kits", `/api/kits/${kitDigest}`, "/api/kernels",
      "/api/kernels/read-kernel/agent-card.json", "/api/operators/read-operator/ratings",
      "/api/job-offers/open?capabilityType=public.sample", "/api/job-offers/read-offer", "/api/dht/query",
      "/api/job-offers/healthz", "/api/waitlist/count", "/api/health",
    ];
    for (const url of urls) {
      const beforeCounts = rowCounts();
      const beforeFiles = await files();
      const response = await app.inject(url === "/api/capabilities/templates/match"
        ? { method: "POST", url, payload: { input: "3d printing shop" } } : { method: "GET", url });
      expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
      const body = response.json();
      if (url === "/api/capabilities") expect(body.items.map((item: any) => item.id)).toEqual(["read-capability"]);
      if (url === "/api/kernels") expect(body.kernels.map((item: any) => item.id)).toEqual(["read-kernel"]);
      if (url === "/api/kits") expect(body.kits.map((item: any) => item.kitDigest)).toEqual([kitDigest]);
      if (url.includes("/ratings")) expect(body.recent.length).toBeGreaterThan(0);
      if (url.startsWith("/api/job-offers/open?")) expect(body.offers.map((item: any) => item.id)).toEqual(["read-offer"]);
      expect.soft(rowCounts(), `${url}: table counts`).toEqual(beforeCounts);
      const afterFiles = await files();

      if (url === "/api/compose/registry-snapshot") {
        expect(body.registryDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
        const hex = body.registryDigest.slice("sha256:".length);
        const shard = `snapshots/${hex.slice(0, 2)}`;
        const file = `${shard}/${hex}.json`;
        expect(beforeFiles).not.toHaveProperty("snapshots");
        expect.soft(Object.keys(afterFiles).filter((name) => !(name in beforeFiles)).sort(), `${url}: created paths`)
          .toEqual(["snapshots", shard, file].sort());
        unchangedFiles(Object.fromEntries(Object.entries(afterFiles).filter(([name]) => name in beforeFiles)), beforeFiles, url);
        expect(afterFiles.snapshots).toEqual({ kind: "directory" });
        expect(afterFiles[shard]).toEqual({ kind: "directory" });
        const artifact = afterFiles[file];
        expect(artifact.kind).toBe("file");
        if (artifact.kind !== "file") throw new Error("Snapshot must be a regular file");
        const bytes = Buffer.from(artifact.bytes, "base64");
        expect(bytes.toString()).toBe(canonicalize(body.snapshot));
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(hex);

        const reads = vi.spyOn(fs, "readFile");
        try {
          const repeat = await app.inject({ method: "GET", url });
          expect(repeat.statusCode, repeat.body).toBe(200);
          expect(repeat.json().registryDigest).toBe(body.registryDigest);
          expect(reads).toHaveBeenCalledWith(join(root, file));
          expect.soft(rowCounts(), `${url}: repeated table counts`).toEqual(beforeCounts);
          unchangedFiles(await files(), afterFiles, `${url}: repeated file state`);
          const historical = await app.inject({ method: "GET", url: `${url}/${body.registryDigest}` });
          expect(historical.statusCode, historical.body).toBe(200);
          expect(historical.json().snapshot).toEqual(body.snapshot);
          expect.soft(rowCounts(), `${url}/digest: table counts`).toEqual(beforeCounts);
          unchangedFiles(await files(), afterFiles, `${url}/digest: file state`);
        } finally {
          reads.mockRestore();
        }
      } else {
        unchangedFiles(afterFiles, beforeFiles, url);
      }
    }
    expect.soft(rowCounts(), "all anonymous reads: table counts").toEqual(initialCounts);
    for (const table of ["api_keys", "jobs"]) expect(rowCounts()[table], table).toBe(0);
    expect(rowCounts()).not.toHaveProperty("users");
  });

  it.each(["capabilities", "kits", "kernels"] as const)("returns an error when the %s store throws", async (resource) => {
    const fail = () => { throw new Error("Synthetic store unavailable"); };
    const spy = resource === "kits" ? vi.spyOn(registry, "list").mockImplementation(fail)
      : resource === "capabilities" ? vi.spyOn(getRepos().capabilities, "findAll").mockImplementation(fail)
      : vi.spyOn(getRepos().kernels, "findAll").mockImplementation(fail);
    try {
      const response = await app.inject({ method: "GET", url: `/api/${resource}` });
      expect(spy).toHaveBeenCalled();
      expect(response.statusCode, response.body).toBeGreaterThanOrEqual(500);
      expect(response.statusCode).toBeLessThan(600);
      expect(response.json()).toHaveProperty("error");
    } finally {
      spy.mockRestore();
    }
  });
});
