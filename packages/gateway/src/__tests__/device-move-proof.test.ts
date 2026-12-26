import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { EXPLICIT_CREDENTIAL_REQUIRED } from "../auth/kernel-authority.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { setupRoutes } from "../routes/setup.js";
import { auditService } from "../services/audit-service.js";
import { __resetOperatorFunnelState } from "../services/funnel-tracker.js";

vi.unmock("../services/feature-switches.js");

// Keep the database and authority checks real; only physical runtime calls are simulated.
const runtime = vi.hoisted(() => ({
  refreshDeviceFromDb: vi.fn(),
  checkDeviceHealth: vi.fn(),
}));
vi.mock("../services/kernel-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/kernel-service.js")>();
  return { ...original, getKernelService: () => runtime };
});

const ADMIN_KEY = "device-move-proof-test-admin";
const W = "0x1111111111111111111111111111111111111111";
const V = "0x2222222222222222222222222222222222222222";
const ADMIN = { "x-admin-key": ADMIN_KEY };
const CLAIM = (wallet = W) => ({ "x-test-caller": wallet });
const PROOF = (carrier: "key" | "cookie", wallet = W) => ({
  ...CLAIM(wallet),
  "x-test-proven-wallet": wallet,
  "x-test-proof-carrier": carrier,
});
const OPERATOR_PROOF_REQUIRED = {
  error: "forbidden",
  reason: "operator_proof_required",
  message: "Starting the machine again, or another decision about it, needs a key or session from a sign-in with the machine's operator wallet, or the administrator of this server (the admin secret together with an API key). If your machine was registered with an e-mail address and has no wallet, ask the administrator of this server.",
};
const NOT_KERNEL_OPERATOR = {
  error: "forbidden",
  reason: "not_kernel_operator",
  message: "Only this kernel's operator or the gateway admin may do this.",
};
const savedEnv = {
  PCC_ADMIN_KEY: process.env.PCC_ADMIN_KEY,
  PCC_DB_PATH: process.env.PCC_DB_PATH,
  PCC_FUNNEL_ENABLED: process.env.PCC_FUNNEL_ENABLED,
  DATABASE_URL: process.env.DATABASE_URL,
  RAILWAY_VOLUME_MOUNT_PATH: process.env.RAILWAY_VOLUME_MOUNT_PATH,
};

function seedKernel(id: string, operatorAddress: string): void {
  const now = new Date().toISOString();
  getRepos().kernels.insert({
    id, name: id, operatorAddress,
    location: { lat: 0, lng: 0 }, physicalAddress: "1 Test St",
    maxAssuranceTier: 2, publicKey: "pk", reputation: 0,
    totalJobsCompleted: 0, status: "online", registeredAt: now,
    lastHeartbeat: now, version: "1",
  });
}

function seedDevice(): void {
  getRepos().kernels.insertDevice({
    id: "D", kernelId: "K1", type: "machine", model: "Test printer", firmware: "1",
    status: "idle", contributesToCapabilities: ["fdm"],
    lastUpdated: "2025-01-01T00:00:00.000Z", adapterType: "octoprint",
    capabilities: ["fdm"], healthStatus: "offline", lastHealthCheck: 123,
  });
  getRepos().capabilities.insert({
    id: "cap-K1-fdm", kernelId: "K1", type: "fdm", name: "Test printer — fdm",
    description: "Existing device capability", materials: [], assuranceTiers: [0, 1],
    pricing: { currency: "USDC", baseCost: "0", minimum: "0" },
    availability: {}, location: { lat: 0, lng: 0 },
  });
}

function payload(deviceId = "D", kernelId = "K2") {
  return {
    kernelId, deviceId, type: "machine", model: "Test printer",
    adapterType: "octoprint", capabilities: ["fdm"],
  };
}

function snapshot() {
  const repos = getRepos();
  return {
    devices: ["K1", "K2", "K3"].flatMap((kernelId) => repos.kernels.findDevicesByKernel(kernelId)),
    capabilities: repos.capabilities.findAll(),
    audit: auditService.query({ limit: 1000 }),
  };
}

function expectUnchanged(before: ReturnType<typeof snapshot>): void {
  expect(getRepos().kernels.findDeviceById("D")?.kernelId).toBe("K1");
  expect(snapshot()).toEqual(before);
  expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
}

describe("Device moves require proof of both kernels' operator wallet", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    process.env.PCC_ADMIN_KEY = ADMIN_KEY;
    process.env.PCC_DB_PATH = ":memory:";
    process.env.PCC_FUNNEL_ENABLED = "true";
    delete process.env.DATABASE_URL;
    delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    closeStore();
    initStore({ seed: false });
    seedKernel("K1", W);
    seedKernel("K2", W);
    seedKernel("K3", V);
    seedDevice();
    __resetOperatorFunnelState();
    runtime.refreshDeviceFromDb.mockReset();
    runtime.checkDeviceHealth.mockReset().mockResolvedValue({ healthy: true, details: "idle" });

    app = Fastify({ logger: false });
    app.decorateRequest("operatorId", null);
    app.decorateRequest("userId", null);
    app.decorateRequest("provenWallet", null);
    app.decorateRequest("provenWalletCarrier", null);
    app.addHook("onRequest", async (req) => {
      const claim = req.headers["x-test-caller"];
      if (typeof claim === "string") {
        (req as { operatorId?: string }).operatorId = claim;
        (req as { userId?: string }).userId = claim;
      }
      const provenWallet = req.headers["x-test-proven-wallet"];
      if (typeof provenWallet === "string") req.provenWallet = provenWallet;
      const carrier = req.headers["x-test-proof-carrier"];
      if (carrier === "key" || carrier === "cookie") req.provenWalletCarrier = carrier;
    });
    await app.register(setupRoutes);
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    closeStore();
    __resetOperatorFunnelState();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("refuses a claimed shared operator without proof and leaves all state unchanged", async () => {
    const before = snapshot();
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CLAIM(), payload: payload(),
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(OPERATOR_PROOF_REQUIRED);
    expectUnchanged(before);
  });

  it("refuses cookie-only proof without writing or refreshing the runtime", async () => {
    const before = snapshot();
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: PROOF("cookie"), payload: payload(),
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(EXPLICIT_CREDENTIAL_REQUIRED);
    expectUnchanged(before);
  });

  it("moves the stable device id with key-carried proof and clears the previous site's health", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: PROOF("key"), payload: payload(),
    });

    expect(res.statusCode).toBe(201);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({
      id: "D", kernelId: "K2", healthStatus: "unknown", lastHealthCheck: null,
    });
    expect(getRepos().kernels.findDevicesByKernel("K1")).toEqual([]);
    expect(getRepos().kernels.findDevicesByKernel("K2").map((device) => device.id)).toEqual(["D"]);
    const audit = auditService.query({ eventType: "device.updated", resourceId: "D" });
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ kernelId: "K2", previousKernelId: "K1" });
    expect(runtime.refreshDeviceFromDb).toHaveBeenCalledTimes(1);
    expect(runtime.refreshDeviceFromDb).toHaveBeenCalledWith("D");
  });

  it("keeps the previous kernel's operate refusal ahead of proof checks", async () => {
    const before = snapshot();
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: PROOF("key", V),
      payload: payload("D", "K3"),
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(NOT_KERNEL_OPERATOR);
    expectUnchanged(before);
  });

  it("allows the gateway admin to move the device", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: ADMIN, payload: payload(),
    });

    expect(res.statusCode).toBe(201);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({ id: "D", kernelId: "K2" });
    expect(runtime.refreshDeviceFromDb).toHaveBeenCalledTimes(1);
    expect(runtime.refreshDeviceFromDb).toHaveBeenCalledWith("D");
  });

  it("keeps claim-only same-kernel re-registration and first registration unchanged", async () => {
    const repeated = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CLAIM(), payload: payload("D", "K1"),
    });
    expect(repeated.statusCode).toBe(200);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({
      id: "D", kernelId: "K1", healthStatus: "offline", lastHealthCheck: 123,
    });

    const created = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CLAIM(), payload: payload("E", "K1"),
    });
    expect(created.statusCode).toBe(201);
    expect(getRepos().kernels.findDeviceById("E")).toMatchObject({ id: "E", kernelId: "K1" });
  });

  it("fails closed when the previous kernel cannot be read during its decide check", async () => {
    const before = snapshot();
    const originalSelect = getStore().db.select.bind(getStore().db);
    // Target operate, device read, previous operate, and target decide all succeed.
    // An explicit proof is needed to reach the previous kernel's decide check.
    const read = vi.spyOn(getStore().db, "select")
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(() => { throw new Error("previous kernel decide read unavailable"); });
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: PROOF("key"), payload: payload(),
    });
    const reads = read.mock.calls.length;
    read.mockRestore();

    expect(reads).toBe(5);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      error: "read_failed",
      message: "The kernel could not be read to check who operates it. Try again shortly.",
    });
    expectUnchanged(before);
  });

  it("returns the target's first decide refusal before reading the previous kernel again", async () => {
    const before = snapshot();
    const originalSelect = getStore().db.select.bind(getStore().db);
    const read = vi.spyOn(getStore().db, "select")
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(() => { throw new Error("previous kernel decide read unavailable"); });
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CLAIM(), payload: payload(),
    });
    const reads = read.mock.calls.length;
    read.mockRestore();

    expect(reads).toBe(4);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(OPERATOR_PROOF_REQUIRED);
    expectUnchanged(before);
  });
});
