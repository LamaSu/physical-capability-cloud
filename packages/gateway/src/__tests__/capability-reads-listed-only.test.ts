import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeStore, getRepos, initStore } from "../db.js";
import { CapabilityFacade } from "../facades/capability.facade.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import { liveCapabilityTypes, loadCapabilityCandidates } from "../routes/requests.js";

const kernelId = "kernel-listed-reads";
const capabilityTypes: Record<string, string> = {
  P: "courier.dispatch",
  S: "scoped.only",
  E: "expired.only",
  X: "courier.dispatch",
  N: "courier.dispatch",
};
const routes = [
  { name: "detail", suffix: "" },
  { name: "button", suffix: "/button" },
  { name: "td", suffix: "/td" },
];

function unsetEnv(name: string): void {
  vi.stubEnv(name, "");
  delete process.env[name];
}

function insertCapability(id: string, tenantId: string | null, validUntil: string): void {
  getRepos().capabilities.insert({
    id,
    tenantId,
    validUntil,
    kernelId,
    type: capabilityTypes[id],
    name: `capability ${id}`,
    materials: [],
    assuranceTiers: [0],
    pricing: { currency: "USDC", baseCost: "10", minimum: "10" },
    availability: {},
    location: { lat: 0, lng: 0 },
    queueDepth: 0,
  });
}

function successBody(id: string, suffix: string): object {
  const capability = { id, kernelId, type: capabilityTypes[id], name: `capability ${id}` };
  if (suffix === "/button") return { capability };
  if (suffix === "/td") {
    return {
      id: `urn:pcc:capability:${id}`,
      title: capability.name,
      "pcc:kernelId": kernelId,
      "pcc:capabilityType": capability.type,
    };
  }
  return capability;
}

describe("capability reads and request planning list only live visible capabilities", () => {
  let app: FastifyInstance;
  let future: string;
  const facade = new CapabilityFacade();

  beforeEach(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    unsetEnv("DATABASE_URL");
    unsetEnv("RAILWAY_VOLUME_MOUNT_PATH");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PCC_PUBLIC_URL", "http://127.0.0.1:3200"); // production refuses to run without a public address
    unsetEnv("PCC_DEMOS_ENABLED");
    closeStore();
    initStore({ seed: false });

    const now = new Date();
    future = new Date(now.getTime() + 3600_000).toISOString();
    getRepos().kernels.insert({
      id: kernelId,
      name: "listed reads kernel",
      operatorAddress: "0x123",
      location: { lat: 0, lng: 0 },
      physicalAddress: "test",
      maxAssuranceTier: 0,
      publicKey: "listed-reads-key",
      status: "online",
      registeredAt: now.toISOString(),
      lastHeartbeat: now.toISOString(),
      validUntil: future,
      version: "1.0.0",
    });
    insertCapability("P", null, future);
    insertCapability("S", "tenant-a", future);
    insertCapability("E", null, new Date(now.getTime() - 3600_000).toISOString());
    insertCapability("X", "", future);

    app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const tenantId = req.headers["x-test-tenant"];
      if (typeof tenantId === "string") req.tenantId = tenantId;
    });
    await app.register(capabilityRoutes);
    await app.ready();
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      closeStore();
      vi.unstubAllEnvs();
    }
  });

  async function expectUnlisted(
    id: string,
    suffix: string,
    tenantId?: string,
  ): Promise<void> {
    const headers = tenantId === undefined ? {} : { "x-test-tenant": tenantId };
    const missing = await app.inject({
      method: "GET",
      url: `/api/capabilities/does-not-exist${suffix}`,
      headers,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      error: "CAPABILITY_NOT_FOUND",
      message: "capability 'does-not-exist' not found",
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/capabilities/${id}${suffix}`,
      headers,
    });
    expect(response.statusCode).toBe(404);
    // The existing missing-id response echoes the requested id. Preserve that
    // message shape while requiring every other field to match an unknown id.
    const missingBody = missing.json<{ error: string; message: string }>();
    expect(response.json()).toEqual({
      ...missingBody,
      message: missingBody.message.replace("'does-not-exist'", `'${id}'`),
    });
    expect(response.body).not.toContain("tenant-a");
    expect(response.body).not.toContain("expired");
  }

  it.each(routes)("anonymous $name reads return the public live capability", async ({ suffix }) => {
    const response = await app.inject({ method: "GET", url: `/api/capabilities/P${suffix}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(successBody("P", suffix));
  });

  it.each(routes.flatMap((route) => ["S", "E", "X"].map((id) => ({ ...route, id }))))(
    "anonymous $name reads hide $id with the unknown-id error shape",
    async ({ id, suffix }) => {
      await expectUnlisted(id, suffix);
    },
  );

  it.each(routes)("$name reads return a live capability to its own tenant", async ({ suffix }) => {
    const response = await app.inject({
      method: "GET",
      url: `/api/capabilities/S${suffix}`,
      headers: { "x-test-tenant": "tenant-a" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(successBody("S", suffix));
  });

  it.each(routes)("$name reads hide another tenant's capability", async ({ suffix }) => {
    await expectUnlisted("S", suffix, "tenant-b");
  });

  it.each(routes)("$name reads hide expired capabilities from tenant callers", async ({ suffix }) => {
    await expectUnlisted("E", suffix, "tenant-a");
  });

  it("reads renewed and newly inserted public capabilities without restarting", async () => {
    await expectUnlisted("E", "");
    getRepos().capabilities.update("E", { validUntil: future });
    const renewed = await app.inject({ method: "GET", url: "/api/capabilities/E" });
    expect(renewed.statusCode).toBe(200);
    expect(renewed.json()).toMatchObject(successBody("E", ""));

    insertCapability("N", null, future);
    const inserted = await app.inject({ method: "GET", url: "/api/capabilities/N" });
    expect(inserted.statusCode).toBe(200);
    expect(inserted.json()).toMatchObject(successBody("N", ""));
  });

  it("loads only current public live planner candidates, including new rows", () => {
    expect(loadCapabilityCandidates().map((row) => row.id).sort()).toEqual(["P"]);
    insertCapability("N", null, future);
    expect(loadCapabilityCandidates().map((row) => row.id).sort()).toEqual(["N", "P"]);
  });

  it("lists only types from public live planner candidates", () => {
    const types = liveCapabilityTypes();
    expect(types).toContain("courier.dispatch");
    expect(types).not.toContain("expired.only");
    expect(types).not.toContain("scoped.only");
    expect(types).toEqual(["courier.dispatch"]);
  });

  it("keeps internal getById reads unchanged when listedFor is omitted", async () => {
    expect(await facade.getById("E")).toMatchObject({
      success: true,
      data: successBody("E", ""),
    });
  });

  it("uses the existing missing-id error when facade listing is requested", async () => {
    const missing = await facade.getById("does-not-exist", { listedFor: { tenantId: null } });
    expect(missing).toMatchObject({
      success: false,
      error: {
        code: "CAPABILITY_NOT_FOUND",
        message: "capability 'does-not-exist' not found",
        httpStatus: 404,
      },
    });
    for (const id of ["S", "E", "X"]) {
      const result = await facade.getById(id, { listedFor: { tenantId: null } });
      expect(result.success).toBe(false);
      expect(!result.success && result.error).toEqual({
        ...(!missing.success ? missing.error : {}),
        message: `capability '${id}' not found`,
      });
    }
  });
});
