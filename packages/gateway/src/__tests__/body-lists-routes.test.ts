/**
 * Lists of capability types and compose references are measured before the schema reads the
 * body: an artifact's (on save and on modify), an asset budget's and an intent's, at most 64 each, refused by
 * the list's name in a short answer.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { artifactsRoutes, _clearArtifactsForTests } from "../routes/artifacts.js";
import { assetOutboundRoutes, _clearAssetOutboundForTests } from "../routes/asset-outbound.js";
import { intentIngestRoutes, _clearIntentIngestCacheForTesting } from "../routes/intent-ingest.js";
import { computeCompositionSignature } from "@pcc/spec";

const numbers = (n: number) => Array.from({ length: n }, () => 0);
const names = (n: number) => Array.from({ length: n }, (_, i) => `TEST_type_${i}`);

function expectRefused(res: { statusCode: number; body: string; json(): any }, field: string, n: number) {
  expect(res.statusCode).toBe(400);
  expect(res.body.length).toBeLessThan(1024);
  expect(res.json()).toMatchObject({ error: "invalid_body", field, max: 64 });
  expect(res.json().message).toContain(`holds at most 64 entries; this one holds ${n}`);
}

describe("an artifact's lists", () => {
  let app: FastifyInstance;
  const TEST_OWNER = { authorization: "Bearer TEST_key_owner" };
  beforeAll(async () => { app = Fastify({ logger: false }); await app.register(artifactsRoutes); await app.ready(); });
  afterAll(async () => { await app.close(); });
  beforeEach(() => { _clearArtifactsForTests(); });
  const manifest = { csd: "pcc://artifacts/dashboard/v1", title: "TEST_title", sections: [{ heading: "TEST_heading", windows: [{ kind: "note", text: "TEST_note" }] }] };
  const save = (over: object) => app.inject({ method: "POST", url: "/api/artifacts", headers: TEST_OWNER,
    payload: { name: "TEST_artifact", capabilityTypes: ["TEST_type"], manifest, visibility: "public", ...over } });

  it("refuses 65 capability types or compose references on save, and 100,000, by the list's name", async () => {
    for (const n of [65, 100_000]) {
      expectRefused(await save({ capabilityTypes: numbers(n) }), "capabilityTypes", n);
      expectRefused(await save({ composeRefs: numbers(n) }), "composeRefs", n);
    }
  });

  it("refuses 65 capability types on modify, and reads 64 on save", async () => {
    const saved = await save({ capabilityTypes: names(64) });
    expect(saved.statusCode).toBeLessThan(300);
    expect(saved.json().capabilityTypes).toHaveLength(64);
    const res = await app.inject({ method: "PUT", url: `/api/artifacts/${saved.json().id}`, headers: TEST_OWNER, payload: { capabilityTypes: numbers(65) } });
    expectRefused(res, "capabilityTypes", 65);
  });

  it("names at most ten faults of a manifest with 100,000 bad sections, on save and on modify", async () => {
    const bad = { ...manifest, sections: numbers(100_000) };
    const saved = await save({});
    expect(saved.statusCode).toBeLessThan(300);
    for (const res of [await save({ manifest: bad }),
      await app.inject({ method: "PUT", url: `/api/artifacts/${saved.json().id}`, headers: TEST_OWNER, payload: { manifest: bad } })]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("invalid_body");
      expect(res.json().details).toHaveLength(10);
      expect(res.body.length).toBeLessThan(4096);
    }
  });
});

describe("an asset budget's capability types", () => {
  let app: FastifyInstance;
  // The first public test account of the local chain (31337).
  const TEST_WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => { (req as unknown as { provenWallet: string | null }).provenWallet = TEST_WALLET; });
    await app.register(assetOutboundRoutes);
    await app.ready();
  });
  afterAll(async () => { await app.close(); });
  beforeEach(() => { _clearAssetOutboundForTests(); });
  const put = (allowedCapabilityTypes: unknown[]) => app.inject({ method: "PUT", url: "/api/assets/TEST_asset/budget",
    payload: { ownerDid: `did:pkh:eip155:31337:${TEST_WALLET}`, budgetCapUSD: 1000, dailyCapUSD: 200, allowedCapabilityTypes } });

  it("refuses 65, and 100,000, by the list's name; reads 64", async () => {
    for (const n of [65, 100_000]) expectRefused(await put(numbers(n)), "allowedCapabilityTypes", n);
    const res = await put(names(64));
    expect(res.statusCode).toBe(201);
    expect(res.json().allowedCapabilityTypes).toHaveLength(64);
  });
});

describe("an intent's capability types", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.decorateRequest("operatorId", null);
    app.addHook("onRequest", async (req) => { (req as unknown as { operatorId: string }).operatorId = "TEST_operator"; });
    await app.register(intentIngestRoutes);
    await app.ready();
  });
  afterAll(async () => { await app.close(); _clearIntentIngestCacheForTesting(); });
  const ingest = (capabilityTypes: unknown[], compositionSignature = computeCompositionSignature(["TEST_type_0"], []), over: object = {}) =>
    app.inject({ method: "POST", url: "/api/intents/ingest",
      payload: { id: "TEST_intent", source: "mcp_broker", compositionSignature,
        capabilityTypes, summary: "TEST_summary", budgetBand: "100_1k", urgencyBand: "standard", createdAt: new Date().toISOString(), ...over } });

  it("refuses 65, and 100,000, by the list's name before the envelope is read", async () => {
    for (const n of [65, 100_000]) {
      const res = await ingest(numbers(n));
      expect(res.statusCode).toBe(400);
      expect(res.body.length).toBeLessThan(1024);
      expect(res.json()).toMatchObject({ error: "invalid_envelope", field: "capabilityTypes", max: 64 });
      expect(res.json().message).toContain(`holds at most 64 entries; this one holds ${n}`);
    }
  });

  it("reads 64", async () => {
    const res = await ingest(names(64), computeCompositionSignature(names(64), []));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: true, envelopeId: "TEST_intent" });
  });

  it("names at most ten faults of an envelope with 100,000 bad embedding values", async () => {
    const res = await ingest(names(1), undefined, { embeddingQuantized: Array.from({ length: 100_000 }, () => "") });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_envelope");
    expect(res.json().details).toHaveLength(10);
    expect(res.body.length).toBeLessThan(4096);
  });
});
