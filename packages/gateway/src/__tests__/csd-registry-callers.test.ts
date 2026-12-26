import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { closeStore, getStore, initStore } from "../db.js";
import { hashApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { csdRoutes, resetCsdRegistry } from "../routes/csd.js";
import { registrySnapshotRoutes } from "../routes/registry-snapshot.js";
import { FsRegistrySnapshotStore, _resetRegistrySnapshotStoreForTests } from "../services/registry-snapshot-store.js";

const OWNER_KEY = "pcc_test_csd_owner";
const STRANGER_KEY = "pcc_test_csd_stranger";
const BUILTIN = "pcc://capabilities/fdm/v2";
let app: FastifyInstance;
let tmpDir: string;

const auth = (k: string) => ({ authorization: `Bearer ${k}` });
const enc = encodeURIComponent;

function insertKey(id: string, token: string, operatorId: string) {
  getStore().repos.apiKeys.insert({ id, keyHash: hashApiKey(token), keyPrefix: token.slice(0, 12), operatorId,
    name: null, description: null, scopes: "[]", rateLimit: "1000/hour", usageCount: "0",
    createdAt: new Date().toISOString(), expiresAt: null, metadata: null, publicKey: null } as any);
}

const csd = (url: string, over: Record<string, unknown> = {}) => ({
  url, version: "1.0.0", status: "active", name: "TEST cap", description: "TEST capability",
  kind: "base", baseDefinition: null, parameters: [], constraints: [],
  pricing: { basePrice: "1.00", currency: "USDC" }, ...over,
});

async function snapshotFiles(): Promise<string[]> {
  const out: string[] = [];
  for (const shard of await fsp.readdir(tmpDir).catch(() => [] as string[])) {
    for (const f of await fsp.readdir(path.join(tmpDir, shard))) out.push(f);
  }
  return out;
}

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", "");
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  insertKey("TEST_csd_owner", OWNER_KEY, "TEST_owner_operator");
  insertKey("TEST_csd_stranger", STRANGER_KEY, "TEST_owner_operator");
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "TEST_csd_cookie_secret" });
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(csdRoutes);
  await app.register(registrySnapshotRoutes);
  await app.ready();
});

beforeEach(async () => {
  resetCsdRegistry();
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "pcc-csd-callers-"));
  _resetRegistrySnapshotStoreForTests(new FsRegistrySnapshotStore(tmpDir, { keep: 2 }));
});

afterAll(async () => {
  await app?.close();
  closeStore();
  resetCsdRegistry();
  _resetRegistrySnapshotStoreForTests();
  vi.unstubAllEnvs();
});

describe("capability definitions: who may register, replace and retire", () => {
  it("walks the write routes as nobody, a stranger and the publisher", async () => {
    const mine = "pcc://capabilities/TEST-mine/v1";
    // Nobody: every write is refused.
    expect((await app.inject({ method: "POST", url: "/api/csd", payload: csd(mine) })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: `/api/csd/${enc(BUILTIN)}` })).statusCode).toBe(401);

    // A built-in can't be replaced or retired, by anyone.
    const replace = await app.inject({ method: "POST", url: "/api/csd", headers: auth(STRANGER_KEY), payload: csd(BUILTIN) });
    expect(replace.statusCode).toBe(403);
    expect(replace.json().error).toBe("csd_builtin");
    expect((await app.inject({ method: "DELETE", url: `/api/csd/${enc(BUILTIN)}`, headers: auth(OWNER_KEY) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/api/csd/${enc(BUILTIN)}`, headers: auth(OWNER_KEY) })).json().csd.status).toBe("active");

    // The publisher registers; a stranger (even one whose key names the same operator) can't
    // replace it, and retiring it answers as for a definition that doesn't exist.
    expect((await app.inject({ method: "POST", url: "/api/csd", headers: auth(OWNER_KEY), payload: csd(mine) })).statusCode).toBe(200);
    const taken = await app.inject({ method: "POST", url: "/api/csd", headers: auth(STRANGER_KEY), payload: csd(mine, { name: "TEST other" }) });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe("csd_url_taken");
    const strangerRetire = await app.inject({ method: "DELETE", url: `/api/csd/${enc(mine)}`, headers: auth(STRANGER_KEY) });
    const ghostRetire = await app.inject({ method: "DELETE", url: `/api/csd/${enc("pcc://capabilities/TEST-ghost/v1")}`, headers: auth(STRANGER_KEY) });
    expect(strangerRetire.statusCode).toBe(404);
    expect(strangerRetire.body).toBe(ghostRetire.body);
    // The publisher revises and retires its own.
    expect((await app.inject({ method: "POST", url: "/api/csd", headers: auth(OWNER_KEY), payload: csd(mine, { name: "TEST revised" }) })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/csd/${enc(mine)}`, headers: auth(OWNER_KEY) })).statusCode).toBe(200);
  });

  it("refuses at the door a definition that would break the public snapshot", async () => {
    const before = await app.inject({ method: "GET", url: "/api/compose/registry-snapshot" });
    expect(before.statusCode).toBe(200);
    const partial = csd("pcc://capabilities/TEST-partial/v1", {
      composition: { inputPorts: { model: { semanticType: "mesh", required: true } } },
    });
    const r = await app.inject({ method: "POST", url: "/api/csd", headers: auth(OWNER_KEY), payload: partial });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error).toBe("csd_breaks_registry_snapshot");
    const after = await app.inject({ method: "GET", url: "/api/compose/registry-snapshot" });
    expect(after.statusCode).toBe(200);
    expect(after.json().registryDigest).toBe(before.json().registryDigest);
  });

  it("two registrations at the same moment are judged one after the other", async () => {
    const full = {
      inputPorts: { model: { semanticType: "mesh", required: true } },
      outputPorts: { part: { semanticType: "physical-part", unit: "g", required: true } },
      allowedEffectSignatures: [{ kind: "create-asset", semanticType: "physical-part" }],
      requiredEffects: [{ kind: "create-asset", semanticType: "physical-part" }],
      allowedPreconditionSignatures: [{ kind: "has-type", stateClass: "asset", semanticType: "mesh" }],
      requiredPreconditions: [{ kind: "exists", subject: { kind: "asset", id: "input-model" } }],
      parameters: [{ name: "infill", semanticType: "ratio", required: true }],
    };
    // Two revisions of one capability class, posted together: only one may enter.
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/api/csd", headers: auth(OWNER_KEY), payload: csd("pcc://capabilities/TEST-race/v1", { composition: full }) }),
      app.inject({ method: "POST", url: "/api/csd", headers: auth(STRANGER_KEY), payload: csd("pcc://capabilities/TEST-race/v2", { composition: full }) }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((await app.inject({ method: "GET", url: "/api/compose/registry-snapshot" })).statusCode).toBe(200);

    // One new URL posted by two callers together: the second is refused, the first keeps it.
    const url = "pcc://capabilities/TEST-same/v1";
    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: "/api/csd", headers: auth(OWNER_KEY), payload: csd(url, { name: "TEST first" }) }),
      app.inject({ method: "POST", url: "/api/csd", headers: auth(STRANGER_KEY), payload: csd(url, { name: "TEST second" }) }),
    ]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("csd_url_taken");
    expect((await app.inject({ method: "GET", url: `/api/csd/${enc(url)}`, headers: auth(OWNER_KEY) })).json().csd.name).toBe("TEST first");
  });

  it("writes a snapshot file only when the registry changed, and keeps only the newest", async () => {
    const digests = new Set<string>();
    const get = async () => {
      const r = await app.inject({ method: "GET", url: "/api/compose/registry-snapshot" });
      expect(r.statusCode).toBe(200);
      digests.add(r.json().registryDigest);
    };
    await get();
    await get();
    expect(await snapshotFiles()).toHaveLength(1);
    const full = {
      inputPorts: { model: { semanticType: "mesh", required: true } },
      outputPorts: { part: { semanticType: "physical-part", unit: "g", required: true } },
      allowedEffectSignatures: [{ kind: "create-asset", semanticType: "physical-part" }],
      requiredEffects: [{ kind: "create-asset", semanticType: "physical-part" }],
      allowedPreconditionSignatures: [{ kind: "has-type", stateClass: "asset", semanticType: "mesh" }],
      requiredPreconditions: [{ kind: "exists", subject: { kind: "asset", id: "input-model" } }],
      parameters: [{ name: "infill", semanticType: "ratio", required: true }],
    };
    for (const name of ["TEST-a", "TEST-b", "TEST-c"]) {
      const r = await app.inject({ method: "POST", url: "/api/csd", headers: auth(OWNER_KEY), payload: csd(`pcc://capabilities/${name}/v1`, { composition: full }) });
      expect(r.statusCode, r.body).toBe(200);
      await new Promise((res) => setTimeout(res, 20));
      await get();
    }
    expect(digests.size).toBe(4);
    expect(await snapshotFiles()).toHaveLength(2);
  });
});
