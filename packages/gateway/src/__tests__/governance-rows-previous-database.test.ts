/**
 * The gateway on a database the previous public version made and seeded: the contributor read
 * routes answer the keys that have always read them. That version matched ":name" patterns as
 * literal text, so its narrow read rows never applied; this version matches route syntax, and the
 * store's upgrade gives those rows the current seed's content when the database is opened.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { generateApiKey } from "../auth/api-key-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker, SELF_SERVICE_KEY_SCOPES } from "../middleware/scope-checker.js";
import { contributorRoutes } from "../routes/contributors.js";
import {
  PREVIOUS_VERSION_REF,
  makePreviousVersionDatabase,
  previousVersionAvailable,
  removePreviousVersion,
} from "../../../db/src/__tests__/helpers/previous-version.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: function STAND_IN_track() {} }));

const available = previousVersionAvailable();

describe.skipIf(!available)(`contributor reads on a database seeded by ${PREVIOUS_VERSION_REF || "PCC_PREVIOUS_VERSION_REF"} (skipped without that setting or where git history lacks the ref)`, () => {
  let app: FastifyInstance;
  let work: string;
  let previous: string;

  function key(scopes: string[]): string {
    const made = generateApiKey();
    getRepos().apiKeys.insert({
      id: randomUUID(), keyHash: made.keyHash, keyPrefix: made.keyPrefix, operatorId: `TEST_operator_${randomUUID()}`,
      name: "TEST_key", description: null, scopes: JSON.stringify(scopes), rateLimit: "1000/hour", usageCount: "0",
      createdAt: new Date().toISOString(), expiresAt: null, metadata: null, publicKey: null,
    });
    return made.rawKey;
  }

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "pcc-governance-gateway-"));
    const dbPath = join(work, "TEST_previous.sqlite");
    previous = makePreviousVersionDatabase(dbPath);
    for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_ADMIN_KEY"]) {
      vi.stubEnv(name, "");
      delete process.env[name];
    }
    vi.stubEnv("PCC_DB_PATH", dbPath);
    closeStore();
    initStore({ seed: true });
    __resetScopeCacheForTests();
    app = Fastify({ logger: false });
    app.decorateRequest("userId", null);
    app.decorateRequest("apiKeyId", null);
    app.decorateRequest("operatorId", null);
    await app.register(apiGate);
    await app.register(scopeChecker);
    await app.register(contributorRoutes);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    closeStore();
    __resetScopeCacheForTests();
    vi.unstubAllEnvs();
    if (previous) removePreviousVersion(previous);
    if (work) rmSync(work, { recursive: true, force: true });
  });

  const READS = [
    { method: "GET", url: "/api/contributors/0x1111111111111111111111111111111111111111" },
    { method: "GET", url: "/api/contributors/by-role/OPERATOR" },
    { method: "GET", url: `/api/contributors/schedules/0x${"ab".repeat(32)}` },
    { method: "POST", url: `/api/contributors/schedules/0x${"ab".repeat(32)}/evaluate` },
    { method: "GET", url: "/api/contributors/training-manifests/TEST_model" },
  ] as const;

  for (const scopes of [[...SELF_SERVICE_KEY_SCOPES], ["operator"], ["requestor"], ["agent"]]) {
    it(`a ${JSON.stringify(scopes)} key reads every contributor read route`, async () => {
      const raw = key(scopes);
      for (const route of READS) {
        const res = await app.inject({ method: route.method, url: route.url, headers: { authorization: `Bearer ${raw}` }, payload: route.method === "POST" ? { now: 0 } : undefined });
        expect([200, 400, 404], `${route.method} ${route.url}: ${res.body}`).toContain(res.statusCode);
      }
    });
  }

  it("the writes keep their narrow scopes: a self-service key cannot publish a schedule", async () => {
    const res = await app.inject({ method: "POST", url: "/api/contributors/schedules", headers: { authorization: `Bearer ${key([...SELF_SERVICE_KEY_SCOPES])}` }, payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json().required_scopes).toEqual(["schedule:publish"]);
  });
});
