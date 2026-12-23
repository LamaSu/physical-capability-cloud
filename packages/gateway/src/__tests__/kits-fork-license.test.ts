import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { type CapabilityKitManifestV1 } from "@pcc/spec";
import { initStore, closeStore } from "../db.js";
import { KitRegistry } from "../services/kit-registry.js";
import { kitRoutes } from "../routes/kits.js";

const P = "publisher-p@fork-license.test";
const Q = "publisher-q@fork-license.test";
const H = (c: string) => `sha256:${c.repeat(64)}`;
const hash = (principal: string) => createHash("sha256").update(principal).digest("hex");
const FORK_PATHS = ["fork", "publish"] as const;
type ForkPath = typeof FORK_PATHS[number];
const roots: string[] = [];
const apps: FastifyInstance[] = [];
let now: Date;

function kit(overrides: Partial<CapabilityKitManifestV1> = {}): CapabilityKitManifestV1 {
  return {
    schema: "pcc.capability-kit/v1", name: "Fork license test kit", version: "1.0.0", parentKitDigest: null,
    capabilities: [{ csdUrl: "pcc://capabilities/liquid-handling/v1", capabilityContractDigest: H("a") }],
    artifacts: [
      { role: "method", name: "method.py", mediaType: "text/x-python", digest: H("1") },
      { role: "tests", name: "tests.json", mediaType: "application/json", digest: H("2") },
      { role: "install-recipe", name: "INSTALL.md", mediaType: "text/markdown", digest: H("3") },
      { role: "provenance-recipe", name: "provenance.json", mediaType: "application/json", digest: H("4") },
    ], economics: { spdxLicense: "Apache-2.0" }, declaredAssuranceTiers: [1], ...overrides,
  };
}

beforeEach(() => {
  now = new Date("2026-12-20T12:00:00.000Z");
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_NETWORK", "base-sepolia");
  initStore({ seed: false });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  closeStore();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function appFor(registry: KitRegistry, principal = P) {
  const app = Fastify({ logger: false });
  for (const field of ["operatorId", "apiKeyId"]) app.decorateRequest(field, null);
  app.addHook("onRequest", async (req) => Object.assign(req, {
    operatorId: principal, apiKeyId: `synthetic-key-${principal}`,
  }));
  await app.register(kitRoutes, { registry, callerScopes: () => ["template_author"] });
  await app.ready();
  apps.push(app);
  return app;
}

function privateResponse<T extends { body: string }>(response: T): T {
  for (const principal of [P, Q]) {
    expect(response.body).not.toContain(principal);
    expect(response.body).not.toContain(hash(principal));
  }
  return response;
}

async function post(app: FastifyInstance, url: string, payload: CapabilityKitManifestV1 | Record<string, never>) {
  return privateResponse(await app.inject({ method: "POST", url, payload }));
}

async function get(app: FastifyInstance, url: string) {
  return privateResponse(await app.inject(url));
}

const fork = (app: FastifyInstance, route: ForkPath, manifest: CapabilityKitManifestV1) =>
  post(app, route === "fork" ? `/api/kits/${manifest.parentKitDigest}/fork` : "/api/kits", manifest);
const detail = (app: FastifyInstance, digest: string) => get(app, `/api/kits/${digest}`);
const manifestPath = (root: string, digest: string) => {
  const hex = digest.slice("sha256:".length);
  return path.join(root, "manifests", hex.slice(0, 2), `${hex}.json`);
};

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function visit(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(file);
      else files[path.relative(root, file)] = await fs.readFile(file, "utf8");
    }
  }
  await visit(root);
  return files;
}

async function fixture(economics: CapabilityKitManifestV1["economics"] = { spdxLicense: "Apache-2.0" }) {
  const rootDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "kit-fork-license-"));
  roots.push(rootDir);
  const audit = vi.fn();
  const registry = new KitRegistry({ rootDir, now: () => now, durable: () => true, audit });
  const p = await appFor(registry);
  const q = await appFor(registry, Q);
  const published = await post(p, "/api/kits", kit({ economics }));
  expect(published.statusCode).toBe(201);
  return { registry, rootDir, audit, p, q, kitDigest: published.json().kitDigest as string };
}

async function expectRefusal(f: Awaited<ReturnType<typeof fixture>>, route: ForkPath,
  manifest: CapabilityKitManifestV1, status: number, error: string) {
  // A fresh registry must refuse before its first filesystem probe or quota claim,
  // even when no quota is available. The snapshot includes all quota files.
  const registry = new KitRegistry({ rootDir: f.rootDir, now: () => now, durable: () => true,
    audit: f.audit, dailyLimit: 0 });
  const app = await appFor(registry, Q);
  const before = await snapshot(f.rootDir);
  f.audit.mockClear();
  const link = vi.spyOn(fs, "link");
  const response = await fork(app, route, manifest);
  expect(response.statusCode).toBe(status);
  expect(response.json().error).toBe(error);
  expect(await snapshot(f.rootDir)).toEqual(before);
  expect(link).not.toHaveBeenCalled();
  expect(f.audit.mock.calls.some(([entry]) => entry.eventType === "kit.forked")).toBe(false);
  expect(f.audit).not.toHaveBeenCalled();
}

describe("forking another publisher's kit under its unchanged open license", () => {
  it.each(FORK_PATHS)("case 1: discovers and forks Apache-2.0, surviving parent retirement via %s", async (route) => {
    const f = await fixture();
    const listing = await get(f.q, "/api/kits");
    expect(listing.statusCode).toBe(200);
    expect(listing.json().kits).toEqual([expect.objectContaining({ kitDigest: f.kitDigest })]);
    const parentBytes = await fs.readFile(manifestPath(f.rootDir, f.kitDigest));
    const response = await fork(f.q, route, kit({ version: "2.0.0", parentKitDigest: listing.json().kits[0].kitDigest }));
    expect(response.statusCode).toBe(201);
    const forkDigest = response.json().kitDigest;
    const forkDetail = await detail(f.q, forkDigest);
    expect(forkDetail.statusCode).toBe(200);
    expect(forkDetail.json().kit.manifest.parentKitDigest).toBe(f.kitDigest);
    expect(forkDetail.json().kit.manifest.economics.spdxLicense).toBe("Apache-2.0");
    expect(await fs.readFile(manifestPath(f.rootDir, f.kitDigest))).toEqual(parentBytes);

    const retired = await post(f.p, `/api/kits/${f.kitDigest}/retire`, {});
    expect(retired.statusCode).toBe(201);
    const after = await get(f.q, "/api/kits");
    expect(after.statusCode).toBe(200);
    expect(after.json().kits.map((entry: { kitDigest: string }) => entry.kitDigest)).toEqual([forkDigest]);
    expect((await detail(f.q, forkDigest)).json().retirement).toBeNull();
    const parentDetail = await detail(f.q, f.kitDigest);
    expect(parentDetail.statusCode).toBe(200);
    expect(parentDetail.json().retirement).toEqual({ retiredAt: now.toISOString(), successorKitDigest: null });

    const afterRetirement = await fork(f.q, route, kit({ version: "3.0.0", parentKitDigest: f.kitDigest }));
    expect(afterRetirement.statusCode).toBe(201);
    expect((await detail(f.q, afterRetirement.json().kitDigest)).json().retirement).toBeNull();
    expect(await fs.readFile(manifestPath(f.rootDir, f.kitDigest))).toEqual(parentBytes);
  });

  it.each(FORK_PATHS)("case 2: refuses Apache-2.0 relicensed as MIT via %s without side effects", async (route) => {
    const f = await fixture();
    await expectRefusal(f, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest,
      economics: { spdxLicense: "MIT" } }), 422, "fork_license_changed");
  });

  describe.each([
    ["LicenseRef", { spdxLicense: "LicenseRef-acme-1" }],
    ["open OR LicenseRef", { spdxLicense: "Apache-2.0 OR LicenseRef-acme-1" }],
    ["parenthesized LicenseRef", { spdxLicense: "(Apache-2.0 OR LicenseRef-acme-1)" }],
    ["only rights terms", { rightsTermsHash: `0x${"b".repeat(64)}` }],
    ["open license with rights terms", { spdxLicense: "Apache-2.0", rightsTermsHash: `0x${"b".repeat(64)}` }],
    ["invalid expression with rights terms", { spdxLicense: "Apache-2.0 OR", rightsTermsHash: `0x${"b".repeat(64)}` }],
  ] satisfies [string, CapabilityKitManifestV1["economics"]][])("case 3: %s", (_name, economics) => {
    it.each(FORK_PATHS)("refuses another publisher's fork via %s without side effects", async (route) => {
      const f = await fixture(economics);
      await expectRefusal(f, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest }), 403, "fork_not_licensed");
    });
  });

  it.each(FORK_PATHS)("case 4: the recorded publisher can relicense its own LicenseRef kit via %s", async (route) => {
    const f = await fixture({ spdxLicense: "LicenseRef-acme-1" });
    const response = await fork(f.p, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest,
      economics: { spdxLicense: "MIT" } }));
    expect(response.statusCode).toBe(201);
    const result = await detail(f.q, response.json().kitDigest);
    expect(result.statusCode).toBe(200);
    expect(result.json().kit.manifest.economics.spdxLicense).toBe("MIT");
    expect(result.json().kit.manifest.parentKitDigest).toBe(f.kitDigest);
  });

  it.each(FORK_PATHS)("case 5: preserves GPL-3.0-only via %s", async (route) => {
    const f = await fixture({ spdxLicense: "GPL-3.0-only" });
    const response = await fork(f.q, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest,
      economics: { spdxLicense: "GPL-3.0-only" } }));
    expect(response.statusCode).toBe(201);
    expect((await detail(f.q, response.json().kitDigest)).json().kit.manifest.economics.spdxLicense).toBe("GPL-3.0-only");
  });

  it.each(FORK_PATHS)("case 5: refuses GPL-3.0-only relicensed as MIT via %s", async (route) => {
    const f = await fixture({ spdxLicense: "GPL-3.0-only" });
    await expectRefusal(f, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest,
      economics: { spdxLicense: "MIT" } }), 422, "fork_license_changed");
  });

  it.each(FORK_PATHS)("case 6: an exact derivative republication is idempotent across publishers via %s", async (route) => {
    const f = await fixture({ spdxLicense: "LicenseRef-acme-1" });
    const manifest = kit({ version: "2.0.0", parentKitDigest: f.kitDigest, economics: { spdxLicense: "MIT" } });
    const published = await fork(f.p, route, manifest);
    expect(published.statusCode).toBe(201);
    const before = await snapshot(f.rootDir);
    f.audit.mockClear();
    const response = await fork(f.q, route, manifest);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ...published.json(), created: false });
    expect(await snapshot(f.rootDir)).toEqual(before);
    expect(f.audit).not.toHaveBeenCalled();
  });

  describe.each(["apache-2.0", " Apache-2.0 "])("exact license string: %j", (license) => {
    it.each(FORK_PATHS)("refuses normalized spelling via %s", async (route) => {
      const f = await fixture({ spdxLicense: license });
      await expectRefusal(f, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest }), 422, "fork_license_changed");
    });
  });

  describe.each([
    ["restricted", { spdxLicense: "LicenseRef-acme-1" }, "Apache-2.0", 403, "fork_not_licensed"],
    ["relicensed", { spdxLicense: "Apache-2.0" }, "MIT", 422, "fork_license_changed"],
  ] satisfies [string, CapabilityKitManifestV1["economics"], string, number, string][])(
    "retired %s parent", (_name, economics, license, status, error) => {
      it.each(FORK_PATHS)("keeps the license rule via %s", async (route) => {
        const f = await fixture(economics);
        expect((await post(f.p, `/api/kits/${f.kitDigest}/retire`, {})).statusCode).toBe(201);
        await expectRefusal(f, route, kit({ version: "2.0.0", parentKitDigest: f.kitDigest,
          economics: { spdxLicense: license } }), status, error);
      });
    });
});
