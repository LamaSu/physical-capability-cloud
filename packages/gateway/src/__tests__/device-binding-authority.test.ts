import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { sql } from "@pcc/store";
import { AUTHENTICATION_REQUIRED } from "../auth/kernel-authority.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { getJobFacade } from "../facades/index.js";
import { jobSubmitRoutes } from "../routes/job-submit.js";
import { setupRoutes } from "../routes/setup.js";
import { _clearSessionsForTesting, wizardRoutes } from "../routes/wizard.js";
import { auditService } from "../services/audit-service.js";
import { refuseDeviceAction, refuseDeviceBinding } from "../services/device-binding-authority.js";
import { __resetOperatorFunnelState } from "../services/funnel-tracker.js";

vi.unmock("../services/feature-switches.js");

// Keep the database and facades real; only physical runtime calls are simulated.
const runtime = vi.hoisted(() => ({
  refreshDeviceFromDb: vi.fn(),
  checkDeviceHealth: vi.fn(),
}));
vi.mock("../services/kernel-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/kernel-service.js")>();
  return { ...original, getKernelService: () => runtime };
});

const ADMIN_KEY = "device-binding-test-admin";
const CALLER = (operator: string) => ({ "x-test-caller": operator });
const ADMIN = { "x-admin-key": ADMIN_KEY };
const FORBIDDEN = {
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

function seedDevice(id = "D", kernelId = "K1"): void {
  getRepos().kernels.insertDevice({
    id, kernelId, type: "machine", model: "Test printer", firmware: "1",
    status: "idle", contributesToCapabilities: ["fdm"],
    lastUpdated: "2025-01-01T00:00:00.000Z", adapterType: "octoprint",
    capabilities: ["fdm"], healthStatus: "offline", lastHealthCheck: 123,
  });
}

function snapshot() {
  const repos = getRepos();
  return {
    devices: [
      ...repos.kernels.findDevicesByKernel("K1"),
      ...repos.kernels.findDevicesByKernel("K2"),
    ],
    capabilities: repos.capabilities.findAll(),
    audit: auditService.query({ limit: 1000 }),
  };
}

const registrations = [
  {
    url: "/api/setup/register-device",
    status: 201,
    payload: (id = "D", kernelId = "K1") => ({
      kernelId, deviceId: id, type: "machine", model: "Test printer",
      adapterType: "octoprint", capabilities: ["fdm"],
    }),
  },
  {
    url: "/api/devices/register",
    status: 200,
    payload: (id = "D", kernelId = "K1") => ({
      kernelId, id, type: "machine", model: "Test printer",
      adapterType: "octoprint", capabilities: ["fdm"],
    }),
  },
];

describe("Device binding authority", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    process.env.PCC_ADMIN_KEY = ADMIN_KEY;
    process.env.PCC_DB_PATH = ":memory:";
    process.env.PCC_FUNNEL_ENABLED = "true";
    delete process.env.DATABASE_URL;
    delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
    closeStore();
    initStore({ seed: false });
    seedKernel("K1", "op-one");
    seedKernel("K2", "op-two");
    __resetOperatorFunnelState();
    _clearSessionsForTesting();
    runtime.refreshDeviceFromDb.mockReset();
    runtime.checkDeviceHealth.mockReset().mockResolvedValue({ healthy: true, details: "idle" });

    app = Fastify({ logger: false });
    app.decorateRequest("operatorId", null);
    app.decorateRequest("userId", null);
    app.addHook("onRequest", async (req) => {
      const caller = req.headers["x-test-caller"];
      if (typeof caller === "string") {
        (req as { operatorId?: string }).operatorId = caller;
        (req as { userId?: string }).userId = caller;
      }
    });
    await app.register(setupRoutes);
    await app.register(jobSubmitRoutes);
    await app.register(wizardRoutes);
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    closeStore();
    _clearSessionsForTesting();
    __resetOperatorFunnelState();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  for (const registration of registrations) {
    describe(registration.url, () => {
      it("refuses another kernel's operator without any side effects", async () => {
        const before = snapshot();
        const register = vi.spyOn(getJobFacade(), "registerDevice");
        const res = await app.inject({
          method: "POST", url: registration.url, headers: CALLER("op-two"),
          payload: registration.payload(),
        });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual(FORBIDDEN);
        expect(getRepos().kernels.findDeviceById("D")).toBeUndefined();
        expect(snapshot()).toEqual(before);
        expect(register).not.toHaveBeenCalled();
        expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
      });

      it("refuses an anonymous caller without any side effects", async () => {
        const before = snapshot();
        const register = vi.spyOn(getJobFacade(), "registerDevice");
        const res = await app.inject({
          method: "POST", url: registration.url, payload: registration.payload(),
        });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual(AUTHENTICATION_REQUIRED);
        expect(getRepos().kernels.findDeviceById("D")).toBeUndefined();
        expect(snapshot()).toEqual(before);
        expect(register).not.toHaveBeenCalled();
        expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
      });

      it("allows the recorded kernel operator to register a device", async () => {
        const res = await app.inject({
          method: "POST", url: registration.url, headers: CALLER("op-one"),
          payload: registration.payload(),
        });
        expect(res.statusCode).toBe(registration.status);
        expect(getRepos().kernels.findDeviceById("D")).toMatchObject({ id: "D", kernelId: "K1" });
      });

      it("allows the gateway admin to register a device", async () => {
        const res = await app.inject({
          method: "POST", url: registration.url, headers: ADMIN,
          payload: registration.payload(),
        });
        expect(res.statusCode).toBe(registration.status);
        expect(getRepos().kernels.findDeviceById("D")?.kernelId).toBe("K1");
      });

      it("preserves the missing-fields 400 before authentication", async () => {
        const before = snapshot();
        const res = await app.inject({ method: "POST", url: registration.url, payload: {} });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("missing_required_fields");
        expect(snapshot()).toEqual(before);
      });

      it("preserves the kernel authority's unknown-kernel refusal", async () => {
        const before = snapshot();
        const res = await app.inject({
          method: "POST", url: registration.url, headers: CALLER("op-one"),
          payload: registration.payload("D", "missing-kernel"),
        });
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({
          error: "kernel_not_found", message: "No kernel with this id is registered.",
        });
        expect(snapshot()).toEqual(before);
        expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
      });

      it("fails closed before writing when the kernel authority read fails", async () => {
        const before = snapshot();
        const register = vi.spyOn(getJobFacade(), "registerDevice");
        const read = vi.spyOn(getStore().db, "select").mockImplementation(() => {
          throw new Error("kernel read unavailable");
        });
        const res = await app.inject({
          method: "POST", url: registration.url, headers: CALLER("op-one"),
          payload: registration.payload(),
        });
        read.mockRestore();
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({
          error: "read_failed",
          message: "The kernel could not be read to check who operates it. Try again shortly.",
        });
        expect(snapshot()).toEqual(before);
        expect(register).not.toHaveBeenCalled();
        expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
      });
    });
  }

  it("keeps the signups 409 before missing-field validation and authentication", async () => {
    getStore().db.run(sql`UPDATE feature_switches SET enabled = 0 WHERE name = 'signups'`);
    const before = snapshot();
    const register = vi.spyOn(getJobFacade(), "registerDevice");
    const res = await app.inject({ method: "POST", url: "/api/devices/register", payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "feature_paused", feature: "signups", message: "Sign-up is paused." });
    expect(snapshot()).toEqual(before);
    expect(register).not.toHaveBeenCalled();
  });

  it("keeps setup field validation ahead of the ownership check", async () => {
    const before = snapshot();
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device",
      payload: { ...registrations[0].payload(), adapterType: "invalid" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_adapter_type");
    expect(snapshot()).toEqual(before);
  });

  it("requires both hosts' authority for a move and transfers control with the stable id", async () => {
    seedDevice();
    const payload = registrations[0].payload("D", "K2");
    const before = snapshot();

    for (const operator of ["op-two", "op-one"]) {
      const refused = await app.inject({
        method: "POST", url: "/api/setup/register-device", headers: CALLER(operator), payload,
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toEqual(FORBIDDEN);
      expect(getRepos().kernels.findDeviceById("D")?.kernelId).toBe("K1");
      expect(snapshot()).toEqual(before);
      expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
    }

    const moved = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: ADMIN, payload,
    });
    expect(moved.statusCode).toBe(201);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({ id: "D", kernelId: "K2" });
    expect(getRepos().kernels.findDevicesByKernel("K1")).toEqual([]);
    expect(getRepos().kernels.findDevicesByKernel("K2").map((device) => device.id)).toEqual(["D"]);

    runtime.refreshDeviceFromDb.mockClear();
    const afterMove = snapshot();
    const previousHostHealth = await app.inject({
      method: "POST", url: "/api/devices/D/health", headers: CALLER("op-one"),
    });
    expect(previousHostHealth.statusCode).toBe(403);
    expect(previousHostHealth.json()).toEqual(FORBIDDEN);
    expect(snapshot()).toEqual(afterMove);
    expect(runtime.checkDeviceHealth).not.toHaveBeenCalled();

    const currentHostHealth = await app.inject({
      method: "POST", url: "/api/devices/D/health", headers: CALLER("op-two"),
    });
    expect(currentHostHealth.statusCode).toBe(200);
    expect(currentHostHealth.json()).toEqual({ healthy: true, details: "idle" });
    expect(runtime.checkDeviceHealth).toHaveBeenCalledTimes(1);
    expect(runtime.checkDeviceHealth).toHaveBeenCalledWith("D");

    const afterHealth = snapshot();
    const reclaim = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CALLER("op-one"),
      payload: registrations[0].payload(),
    });
    expect(reclaim.statusCode).toBe(403);
    expect(reclaim.json()).toEqual(FORBIDDEN);
    expect(getRepos().kernels.findDeviceById("D")?.kernelId).toBe("K2");
    expect(snapshot()).toEqual(afterHealth);
    expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
  });

  it("clears the previous site's health and audits the previous kernel when a device moves", async () => {
    seedDevice();
    getRepos().kernels.updateDevice("D", { healthStatus: "healthy", lastHealthCheck: 456 });

    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: ADMIN,
      payload: registrations[0].payload("D", "K2"),
    });

    expect(res.statusCode).toBe(201);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({
      id: "D", kernelId: "K2", healthStatus: "unknown", lastHealthCheck: null,
    });
    const audit = auditService.query({ eventType: "device.updated", resourceId: "D" });
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ kernelId: "K2", previousKernelId: "K1" });
  });

  it("preserves health and omits the previous kernel when re-registering on the same host", async () => {
    seedDevice();
    getRepos().kernels.updateDevice("D", { healthStatus: "healthy", lastHealthCheck: 456 });

    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CALLER("op-one"),
      payload: registrations[0].payload("D", "K1"),
    });

    expect(res.statusCode).toBe(200);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({
      id: "D", kernelId: "K1", healthStatus: "healthy", lastHealthCheck: 456,
    });
    const audit = auditService.query({ eventType: "device.updated", resourceId: "D" });
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ kernelId: "K1" });
    expect(audit[0].metadata).not.toHaveProperty("previousKernelId");
  });

  it.each(["op-two", undefined])("refuses health checks from %s without changing device health or funnel stages", async (operator) => {
    seedDevice();
    const before = snapshot();
    const res = await app.inject({
      method: "POST", url: "/api/devices/D/health",
      headers: operator ? CALLER(operator) : {},
    });
    expect(res.statusCode).toBe(operator ? 403 : 401);
    expect(res.json()).toEqual(operator ? FORBIDDEN : AUTHENTICATION_REQUIRED);
    expect(getRepos().kernels.findDeviceById("D")).toMatchObject({
      healthStatus: "offline", lastHealthCheck: 123,
    });
    expect(snapshot()).toEqual(before);
    expect(runtime.checkDeviceHealth).not.toHaveBeenCalled();
  });

  it("allows the admin to health-check a device", async () => {
    seedDevice();
    const res = await app.inject({ method: "POST", url: "/api/devices/D/health", headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(getRepos().kernels.findDeviceById("D")?.healthStatus).toBe("healthy");
    expect(runtime.checkDeviceHealth).toHaveBeenCalledTimes(1);
    expect(runtime.checkDeviceHealth).toHaveBeenCalledWith("D");
  });

  it("preserves the existing unknown-device health response", async () => {
    runtime.checkDeviceHealth.mockResolvedValue({ healthy: false, details: "device_not_found" });
    const before = snapshot();
    const res = await app.inject({ method: "POST", url: "/api/devices/unknown/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ healthy: false, details: "device_not_found" });
    expect(snapshot()).toEqual(before);
  });

  it.each(["/api/setup/register-device", "/api/devices/D/health"])("fails closed on %s when the current device cannot be read", async (url) => {
    seedDevice();
    const before = snapshot();
    const read = vi.spyOn(getRepos().kernels, "findDeviceById").mockImplementation(() => {
      throw new Error("device read unavailable");
    });
    const res = await app.inject({
      method: "POST", url, headers: CALLER("op-one"),
      ...(url === "/api/setup/register-device" ? { payload: registrations[0].payload() } : {}),
    });
    read.mockRestore();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      error: "read_failed",
      message: "The device could not be read to check its current kernel. Try again shortly.",
    });
    expect(snapshot()).toEqual(before);
    expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
    expect(runtime.checkDeviceHealth).not.toHaveBeenCalled();
  });

  it("propagates the previous host's failed authority read before moving a device", async () => {
    seedDevice();
    const before = snapshot();
    const originalSelect = getStore().db.select.bind(getStore().db);
    // The target kernel and device can be read; the source kernel cannot.
    const read = vi.spyOn(getStore().db, "select")
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(originalSelect)
      .mockImplementationOnce(() => { throw new Error("previous kernel read unavailable"); });
    const res = await app.inject({
      method: "POST", url: "/api/setup/register-device", headers: CALLER("op-two"),
      payload: registrations[0].payload("D", "K2"),
    });
    read.mockRestore();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      error: "read_failed",
      message: "The kernel could not be read to check who operates it. Try again shortly.",
    });
    expect(snapshot()).toEqual(before);
    expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
  });

  it("lets admin authority bypass kernel and device reads even when the store is unavailable", () => {
    closeStore();
    const req = { headers: ADMIN, log: { warn: vi.fn() } } as never;
    expect(refuseDeviceBinding(req, "unregistered-kernel", "D")).toBeNull();
    expect(refuseDeviceAction(req, "D")).toBeNull();
  });

  it("refuses an anonymous binding before attempting a store read", () => {
    closeStore();
    const req = { headers: {}, log: { warn: vi.fn() } } as never;
    expect(refuseDeviceBinding(req, "K1", "D")).toEqual({
      status: 401, body: AUTHENTICATION_REQUIRED,
    });
  });

  async function deviceBuilderSession(): Promise<string> {
    // An unbound session lets the completing request supply the current caller.
    const created = await app.inject({
      method: "POST", url: "/api/wizard/sessions", payload: { track: "device-builder" },
    });
    expect(created.statusCode).toBe(201);
    const id: string = created.json().session.id;
    const steps = [
      { deviceName: "Wizard printer", deviceType: "machine" },
      { adapterType: "octoprint" },
      { capabilities: ["fdm"] },
      { connectionTested: true },
      { kernelId: "K1" },
    ];
    for (const [step, data] of steps.entries()) {
      const saved = await app.inject({
        method: "PUT", url: `/api/wizard/sessions/${id}/steps/${step}`, payload: { data },
      });
      expect(saved.statusCode).toBe(200);
    }
    return id;
  }

  it.each(["op-two", undefined])("skips wizard device registration for completing caller %s without writes", async (operator) => {
    const id = await deviceBuilderSession();
    const before = snapshot();
    const res = await app.inject({
      method: "POST", url: `/api/wizard/sessions/${id}/complete`,
      headers: operator ? CALLER(operator) : {},
    });
    expect(res.statusCode).toBe(200);
    const result = res.json().result;
    const registration = result.executedSteps.find((step: { name: string }) => step.name === "register-devices");
    expect(registration.status).toBe("skipped");
    expect(registration.data.deviceIds).toEqual([]);
    expect(registration.message).toMatch(/caller does not operate the kernel/i);
    expect(result.registeredDevices).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(runtime.refreshDeviceFromDb).not.toHaveBeenCalled();
  });

  it("registers wizard devices when the completing caller operates the kernel", async () => {
    const id = await deviceBuilderSession();
    const res = await app.inject({
      method: "POST", url: `/api/wizard/sessions/${id}/complete`, headers: CALLER("op-one"),
    });
    expect(res.statusCode).toBe(200);
    const result = res.json().result;
    expect(result.executedSteps.find((step: { name: string }) => step.name === "register-devices").status).toBe("success");
    expect(result.registeredDevices).toHaveLength(1);
    expect(getRepos().kernels.findDeviceById(result.registeredDevices[0])).toMatchObject({
      kernelId: "K1", model: "Wizard printer", adapterType: "octoprint",
    });
  });
});
