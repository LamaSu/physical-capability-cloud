import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import type { CapabilityKitManifestV1 } from "@pcc/spec";
import { initStore, closeStore, getRepos } from "../db.js";
import { KitRegistry } from "../services/kit-registry.js";
import { kitRoutes } from "../routes/kits.js";
import { operatorBindingRoutes } from "../routes/operator-binding.js";

const P = "publisher-p@republish.test";
const Q = "publisher-q@republish.test";
const OWNER = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const CSD = "pcc://capabilities/liquid-handling/v1";
const H = (c: string) => `sha256:${c.repeat(64)}`;
const hash = (principal: string) => createHash("sha256").update(principal).digest("hex");
const OWNER_PROOF = { provenWallet: OWNER, provenWalletVia: "siwe-session", provenWalletCarrier: "key" };
const roots: string[] = [];
const apps: FastifyInstance[] = [];
let now: Date;

function kit(overrides: Partial<CapabilityKitManifestV1> = {}): CapabilityKitManifestV1 {
  return {
    schema: "pcc.capability-kit/v1", name: "Republish test kit", version: "1.0.0", parentKitDigest: null,
    capabilities: [{ csdUrl: CSD, capabilityContractDigest: H("a") }],
    artifacts: [
      { role: "method", name: "method.py", mediaType: "text/x-python", digest: H("1") },
      { role: "tests", name: "tests.json", mediaType: "application/json", digest: H("2") },
      { role: "install-recipe", name: "INSTALL.md", mediaType: "text/markdown", digest: H("3") },
      { role: "provenance-recipe", name: "provenance.json", mediaType: "application/json", digest: H("4") },
    ], economics: { spdxLicense: "Apache-2.0" }, declaredAssuranceTiers: [1], ...overrides,
  };
}

beforeEach(() => {
  expect.hasAssertions();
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

/** One registry with its own separate store directory. */
async function registryAt(label: string) {
  const rootDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), `kit-republish-${label}-`));
  roots.push(rootDir);
  const registry = new KitRegistry({ rootDir, now: () => now, durable: () => true, audit: vi.fn() });
  return { registry, rootDir };
}

async function appFor(registry: KitRegistry, principal: string | null = P, scopes = ["template_author"], apiKey = true,
  proof: Record<string, string> = {}) {
  const app = Fastify({ logger: false });
  for (const field of ["operatorId", "apiKeyId", "provenWallet", "provenWalletVia", "provenWalletCarrier"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => Object.assign(req, {
    ...(principal === null ? {} : { operatorId: principal }),
    ...(apiKey && principal !== null ? { apiKeyId: `synthetic-key-${principal}` } : {}), ...proof,
  }));
  await app.register(kitRoutes, { registry, callerScopes: () => scopes });
  await app.register(operatorBindingRoutes, { registry });
  await app.ready();
  apps.push(app);
  return app;
}

const publish = (app: FastifyInstance, manifest: unknown) =>
  app.inject({ method: "POST", url: "/api/kits", payload: manifest as object });
const retire = (app: FastifyInstance, digest: string, payload: unknown = {}) =>
  app.inject({ method: "POST", url: `/api/kits/${digest}/retire`, payload: payload as object });
const detail = (app: FastifyInstance, digest: string) => app.inject(`/api/kits/${digest}`);
const listedDigests = async (app: FastifyInstance, url = "/api/kits") =>
  (await app.inject(url)).json().kits.map((entry: { kitDigest: string }) => entry.kitDigest);
const recordPath = (root: string, digest: string, area: string) => {
  const hex = digest.slice("sha256:".length);
  return path.join(root, area, hex.slice(0, 2), `${hex}.json`);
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
function expectNoIdentity(...responses: LightMyRequestResponse[]) {
  for (const response of responses) {
    for (const secret of [P, Q, hash(P), hash(Q)]) expect(response.body).not.toContain(secret);
  }
}

function seedCapacity() {
  getRepos().kernels.insert({
    id: "republish-kernel", name: "Republish kernel", operatorAddress: OWNER,
    location: { lat: 0, lng: 0 }, physicalAddress: "1 Test St", maxAssuranceTier: 3,
    publicKey: "synthetic-pk", status: "online", registeredAt: now.toISOString(),
    lastHeartbeat: now.toISOString(), version: "1.0.0",
  } as never);
  for (const id of ["cap-a", "cap-b"]) getRepos().capabilities.insert({
    id, kernelId: "republish-kernel", type: "lab.liquid-handling", name: id,
    materials: [], assuranceTiers: [0], pricing: { currency: "USD", baseCost: "25", minimum: "25" },
    availability: { mode: "always" }, location: { lat: 0, lng: 0 },
  } as never);
}
const bind = (app: FastifyInstance, digest: string, capabilityId = "cap-a") =>
  app.inject({ method: "POST", url: `/api/kits/${digest}/bindings`,
    payload: { csdUrl: CSD, kernelId: "republish-kernel", capabilityId } });

/** P publishes v1 on A, then the identical manifest on B. */
async function republished() {
  const a = await registryAt("a");
  const b = await registryAt("b");
  const appA = await appFor(a.registry);
  const appB = await appFor(b.registry);
  const manifest = kit();
  const onA = await publish(appA, manifest);
  const onB = await publish(appB, manifest);
  expect(onA.statusCode).toBe(201);
  expect(onB.statusCode).toBe(201);
  return { a, b, appA, appB, manifest, onA, onB, v1: onA.json().kitDigest as string };
}

describe("a kit version republished on a second registry", () => {
  it("case 1: the identical manifest gets the same digest, exact bytes and the same recorded author on B", async () => {
    const r = await republished();
    expect(r.onB.json().kitDigest).toBe(r.v1);
    const fromA = await detail(r.appA, r.v1);
    const fromB = await detail(r.appB, r.v1);
    expect(fromA.statusCode).toBe(200);
    expect(fromB.statusCode).toBe(200);
    expect(fromB.json().kit.kitDigest).toBe(r.v1);
    expect(fromB.json().kit.manifest).toEqual(fromA.json().kit.manifest);
    expect(fromB.json().kit.manifest.economics.spdxLicense).toBe("Apache-2.0");
    const bytesA = await fs.readFile(recordPath(r.a.rootDir, r.v1, "manifests"));
    const bytesB = await fs.readFile(recordPath(r.b.rootDir, r.v1, "manifests"));
    expect(bytesB.length).toBeGreaterThan(0);
    expect(bytesB.equals(bytesA)).toBe(true);
    expect(await r.b.registry.publisherOf(r.v1)).toBe(P);
    expectNoIdentity(r.onA, r.onB, fromA, fromB, await r.appA.inject("/api/kits"), await r.appB.inject("/api/kits"));
  });

  it("case 2: an unrelated buyer on B finds and binds the version without touching A's store", async () => {
    const r = await republished();
    seedCapacity();
    const snapshotA = await snapshot(r.a.rootDir);
    const owner = await appFor(r.b.registry, OWNER, ["template_author"], true, OWNER_PROOF);
    expect(await listedDigests(owner, `/api/kits?csdUrl=${encodeURIComponent(CSD)}`)).toContain(r.v1);
    const bound = await bind(owner, r.v1);
    expect(bound.statusCode).toBe(201);
    expect(bound.json().binding.kitDigest).toBe(r.v1);
    expect(await snapshot(r.a.rootDir)).toEqual(snapshotA);
    expect(Object.keys(snapshotA).some((name) => name.startsWith("binding"))).toBe(false);
  });

  it("case 3a: on B, a manifest differing only in description gets a different digest", async () => {
    const r = await republished();
    const changed = await publish(r.appB, kit({ description: "A changed description" }));
    expect(changed.statusCode).toBe(201);
    expect(changed.json().kitDigest).not.toBe(r.v1);
  });

  it("case 3b: a registry lacking the parent refuses v2 with unknown_parent and writes no manifest or publication", async () => {
    const r = await republished();
    const v2 = kit({ version: "2.0.0", parentKitDigest: r.v1 });
    const onA = await publish(r.appA, v2);
    expect(onA.statusCode).toBe(201);
    const c = await registryAt("c");
    const appC = await appFor(c.registry);
    const refused = await publish(appC, v2);
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toBe("unknown_parent");
    const files = Object.keys(await snapshot(c.rootDir));
    expect(files.filter((name) => name.startsWith("manifests") || name.startsWith("publications"))).toEqual([]);
  });

  it("case 3c: on B, another principal's fork of v1 that changes the license is refused without writes", async () => {
    const r = await republished();
    const appQ = await appFor(r.b.registry, Q);
    const before = await snapshot(r.b.rootDir);
    const fork = await appQ.inject({ method: "POST", url: `/api/kits/${r.v1}/fork`,
      payload: kit({ version: "2.0.0", parentKitDigest: r.v1, economics: { spdxLicense: "MIT" } }) });
    expect(fork.statusCode).toBe(422);
    expect(fork.json().error).toBe("fork_license_changed");
    expect(await snapshot(r.b.rootDir)).toEqual(before);
  });

  it("case 4: retiring on each registry keeps the exact version and the existing binding but blocks new binds", async () => {
    const r = await republished();
    seedCapacity();
    const owner = await appFor(r.b.registry, OWNER, ["template_author"], true, OWNER_PROOF);
    const bound = await bind(owner, r.v1);
    expect(bound.statusCode).toBe(201);
    const bindingId = bound.json().binding.bindingId;
    for (const app of [r.appA, r.appB]) {
      const before = (await detail(app, r.v1)).json();
      expect(before.retirement).toBeNull();
      const retired = await retire(app, r.v1);
      expect(retired.statusCode).toBe(201);
      const after = await detail(app, r.v1);
      expect(after.statusCode).toBe(200);
      expect(after.json().kit.manifest).toEqual(before.kit.manifest);
      expect(after.json().retirement).not.toBeNull();
      expect(await listedDigests(app)).not.toContain(r.v1);
    }
    const hosts = (await owner.inject(`/api/kits/${r.v1}/operators`)).json().hosts;
    expect(hosts).toHaveLength(1);
    expect(JSON.stringify(hosts)).toContain(bindingId);
    const before = await snapshot(r.b.rootDir);
    const denied = await bind(owner, r.v1, "cap-b");
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error).toBe("kit_retired");
    expect(await snapshot(r.b.rootDir)).toEqual(before);
  });

  it.each([
    ["template_author"],
    ["admin"],
  ])("case 5: on B, another principal with %s cannot retire P's republished version", async (scope) => {
    const r = await republished();
    const appQ = await appFor(r.b.registry, Q, [scope]);
    const before = await snapshot(r.b.rootDir);
    const result = await retire(appQ, r.v1);
    expect(result.statusCode).toBe(403);
    expect(result.json().error).toBe("not_kit_publisher");
    expect(await snapshot(r.b.rootDir)).toEqual(before);
  });

  it("case 5: retiring on A leaves B's recorded publisher as P", async () => {
    const r = await republished();
    expect(await r.b.registry.publisherOf(r.v1)).toBe(P);
    expect((await retire(r.appA, r.v1)).statusCode).toBe(201);
    expect(await r.b.registry.publisherOf(r.v1)).toBe(P);
  });
});
