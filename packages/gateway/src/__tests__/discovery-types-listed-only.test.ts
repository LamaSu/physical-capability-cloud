import Fastify, { type FastifyInstance } from "fastify";
import { getRegisteredTypes } from "@pcc/contract-builder";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeStore, getRepos, initStore } from "../db.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import { resetCsdRegistry } from "../routes/csd.js";
import { kernelRoutes } from "../routes/kernels.js";
import { wellKnownRoutes } from "../routes/well-known.js";

const kernelId = "kernel-discovery-listed";
const liveType = "discovery.live";
const expiredType = "discovery.expired-only";
const scopedType = "discovery.tenant-only";
const malformedType = "discovery.malformed-expiry-only";

function unsetEnv(name: string): void {
  vi.stubEnv(name, "");
  delete process.env[name];
}

describe("discovery types and kernels count only live visible capabilities", () => {
  let app: FastifyInstance;
  let now: Date;
  let future: string;
  let past: string;

  function insertCapability(
    id: string,
    type: string,
    options: { tenantId?: string | null; validUntil?: string } = {},
  ): void {
    getRepos().capabilities.insert({
      id,
      kernelId,
      type,
      tenantId: options.tenantId ?? null,
      validUntil: options.validUntil ?? future,
      name: `capability ${id}`,
      materials: [],
      assuranceTiers: [0],
      pricing: { currency: "USDC", baseCost: "10", minimum: "10" },
      availability: {},
      location: { lat: 0, lng: 0 },
      queueDepth: 0,
    });
  }

  function headersFor(tenantId?: string): Record<string, string> {
    return tenantId === undefined ? {} : { "x-test-tenant": tenantId };
  }

  beforeEach(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    unsetEnv("DATABASE_URL");
    unsetEnv("RAILWAY_VOLUME_MOUNT_PATH");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_PUBLIC_URL", "http://127.0.0.1:3200"); // production does not start without it
    unsetEnv("PCC_DEMOS_ENABLED");
    closeStore();
    resetCsdRegistry();
    initStore({ seed: false });

    now = new Date();
    future = new Date(now.getTime() + 3600_000).toISOString();
    past = new Date(now.getTime() - 3600_000).toISOString();
    getRepos().kernels.insert({
      id: kernelId,
      name: "listed discovery kernel",
      operatorAddress: "0x123",
      location: { lat: 0, lng: 0 },
      physicalAddress: "test",
      maxAssuranceTier: 0,
      publicKey: "discovery-listed-key",
      status: "online",
      registeredAt: now.toISOString(),
      lastHeartbeat: now.toISOString(),
      validUntil: future,
      version: "1.0.0",
    });

    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const tenantId = req.headers["x-test-tenant"];
      if (typeof tenantId === "string") req.tenantId = tenantId;
    });
    await app.register(capabilityRoutes);
    await app.register(kernelRoutes);
    await app.register(wellKnownRoutes);
    await app.ready();
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      closeStore();
      resetCsdRegistry();
      vi.unstubAllEnvs();
    }
  });

  it("omits expired and malformed-expiry types while retaining live, template and CSD types", async () => {
    insertCapability("live", liveType);
    insertCapability("expired", expiredType, { validUntil: past });
    insertCapability("malformed", malformedType, { validUntil: "not-a-date" });
    insertCapability("duplicate", liveType);
    insertCapability("empty", "");

    const response = await app.inject({ method: "GET", url: "/api/capabilities/types" });
    expect(response.statusCode).toBe(200);
    const { types } = response.json<{ types: string[] }>();
    expect(types).toContain(liveType);
    expect(types).not.toContain(expiredType);
    expect(types).not.toContain(malformedType);
    expect(types).not.toContain("");
    expect(types).toEqual([...new Set(types)].sort());
    for (const type of getRegisteredTypes()) expect(types).toContain(type);
    // This built-in CSD has no compile-time capability template or catalog row.
    expect(getRegisteredTypes()).not.toContain("make-pizza");
    expect(types).toContain("make-pizza");
  });

  it.each([undefined, "tenant-b"])("keeps /types public for caller tenant %s", async (tenantId) => {
    insertCapability("live", liveType);
    insertCapability("scoped", scopedType, { tenantId: "tenant-b" });
    insertCapability("empty-tenant", "discovery.empty-tenant-only", { tenantId: "" });

    const response = await app.inject({
      method: "GET",
      url: "/api/capabilities/types",
      headers: headersFor(tenantId),
    });
    expect(response.statusCode).toBe(200);
    const { types } = response.json<{ types: string[] }>();
    expect(types).toContain(liveType);
    expect(types).not.toContain(scopedType);
    expect(types).not.toContain("discovery.empty-tenant-only");
  });

  it.each([
    { tenantId: undefined, types: [liveType] },
    { tenantId: "tenant-a", types: [liveType] },
    { tenantId: "tenant-b", types: [liveType, scopedType] },
  ])("kernel list exposes only caller-visible live rows for tenant $tenantId", async ({ tenantId, types }) => {
    insertCapability("live", liveType);
    insertCapability("expired", expiredType, { validUntil: past });
    insertCapability("scoped", scopedType, { tenantId: "tenant-b" });

    const response = await app.inject({ method: "GET", url: "/api/kernels", headers: headersFor(tenantId) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      kernels: [{ id: kernelId, capabilityCount: types.length, capabilityTypes: types, capabilities: types }],
    });
  });

  it.each([undefined, "tenant-b"])("kernel detail counts only live visible rows for tenant %s", async (tenantId) => {
    insertCapability("live", liveType);
    insertCapability("expired", expiredType, { validUntil: past });
    insertCapability("malformed", malformedType, { validUntil: "not-a-date" });
    insertCapability("scoped", scopedType, { tenantId: "tenant-b" });
    const types = tenantId === "tenant-b" ? [liveType, scopedType] : [liveType];

    const response = await app.inject({
      method: "GET",
      url: `/api/kernels/${kernelId}`,
      headers: headersFor(tenantId),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      kernel: { id: kernelId, capabilityCount: types.length, capabilityTypes: types, capabilities: types, discoveryStatus: "discoverable" },
    });
    const list = await app.inject({ method: "GET", url: "/api/kernels", headers: headersFor(tenantId) });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ kernels: [{ capabilityCount: types.length, capabilityTypes: types }] });
  });

  it("reports an expired-only kernel as not discoverable until a live public listing is added", async () => {
    insertCapability("expired", expiredType, { validUntil: past });
    const before = await app.inject({ method: "GET", url: `/api/kernels/${kernelId}` });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({
      kernel: { capabilityCount: 0, capabilityTypes: [], capabilities: [], discoveryStatus: "kernel-registered-not-discoverable" },
    });

    insertCapability("live", liveType);
    const after = await app.inject({ method: "GET", url: `/api/kernels/${kernelId}` });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({
      kernel: { capabilityCount: 1, capabilityTypes: [liveType], capabilities: [liveType], discoveryStatus: "discoverable" },
    });
  });

  it.each(["tenant-scoped", "expired"])("keeps active-listing staleness grace from all %s rows on both kernel routes", async (listing) => {
    getRepos().kernels.update(kernelId, { lastHeartbeat: past });
    insertCapability("hidden", scopedType, listing === "tenant-scoped"
      ? { tenantId: "tenant-b" }
      : { validUntil: past });

    const list = await app.inject({ method: "GET", url: "/api/kernels" });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      kernels: [{ id: kernelId, capabilityCount: 0, capabilityTypes: [], isStale: false }],
    });
    const detail = await app.inject({ method: "GET", url: `/api/kernels/${kernelId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      kernel: { id: kernelId, capabilityCount: 0, capabilityTypes: [], isStale: false },
    });
  });

  it.each([undefined, "tenant-b"])("keeps the agent card public and dedupes live types for tenant %s", async (tenantId) => {
    insertCapability("live", liveType);
    insertCapability("duplicate", liveType);
    insertCapability("expired", expiredType, { validUntil: past });
    insertCapability("malformed", malformedType, { validUntil: "not-a-date" });
    insertCapability("scoped", scopedType, { tenantId: "tenant-b" });

    const response = await app.inject({
      method: "GET",
      url: `/api/kernels/${kernelId}/agent-card.json`,
      headers: headersFor(tenantId),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body["x-pcc-capability-types"]).toEqual([liveType]);
    expect(body.description).toBe("Physical Capability Cloud kernel listed discovery kernel. 1 capability type(s).");
    expect(body.skills[0]).toMatchObject({
      description: `Discover capabilities offered by this kernel: ${liveType}.`,
      tags: ["discovery", "kernel", liveType],
    });
    for (const hiddenType of [expiredType, malformedType, scopedType]) {
      expect(response.body).not.toContain(hiddenType);
    }
  });

  it("shows a newly published public listing in types, the kernel list and the agent card without restarting", async () => {
    const publishedType = "discovery.newly-published";
    insertCapability("expired", publishedType, { validUntil: past });
    const beforeTypes = await app.inject({ method: "GET", url: "/api/capabilities/types" });
    const beforeKernels = await app.inject({ method: "GET", url: "/api/kernels" });
    const beforeCard = await app.inject({ method: "GET", url: `/api/kernels/${kernelId}/agent-card.json` });
    expect(beforeTypes.statusCode).toBe(200);
    expect(beforeTypes.json().types).not.toContain(publishedType);
    expect(beforeKernels.statusCode).toBe(200);
    expect(beforeKernels.json()).toMatchObject({ kernels: [{ capabilityCount: 0, capabilityTypes: [] }] });
    expect(beforeCard.statusCode).toBe(200);
    expect(beforeCard.json()["x-pcc-capability-types"]).toEqual([]);

    insertCapability("published", publishedType);
    const afterTypes = await app.inject({ method: "GET", url: "/api/capabilities/types" });
    const afterKernels = await app.inject({ method: "GET", url: "/api/kernels" });
    const afterCard = await app.inject({ method: "GET", url: `/api/kernels/${kernelId}/agent-card.json` });
    expect(afterTypes.statusCode).toBe(200);
    expect(afterTypes.json().types).toContain(publishedType);
    expect(afterKernels.statusCode).toBe(200);
    expect(afterKernels.json()).toMatchObject({ kernels: [{ capabilityCount: 1, capabilityTypes: [publishedType] }] });
    expect(afterCard.statusCode).toBe(200);
    expect(afterCard.json()["x-pcc-capability-types"]).toEqual([publishedType]);
    expect(afterCard.json().description).toContain("1 capability type(s).");
  });
});
