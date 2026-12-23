import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { canonicalize, type CapabilityKitManifestV1 } from "@pcc/spec";
import { initStore, closeStore, getRepos } from "../db.js";
import { KitRegistry } from "../services/kit-registry.js";
import { kitRoutes } from "../routes/kits.js";
import { operatorBindingRoutes } from "../routes/operator-binding.js";

const P = "publisher-p@retirement.test";
const Q = "publisher-q@retirement.test";
const OWNER = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const CSD = "pcc://capabilities/liquid-handling/v1";
const H = (c: string) => `sha256:${c.repeat(64)}`;
const hash = (principal: string) => createHash("sha256").update(principal).digest("hex");
const roots: string[] = [];
const apps: FastifyInstance[] = [];
let now: Date;

function kit(overrides: Partial<CapabilityKitManifestV1> = {}): CapabilityKitManifestV1 {
  return {
    schema: "pcc.capability-kit/v1", name: "Retirement test kit", version: "1.0.0", parentKitDigest: null,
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

async function fixture(options: ConstructorParameters<typeof KitRegistry>[0] = {}) {
  const rootDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "kit-retirement-"));
  roots.push(rootDir);
  const audit = vi.fn();
  const registry = new KitRegistry({ rootDir, now: () => now, durable: () => true, audit, ...options });
  const manifest = kit();
  const { kitDigest } = await registry.publish(manifest, P);
  return { registry, rootDir, audit, manifest, kitDigest };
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

const retire = (app: FastifyInstance, digest: string, payload: unknown = {}) =>
  app.inject({ method: "POST", url: `/api/kits/${digest}/retire`, payload });
const detail = (app: FastifyInstance, digest: string) => app.inject(`/api/kits/${digest}`);
const recordPath = (root: string, digest: string, area = "retirements") => {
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

function seedCapacity() {
  getRepos().kernels.insert({
    id: "retirement-kernel", name: "Retirement kernel", operatorAddress: OWNER,
    location: { lat: 0, lng: 0 }, physicalAddress: "1 Test St", maxAssuranceTier: 3,
    publicKey: "synthetic-pk", status: "online", registeredAt: now.toISOString(),
    lastHeartbeat: now.toISOString(), version: "1.0.0",
  } as never);
  for (const id of ["cap-a", "cap-b"]) getRepos().capabilities.insert({
    id, kernelId: "retirement-kernel", type: "lab.liquid-handling", name: id,
    materials: [], assuranceTiers: [0], pricing: { currency: "USD", baseCost: "25", minimum: "25" },
    availability: { mode: "always" }, location: { lat: 0, lng: 0 },
  } as never);
}
const bind = (app: FastifyInstance, digest: string, capabilityId = "cap-a") =>
  app.inject({ method: "POST", url: `/api/kits/${digest}/bindings`,
    payload: { csdUrl: CSD, kernelId: "retirement-kernel", capabilityId } });

async function writeRetirement(root: string, digest: string, overrides: Record<string, unknown> = {}) {
  const file = recordPath(root, digest);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, canonicalize({ schema: "pcc.kit-retirement.v1", kitDigest: digest,
    successorKitDigest: null, retiredBy: hash(P), retiredAt: now.toISOString(), ...overrides }));
}

describe("kit version retirement", () => {
  it("case 1: publisher retires A naming fork B, preserving exact A and hiding it from listing", async () => {
    const f = await fixture();
    const app = await appFor(f.registry);
    const before = (await detail(app, f.kitDigest)).json();
    const manifestBytes = await fs.readFile(recordPath(f.rootDir, f.kitDigest, "manifests"));
    const fork = await app.inject({ method: "POST", url: `/api/kits/${f.kitDigest}/fork`,
      payload: kit({ version: "2.0.0", parentKitDigest: f.kitDigest }) });
    expect(fork.statusCode).toBe(201);
    const successorKitDigest = fork.json().kitDigest;
    const listing = (await app.inject("/api/kits")).json();
    expect(listing.total).toBe(2); // Warm the summary cache before retirement.
    const result = await retire(app, f.kitDigest, { successorKitDigest });
    expect(result.statusCode).toBe(201);
    expect(result.json()).toEqual({ kitDigest: f.kitDigest, successorKitDigest, retiredAt: now.toISOString(), created: true });
    expect(before.retirement).toBeNull();
    const after = await detail(app, f.kitDigest);
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ kit: before.kit, retirement: { retiredAt: now.toISOString(), successorKitDigest } });
    expect(await fs.readFile(recordPath(f.rootDir, f.kitDigest, "manifests"))).toEqual(manifestBytes);
    const listed = (await app.inject("/api/kits")).json();
    expect(listed.total).toBe(listing.total - 1);
    expect(listed.kits.map((entry: { kitDigest: string }) => entry.kitDigest)).toEqual([successorKitDigest]);
    expect(Object.keys(listed.kits[0]).sort()).toEqual(Object.keys(listing.kits[0]).sort());
    expect(await fs.readFile(recordPath(f.rootDir, f.kitDigest), "utf8")).toBe(canonicalize({
      schema: "pcc.kit-retirement.v1", kitDigest: f.kitDigest, successorKitDigest,
      retiredBy: hash(P), retiredAt: now.toISOString(),
    }));
    expect(after.body).not.toContain(P);
    expect(after.body).not.toContain(hash(P));
    expect(f.audit.mock.calls.filter(([entry]) => entry.eventType === "kit.retired")).toEqual([[{
      eventType: "kit.retired", actor: P, resourceType: "capability-kit", resourceId: f.kitDigest,
      action: "retire", metadata: { successorKitDigest },
    }]]);
  });

  it("case 8: disk retirement preserves existing host/operator views and withdrawal, blocks new binding without files or quota", async () => {
    const f = await fixture({ bindDailyLimit: 3 });
    seedCapacity();
    const owner = await appFor(f.registry, OWNER, ["template_author"], true, {
      provenWallet: OWNER, provenWalletVia: "siwe-session", provenWalletCarrier: "key",
    });
    const bound = await bind(owner, f.kitDigest);
    expect(bound.statusCode).toBe(201);
    const bindingId = bound.json().binding.bindingId;
    const hostsUrl = `/api/kits/${f.kitDigest}/operators`;
    const hostsBefore = (await owner.inject(hostsUrl)).json();
    const meBefore = (await owner.inject("/api/operators/me/binding")).json();
    expect(hostsBefore.hosts).toHaveLength(1);
    expect(meBefore.bindings).toHaveLength(1);
    // A record arriving from another process must affect the sole binding write path immediately.
    await writeRetirement(f.rootDir, f.kitDigest);
    expect((await owner.inject(hostsUrl)).json()).toEqual(hostsBefore);
    expect((await owner.inject("/api/operators/me/binding")).json()).toEqual(meBefore);
    const before = await snapshot(f.rootDir);
    const denied = await bind(owner, f.kitDigest, "cap-b");
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error).toBe("kit_retired");
    expect(await snapshot(f.rootDir)).toEqual(before);
    const repeatBind = await bind(owner, f.kitDigest);
    expect(repeatBind.statusCode).toBe(409);
    expect(repeatBind.json().error).toBe("kit_retired");
    expect(await snapshot(f.rootDir)).toEqual(before);
    const withdrawal = await owner.inject({ method: "POST", url: `/api/kits/${f.kitDigest}/bindings/${bindingId}/withdraw` });
    expect(withdrawal.statusCode).toBe(200);
    expect(withdrawal.json()).toMatchObject({ bindingId, created: true });
    expect((await owner.inject(hostsUrl)).json().hosts).toEqual([]);
    expect((await owner.inject("/api/operators/me/binding")).json().bindings).toEqual([]);
  });

  it("case 2: retirement without a successor stores and returns null", async () => {
    const f = await fixture();
    const app = await appFor(f.registry);
    const result = await retire(app, f.kitDigest);
    expect(result.statusCode).toBe(201);
    expect(result.json()).toEqual({ kitDigest: f.kitDigest, successorKitDigest: null, retiredAt: now.toISOString(), created: true });
    expect((await detail(app, f.kitDigest)).json().retirement).toEqual({ successorKitDigest: null, retiredAt: now.toISOString() });
    const record = JSON.parse(await fs.readFile(recordPath(f.rootDir, f.kitDigest), "utf8"));
    expect(record.successorKitDigest).toBeNull();
    expect(record.retiredBy).toBe(hash(P));
  });

  it.each([
    ["case 3: another template author", Q, ["template_author"]],
    ["case 4: another admin-scoped principal", Q, ["admin"]],
    ["another wildcard-scoped principal", Q, ["*"]],
  ])("%s cannot retire the recorded publisher's version", async (_name, principal, scopes) => {
    const f = await fixture();
    const app = await appFor(f.registry, principal, scopes);
    const before = await snapshot(f.rootDir);
    const result = await retire(app, f.kitDigest);
    expect(result.statusCode).toBe(403);
    expect(result.json().error).toBe("not_kit_publisher");
    expect(await snapshot(f.rootDir)).toEqual(before);
    expect(f.audit.mock.calls.some(([entry]) => entry.eventType === "kit.retired")).toBe(false);
  });

  it.each([
    ["case 5: a session without an API key", P, ["template_author"], false, 403, "kit_publish_requires_api_key"],
    ["case 5: no principal", null, [], false, 401, "missing_identity"],
    ["the publisher without publishing scope", P, ["operator:basic"], true, 403, "insufficient_scope"],
  ] as const)("%s is refused before storage", async (_name, principal, scopes, apiKey, status, error) => {
    const f = await fixture();
    const app = await appFor(f.registry, principal, [...scopes], apiKey);
    const before = await snapshot(f.rootDir);
    const result = await retire(app, f.kitDigest);
    expect(result.statusCode).toBe(status);
    expect(result.json().error).toBe(error);
    expect(await snapshot(f.rootDir)).toEqual(before);
  });

  it.each([
    ["case 6: a published successor that is not a fork", "unrelated", 422, "successor_not_a_fork"],
    ["case 6: a fork published by another principal", "foreign", 403, "not_kit_publisher"],
    ["case 6: an unpublished successor", "unknown", 422, "unknown_successor"],
    ["case 6: the kit itself as successor", "self", 422, "successor_not_a_fork"],
    ["a malformed successor digest", "invalid", 422, "unknown_successor"],
  ] as const)("%s is refused without files", async (_name, kind, status, error) => {
    const f = await fixture();
    const app = await appFor(f.registry);
    let successorKitDigest = kind === "self" ? f.kitDigest : kind === "invalid" ? "invalid" : H("f");
    if (kind === "unrelated" || kind === "foreign") {
      const result = await f.registry.publish(kit({ version: "2.0.0", parentKitDigest: kind === "foreign" ? f.kitDigest : null }), kind === "foreign" ? Q : P);
      successorKitDigest = result.kitDigest;
    }
    const before = await snapshot(f.rootDir);
    const result = await retire(app, f.kitDigest, { successorKitDigest });
    expect(result.statusCode).toBe(status);
    expect(result.json().error).toBe(error);
    expect(await snapshot(f.rootDir)).toEqual(before);
  });

  it.each([
    ["case 6: unknown body key", { successorDigest: H("a") }],
    ["null successor", { successorKitDigest: null }],
    ["numeric successor", { successorKitDigest: 1 }],
    ["an array body", []],
  ])("%s gives 400 without files", async (_name, payload) => {
    const f = await fixture();
    const app = await appFor(f.registry);
    const before = await snapshot(f.rootDir);
    expect((await retire(app, f.kitDigest, payload)).statusCode).toBe(400);
    expect(await snapshot(f.rootDir)).toEqual(before);
  });

  it.each([false, true])("case 7: write-once idempotency preserves retiredAt (successor=%s)", async (hasSuccessor) => {
    const f = await fixture();
    const app = await appFor(f.registry);
    const fork = await f.registry.publish(kit({ version: "2.0.0", parentKitDigest: f.kitDigest }), P);
    const original = hasSuccessor ? { successorKitDigest: fork.kitDigest } : {};
    const created = await retire(app, f.kitDigest, original);
    expect(created.statusCode).toBe(201);
    const before = await snapshot(f.rootDir);
    now = new Date(now.getTime() + 86_400_000);
    const repeated = await retire(app, f.kitDigest, original);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual({ ...created.json(), created: false });
    const changed = await retire(app, f.kitDigest, hasSuccessor ? {} : { successorKitDigest: fork.kitDigest });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error).toBe("already_retired");
    const unknownChange = await retire(app, f.kitDigest, { successorKitDigest: H("f") });
    expect(unknownChange.statusCode).toBe(409);
    expect(unknownChange.json().error).toBe("already_retired");
    expect(await snapshot(f.rootDir)).toEqual(before);
    expect(f.audit.mock.calls.filter(([entry]) => entry.eventType === "kit.retired")).toHaveLength(1);
    const foreign = await appFor(f.registry, Q);
    expect((await retire(foreign, f.kitDigest, original)).statusCode).toBe(403);
  });

  it("case 9: concurrent retirements from two registries create exactly one record and audit event", async () => {
    const f = await fixture();
    const a = await appFor(f.registry);
    const other = new KitRegistry({ rootDir: f.rootDir, durable: () => true, audit: f.audit,
      now: () => new Date(now.getTime() + 1000) });
    const b = await appFor(other);
    const before = await snapshot(f.rootDir);
    const results = await Promise.all([retire(a, f.kitDigest), retire(b, f.kitDigest)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    expect(results.map((r) => r.json().created).sort()).toEqual([false, true]);
    expect(results[0].json().retiredAt).toBe(results[1].json().retiredAt);
    const after = await snapshot(f.rootDir);
    const added = Object.keys(after).filter((name) => !(name in before));
    expect(added).toEqual([path.relative(f.rootDir, recordPath(f.rootDir, f.kitDigest))]);
    for (const [name, content] of Object.entries(before)) expect(after[name]).toBe(content);
    expect(JSON.parse(after[added[0]]).retiredAt).toBe(results[0].json().retiredAt);
    expect(f.audit.mock.calls.filter(([entry]) => entry.eventType === "kit.retired")).toHaveLength(1);
  });

  it("concurrent different successors yield one creation and one already_retired", async () => {
    const f = await fixture();
    const fork = await f.registry.publish(kit({ version: "2.0.0", parentKitDigest: f.kitDigest }), P);
    const a = await appFor(f.registry);
    const b = await appFor(new KitRegistry({ rootDir: f.rootDir, durable: () => true, audit: f.audit }));
    const results = await Promise.all([retire(a, f.kitDigest), retire(b, f.kitDigest, { successorKitDigest: fork.kitDigest })]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.statusCode === 409)?.json().error).toBe("already_retired");
    const record = JSON.parse(await fs.readFile(recordPath(f.rootDir, f.kitDigest), "utf8"));
    expect(record.successorKitDigest).toBe(results.find((r) => r.statusCode === 201)?.json().successorKitDigest);
    expect(f.audit.mock.calls.filter(([entry]) => entry.eventType === "kit.retired")).toHaveLength(1);
  });

  it.each([
    ["case 10: wrong kitDigest", { kitDigest: H("f") }],
    ["wrong schema", { schema: "pcc.kit-retirement.v0" }],
    ["unknown stored key", { publisher: P }],
    ["invalid principal hash", { retiredBy: P }],
    ["invalid retiredAt", { retiredAt: "yesterday" }],
    ["invalid successor digest", { successorKitDigest: "invalid" }],
  ])("%s fails closed on every read, including a cached listing", async (_name, badRecord) => {
    const f = await fixture();
    const app = await appFor(f.registry);
    expect((await app.inject("/api/kits")).json().total).toBe(1);
    expect((await detail(app, f.kitDigest)).statusCode).toBe(200);
    await writeRetirement(f.rootDir, f.kitDigest);
    expect((await app.inject("/api/kits")).json().total).toBe(0);
    expect((await detail(app, f.kitDigest)).json().retirement).not.toBeNull();
    await writeRetirement(f.rootDir, f.kitDigest, badRecord);
    for (const response of [await detail(app, f.kitDigest), await app.inject("/api/kits")]) {
      expect(response.statusCode).toBe(500);
      expect(response.json().error).toBe("kit_integrity_failure");
      expect(response.body).not.toContain(P);
      expect(response.body).not.toContain(hash(P));
    }
  });

  it("retired kits remain forkable and identical republication leaves retirement intact", async () => {
    const f = await fixture();
    const app = await appFor(f.registry);
    const first = await retire(app, f.kitDigest);
    expect(first.statusCode).toBe(201);
    const stored = await fs.readFile(recordPath(f.rootDir, f.kitDigest), "utf8");
    const fork = await app.inject({ method: "POST", url: `/api/kits/${f.kitDigest}/fork`,
      payload: kit({ version: "2.0.0", parentKitDigest: f.kitDigest }) });
    expect(fork.statusCode).toBe(201);
    now = new Date(now.getTime() + 1000);
    const republished = await app.inject({ method: "POST", url: "/api/kits", payload: f.manifest });
    expect(republished.statusCode).toBe(200);
    expect(republished.json()).toEqual({ kitDigest: f.kitDigest, created: false, publishedAt: "2026-12-20T12:00:00.000Z" });
    expect(await fs.readFile(recordPath(f.rootDir, f.kitDigest), "utf8")).toBe(stored);
    expect((await detail(app, f.kitDigest)).json().retirement.retiredAt).toBe(first.json().retiredAt);
    expect((await app.inject("/api/kits")).json().kits.map((entry: { kitDigest: string }) => entry.kitDigest)).toEqual([fork.json().kitDigest]);
  });

  it.each([
    ["invalid", "invalid", 400, "invalid_digest"],
    ["unpublished", H("f"), 404, "not_found"],
  ] as const)("an %s target digest is refused without writes", async (_name, digest, status, error) => {
    const f = await fixture();
    const app = await appFor(f.registry);
    const before = await snapshot(f.rootDir);
    const result = await retire(app, digest);
    expect(result.statusCode).toBe(status);
    expect(result.json().error).toBe(error);
    expect(await snapshot(f.rootDir)).toEqual(before);
  });

  it("retire is serialized with publishes already queued on the same registry", async () => {
    const f = await fixture();
    const manifest = kit({ version: "3.0.0" });
    const { computeKitDigest } = await import("@pcc/spec");
    const digest = await computeKitDigest(manifest);
    const published = f.registry.publish(manifest, P);
    const retired = f.registry.retire(digest, P, {});
    expect((await published).created).toBe(true);
    expect((await retired).created).toBe(true);
  });

  it("retirement requires durable storage and writes no file when it is unavailable", async () => {
    const f = await fixture();
    const app = await appFor(new KitRegistry({ rootDir: f.rootDir, durable: () => false, audit: f.audit }));
    const before = await snapshot(f.rootDir);
    const result = await retire(app, f.kitDigest);
    expect(result.statusCode).toBe(503);
    expect(result.json().error).toBe("registry_not_durable");
    expect(await snapshot(f.rootDir)).toEqual(before);
  });

  it("retirement probes hard-link support before creating its record", async () => {
    const f = await fixture();
    const registry = new KitRegistry({ rootDir: f.rootDir, durable: () => true, audit: f.audit });
    const app = await appFor(registry);
    const before = await snapshot(f.rootDir);
    vi.spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("no hard links"), { code: "EOPNOTSUPP" }));
    const result = await retire(app, f.kitDigest);
    expect(result.statusCode).toBe(503);
    expect(result.json().error).toBe("registry_unsupported_fs");
    expect(await snapshot(f.rootDir)).toEqual(before);
  });

  it.each(["area", "shard", "file"])("a symlinked retirement %s is refused without following it", async (kind) => {
    const f = await fixture();
    const outside = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "retirement-outside-"));
    roots.push(outside);
    const file = recordPath(f.rootDir, f.kitDigest);
    const target = kind === "area" ? path.join(f.rootDir, "retirements") : kind === "shard" ? path.dirname(file) : file;
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (kind === "file") {
      const outsideFile = path.join(outside, "record.json");
      await fs.writeFile(outsideFile, "untouched");
      await fs.symlink(outsideFile, target);
    } else await fs.symlink(outside, target);
    const before = await snapshot(outside);
    const app = await appFor(f.registry);
    for (const result of [await retire(app, f.kitDigest), await detail(app, f.kitDigest), await app.inject("/api/kits")]) {
      expect(result.statusCode).toBe(500);
      expect(result.json().error).toBe("kit_integrity_failure");
    }
    expect(await snapshot(outside)).toEqual(before);
  });
});
