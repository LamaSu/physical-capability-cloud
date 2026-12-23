/**
 * KernelService ↔ SafetyGateway wiring tests.
 *
 * A device that acknowledges load_gcode and fails start records real failures.
 * Three paths exercise admission, command sends and device health.
 *
 *   1. Start failures trip the breaker at its configured threshold, and the
 *      next job is refused with circuit_open.
 *   2. listDevices() reflects real adapter status + breaker state, not a
 *      hardcoded "healthy".
 *
 * External services (Sentry, SSE, storage, chain) are mocked so the test runs
 * purely in-memory — same approach as tracing.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";

// ── Mocks (hoisted before imports) ────────────────────────────────────────────
// Sentry: startSpanManual must invoke its callback so runner.run() executes.
vi.mock("../sentry.js", () => ({
  initSentry: vi.fn(),
  isSentryEnabled: vi.fn().mockReturnValue(false),
  Sentry: {
    startSpan: vi.fn().mockImplementation(async (_o: unknown, cb: () => Promise<unknown>) => cb()),
    startSpanManual: vi.fn().mockImplementation((_o: unknown, cb: (span: object) => void) => {
      cb({ end: vi.fn(), setStatus: vi.fn() });
    }),
    addBreadcrumb: vi.fn(),
    captureException: vi.fn(),
    flush: vi.fn().mockResolvedValue(true),
    init: vi.fn(),
    withScope: vi.fn().mockImplementation((cb: (s: object) => void) => cb({ setTag: vi.fn(), setExtra: vi.fn() })),
  },
}));

vi.mock("../sse/stream-hub.js", () => ({
  streamHub: { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() },
}));

// Storage + chain are only reached on the success path; mock them so importing
// kernel-service → settlement-service has no import-time side effects.
vi.mock("@pcc/kernel/evidence-storage-factory", () => ({
  createEvidenceStorage: vi.fn().mockResolvedValue({
    init: vi.fn().mockResolvedValue(undefined),
    isReady: vi.fn().mockReturnValue(true),
    archiveBundle: vi.fn().mockResolvedValue({ cid: "bafytest_ks_safety" }),
    archiveEncryptedBundle: vi.fn().mockResolvedValue({ cid: "bafytest_ks_safety_enc" }),
    retrieveBundle: vi.fn().mockResolvedValue({}),
    stop: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock("../contracts/escrow-client.js", () => ({
  submitEvidence: vi.fn().mockResolvedValue({ transactionHash: "0xks_safety_evidence" }),
  releaseMilestone: vi.fn().mockResolvedValue({ transactionHash: "0xks_safety_release" }),
  isWriteEnabled: vi.fn().mockReturnValue(false),
  getSignerAddress: vi.fn().mockReturnValue(undefined),
  isBatchEnabled: vi.fn().mockReturnValue(false),
  getSmartAccountAddress: vi.fn().mockReturnValue(undefined),
  submitSettlement: vi.fn(),
  flushSettlements: vi.fn(),
  getQueueStatus: vi.fn().mockReturnValue({ pending: 0, totalValue: 0n }),
  getEpochHistory: vi.fn().mockReturnValue([]),
  MilestoneStatus: {},
  milestoneStatusName: vi.fn().mockReturnValue("unknown"),
}));

vi.mock("../contracts/batch-settlement.js", () => ({
  isBatchEnabled: vi.fn().mockReturnValue(false),
  getSmartAccountAddress: vi.fn().mockReturnValue(null),
  submitSettlement: vi.fn(),
  flushSettlements: vi.fn().mockResolvedValue({ epochId: "e", totalIntents: 0, batches: [], byAgent: {}, byOperation: {}, startedAt: 0, completedAt: 0 }),
  getQueueStatus: vi.fn().mockReturnValue({ pending: 0, totalValue: 0n, oldestIntentAge: 0 }),
  getEpochHistory: vi.fn().mockReturnValue([]),
  initBatchSettlement: vi.fn().mockResolvedValue(undefined),
  stopBatchSettlement: vi.fn(),
}));

// ── Imports (after mocks) ─────────────────────────────────────────────────────
import { initStore, closeStore, getRepos, getStore } from "../db.js";
import { schema } from "@pcc/store";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNAVAILABLE_POLICY_CASES, applyUnavailablePolicy } from "./helpers/emergency-stop-policy-cases.js";
import { Sentry } from "../sentry.js";
import { KernelService, initKernelService, resetKernelService } from "../services/kernel-service.js";
import {
  JobRunner,
  getSafetyGateway,
  initSafetyGateway,
  resetSafetyGateway,
  registerMachineAdapter,
  unregisterMachineAdapter,
} from "@pcc/kernel";
import type { MachineAdapter, KernelConfig } from "@pcc/kernel";

// ── Test adapters ─────────────────────────────────────────────────────────────
// Minimal MachineAdapter implementations. Parameters/ReturnType tricks keep the
// import surface to just the MachineAdapter type.

/** Acknowledges load_gcode and fails start without timers. */
class FailingLoadAdapter implements MachineAdapter {
  readonly id: string;
  readonly type = "fdm" as const;
  readonly source: MachineAdapter["source"];
  constructor(id: string, kernelId: string) {
    this.id = id;
    this.source = { deviceId: id, deviceType: "controller", kernelId };
  }
  async getStatus(): ReturnType<MachineAdapter["getStatus"]> {
    return "idle";
  }
  async execute(command: Parameters<MachineAdapter["execute"]>[0]): ReturnType<MachineAdapter["execute"]> {
    return { success: command.type === "load_gcode", message: "simulated device failure" };
  }
  async getProgress(): Promise<number> {
    return 0;
  }
  onEvidence(_cb: Parameters<MachineAdapter["onEvidence"]>[0]): void {}
  // It emits nothing, so nothing is ever outstanding (the runner refuses an adapter without it).
  async quiesceEvidence(): Promise<void> {}
  async dispose(): Promise<void> {}
}

/** Always reports offline via getStatus() — for the health-derivation test. */
class OfflineAdapter implements MachineAdapter {
  readonly id: string;
  readonly type = "fdm" as const;
  readonly source: MachineAdapter["source"];
  constructor(id: string, kernelId: string) {
    this.id = id;
    this.source = { deviceId: id, deviceType: "controller", kernelId };
  }
  async getStatus(): ReturnType<MachineAdapter["getStatus"]> {
    return "offline";
  }
  async execute(): ReturnType<MachineAdapter["execute"]> {
    return { success: true };
  }
  async getProgress(): Promise<number> {
    return 0;
  }
  onEvidence(_cb: Parameters<MachineAdapter["onEvidence"]>[0]): void {}
  // It emits nothing, so nothing is ever outstanding (the runner refuses an adapter without it).
  async quiesceEvidence(): Promise<void> {}
  async dispose(): Promise<void> {}
}

/** Released by the test: until then, the held job's device stays claimed by it. */
let releaseHeld: () => void = () => {};
let held: Promise<void> = Promise.resolve();

/**
 * Runs every job to completion at once (reporting it as evidence), but its quiesceEvidence()
 * answers only once the test releases it, so the first job holds the device and every later
 * job is refused busy.
 */
class HeldAdapter implements MachineAdapter {
  readonly id: string;
  readonly type = "fdm" as const;
  readonly source: MachineAdapter["source"];
  readonly commands: string[] = [];
  private readonly listeners: Array<Parameters<MachineAdapter["onEvidence"]>[0]> = [];
  constructor(id: string, kernelId: string) {
    this.id = id;
    this.source = { deviceId: id, deviceType: "controller", kernelId };
  }
  async getStatus(): ReturnType<MachineAdapter["getStatus"]> {
    return "busy";
  }
  async execute(command: Parameters<MachineAdapter["execute"]>[0]): ReturnType<MachineAdapter["execute"]> {
    this.commands.push(command.type);
    if (command.type === "start") {
      const event = { type: "execution_completed" as const, timestamp: new Date().toISOString(), source: this.source, payload: {} };
      for (const listener of this.listeners) listener(event);
    }
    return { success: true };
  }
  async getProgress(): Promise<number> {
    return 100;
  }
  onEvidence(cb: Parameters<MachineAdapter["onEvidence"]>[0]): void {
    this.listeners.push(cb);
  }
  quiesceEvidence(): Promise<void> {
    return held;
  }
  async dispose(): Promise<void> {}
}

/** Records commands and finishes immediately, without holding the device. */
class RecordingAdapter extends HeldAdapter {
  async getStatus(): ReturnType<MachineAdapter["getStatus"]> {
    return "idle";
  }
  async quiesceEvidence(): Promise<void> {}
}

const HASH = `sha256:${"ab".repeat(32)}`;

const FAIL_TYPE = "test-fail-load-ks-safety";
const OFFLINE_TYPE = "test-offline-ks-safety";
const HELD_TYPE = "test-held-ks-safety";
const RECORDING_TYPE = "test-recording-ks-safety";
const DIFFERENT_ID_TYPE = "test-different-id-ks-safety";
const SLOW_TYPE = "test-slow-ks-safety";
let heldAdapter: HeldAdapter | undefined;
let recordingAdapter: RecordingAdapter | undefined;

async function waitFor(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  if (!pred()) throw new Error("waitFor: condition not met within timeout");
}

// ── Setup ─────────────────────────────────────────────────────────────────────
beforeAll(() => {
  // Register once; guard against a leftover registration from a prior run.
  try { unregisterMachineAdapter(FAIL_TYPE); } catch { /* not registered */ }
  try { unregisterMachineAdapter(OFFLINE_TYPE); } catch { /* not registered */ }
  registerMachineAdapter(FAIL_TYPE, (device, _cfg, kernelId) => new FailingLoadAdapter(device.id, kernelId));
  registerMachineAdapter(OFFLINE_TYPE, (device, _cfg, kernelId) => new OfflineAdapter(device.id, kernelId));
  try { unregisterMachineAdapter(HELD_TYPE); } catch { /* not registered */ }
  registerMachineAdapter(HELD_TYPE, (device, _cfg, kernelId) => (heldAdapter = new HeldAdapter(device.id, kernelId)));
  try { unregisterMachineAdapter(RECORDING_TYPE); } catch { /* not registered */ }
  registerMachineAdapter(RECORDING_TYPE, (device, _cfg, kernelId) => (recordingAdapter = new RecordingAdapter(device.id, kernelId)));
  registerMachineAdapter(DIFFERENT_ID_TYPE, (_device, _cfg, kernelId) => new OfflineAdapter("runtime-device-id", kernelId));
  registerMachineAdapter(SLOW_TYPE, (device, _cfg, kernelId) => {
    const adapter = new OfflineAdapter(device.id, kernelId);
    adapter.getStatus = () => new Promise(() => {});
    return adapter;
  });
});

afterAll(() => {
  try { unregisterMachineAdapter(FAIL_TYPE); } catch { /* already gone */ }
  try { unregisterMachineAdapter(OFFLINE_TYPE); } catch { /* already gone */ }
  try { unregisterMachineAdapter(HELD_TYPE); } catch { /* already gone */ }
  try { unregisterMachineAdapter(RECORDING_TYPE); } catch { /* already gone */ }
  try { unregisterMachineAdapter(DIFFERENT_ID_TYPE); } catch { /* already gone */ }
  try { unregisterMachineAdapter(SLOW_TYPE); } catch { /* already gone */ }
});

beforeEach(() => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_JOB_SUBMIT_QUEUE_ONLY", undefined);
  vi.stubEnv("NODE_ENV", "test");
  for (const key of ["KERNEL_CONFIG", "KERNEL_CONFIG_FILE", "KERNEL_ID"]) {
    vi.stubEnv(key, "");
    delete process.env[key];
  }
  initStore({ seed: false });
  resetSafetyGateway();
  vi.mocked(Sentry.startSpanManual).mockImplementation((_o: unknown, cb: (span: object) => void) => {
    cb({ end: vi.fn(), setStatus: vi.fn() });
  });
});

afterEach(() => {
  resetKernelService();
  resetSafetyGateway();
  closeStore();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// ── Real execution failures reach the breaker ─────────────────────────────────

describe("KernelService.submitJob — real device failures trip the breaker", () => {
  it("trips after threshold and rejects the next job with circuit_open", async () => {
    // failureThreshold: 2 → two failing jobs trip it (proves accumulation, and
    // that no phantom success resets the count between jobs).
    initSafetyGateway({ circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 } });
    const gw = getSafetyGateway();

    const config: KernelConfig = {
      kernelId: "kernel-ks-safety-fail",
      mockMode: false,
      devices: [{ id: "dev-fail", type: "machine", adapterType: FAIL_TYPE, config: {} }],
    };
    const svc = new KernelService(config);

    // Job 1 — fails.
    await svc.submitJob({ localRunAuthority: "decide", kernelId: config.kernelId, jobId: "ks-fail-1", gcodeHash: HASH, stepId: "s", assuranceTier: 0, deviceId: "dev-fail" });
    await waitFor(() => (gw.getStatus().circuits.get("dev-fail")?.failures ?? 0) >= 1);
    expect(gw.getStatus().circuits.get("dev-fail")?.state).toBe("closed"); // 1 of 2

    // Job 2 — fails → trips.
    await svc.submitJob({ localRunAuthority: "decide", kernelId: config.kernelId, jobId: "ks-fail-2", gcodeHash: HASH, stepId: "s", assuranceTier: 0, deviceId: "dev-fail" });
    await waitFor(() => gw.getStatus().circuits.get("dev-fail")?.state === "open");
    expect(gw.getStatus().circuits.get("dev-fail")?.state).toBe("open");

    // Job 3 — blocked by the tripped breaker (admission rejects before accepting).
    await expect(
      svc.submitJob({ localRunAuthority: "decide", kernelId: config.kernelId, jobId: "ks-fail-3", gcodeHash: HASH, stepId: "s", assuranceTier: 0, deviceId: "dev-fail" }),
    ).rejects.toThrow(/circuit_open|denied/i);
  });
});

describe("KernelService.submitJob — a busy refusal is not a device failure (#5205)", () => {
  it.each([
    ["with the Sentry lifecycle span", false],
    ["on the fallback path, when Sentry cannot start a span", true],
  ])("jobs refused because another job holds the device never open its breaker, and the next job is still admitted (%s)", async (_path, withoutSentry) => {
    const startSpanManual = vi.mocked(Sentry.startSpanManual);
    if (withoutSentry) {
      startSpanManual.mockImplementation(() => {
        throw new Error("Sentry not initialised");
      });
    }
    try {
      await busyRefusalsAreNotFailures(withoutSentry ? "kernel-ks-safety-busy-fallback" : "kernel-ks-safety-busy");
      expect(startSpanManual, "submissions that tried Sentry's span").toHaveBeenCalledTimes(4);
    } finally {
      startSpanManual.mockImplementation((_o: unknown, cb: (span: object) => void) => {
        cb({ end: vi.fn(), setStatus: vi.fn() });
      });
    }
  });
});

/** Job 1 holds the device; jobs 2 to 4 are refused busy, and none of it reaches the breaker. */
async function busyRefusalsAreNotFailures(kernelId: string): Promise<void> {
  initSafetyGateway({ circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000 } });
  const gw = getSafetyGateway();
  held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const svc = new KernelService({
    kernelId,
    mockMode: false,
    devices: [{ id: "dev-held", type: "machine", adapterType: HELD_TYPE, config: {} }],
  });
  const done = async (jobId: string) => (await svc.getJobStatus(jobId)).status !== "executing";
  const waitDone = async (jobId: string) => {
    const start = Date.now();
    while (!(await done(jobId))) {
      if (Date.now() - start > 2_000) throw new Error(`job ${jobId} is still executing`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  // Job 1 runs, and holds the device until its adapter answers.
  await svc.submitJob({ localRunAuthority: "decide", kernelId, jobId: "ks-busy-1", gcodeHash: HASH, stepId: "s", assuranceTier: 0, deviceId: "dev-held" });
  // Jobs 2 and 3 are refused busy: twice the breaker's threshold, were refusals failures.
  for (const jobId of ["ks-busy-2", "ks-busy-3"]) {
    await svc.submitJob({ localRunAuthority: "decide", kernelId, jobId, gcodeHash: HASH, stepId: "s", assuranceTier: 0, deviceId: "dev-held" });
    await waitDone(jobId);
  }
  expect(heldAdapter?.commands, "commands the device received: job 1's only").toEqual(["load_gcode", "start"]);
  expect(await done("ks-busy-1"), "job 1, still holding the device").toBe(false);
  expect.soft(gw.getStatus().circuits.get("dev-held")?.failures ?? 0, "device failures recorded").toBe(0);
  expect.soft(gw.getStatus().circuits.get("dev-held")?.state ?? "closed", "the breaker").toBe("closed");
  await expect.soft(
    svc.submitJob({ localRunAuthority: "decide", kernelId, jobId: "ks-busy-4", gcodeHash: HASH, stepId: "s", assuranceTier: 0, deviceId: "dev-held" }),
    "job 4's admission",
  ).resolves.toMatchObject({ status: "accepted" });
  await waitDone("ks-busy-4").catch(() => {});

  releaseHeld();
  await waitDone("ks-busy-1");
  expect(gw.getStatus().circuits.get("dev-held")?.failures ?? 0, "device failures, after job 1 completed").toBe(0);
}

// ── listDevices reports real health ───────────────────────────────────────────

describe("KernelService.listDevices — real health, not hardcoded", () => {
  it("derives health from adapter status and circuit-breaker state", async () => {
    initSafetyGateway({ circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000 } });
    const gw = getSafetyGateway();

    const config: KernelConfig = {
      kernelId: "kernel-ks-safety-health",
      mockMode: false,
      devices: [
        { id: "dev-ok", type: "machine", adapterType: "mock", config: {} },
        { id: "dev-degrade", type: "machine", adapterType: "mock", config: {} },
        { id: "dev-off", type: "machine", adapterType: OFFLINE_TYPE, config: {} },
      ],
    };
    const svc = new KernelService(config);

    // Baseline: mock adapters report "idle" → healthy; the offline adapter →
    // offline (proves health is adapter-driven, not a hardcoded "healthy").
    const before = await svc.listDevices();
    const byId = (list: Awaited<ReturnType<KernelService["listDevices"]>>) =>
      Object.fromEntries(list.map((d) => [d.id, d.healthStatus]));
    expect(byId(before)).toMatchObject({
      "dev-ok": "healthy",
      "dev-degrade": "healthy",
      "dev-off": "offline",
    });

    // Trip dev-degrade's breaker with a real failure (threshold 1 → open).
    gw.recordDeviceFailure("dev-degrade");
    expect(gw.getStatus().circuits.get("dev-degrade")?.state).toBe("open");

    const after = await svc.listDevices();
    expect(byId(after)).toMatchObject({
      "dev-ok": "healthy",        // untouched
      "dev-degrade": "degraded",  // adapter idle + breaker open → degraded
      "dev-off": "offline",       // adapter offline
    });
  });
});

const DISPATCH_KERNEL = "kernel-ks-n104";

function seedDispatchKernel(kernelId = DISPATCH_KERNEL) {
  const now = new Date().toISOString();
  getRepos().kernels.insert({
    id: kernelId, name: kernelId, operatorAddress: "operator-n104",
    location: { lat: 0, lng: 0 }, physicalAddress: "1 Bench Row", maxAssuranceTier: 2,
    publicKey: "pk", reputation: 0, totalJobsCompleted: 0, status: "online",
    registeredAt: now, lastHeartbeat: now, version: "1",
  } as never);
}

function stopDispatchKernel() {
  getStore().db.insert(schema.operatorPolicies).values({
    kernelId: DISPATCH_KERNEL,
    policy: { emergencyStop: true },
    updatedAt: new Date().toISOString(),
  }).run();
}

function dispatchService(config: Partial<KernelConfig> = {}) {
  return new KernelService({
    kernelId: DISPATCH_KERNEL,
    devices: [{ id: "dev-n104", type: "machine", adapterType: "mock", config: {} }],
    ...config,
  });
}

describe("moved device leaves the previous host", () => {
  const deviceId = "dev-n104-moved";
  const nextKernelId = "kernel-ks-next";

  beforeEach(() => {
    seedDispatchKernel();
    seedDispatchKernel(nextKernelId);
    getRepos().kernels.insertDevice({
      id: deviceId, kernelId: DISPATCH_KERNEL, type: "machine", model: "BENCH",
      firmware: "1.0", status: "idle", contributesToCapabilities: [],
      lastUpdated: new Date().toISOString(), adapterType: "mock",
    } as never);
  });

  function moveDevice() {
    getRepos().kernels.updateDevice(deviceId, { kernelId: nextKernelId });
  }

  it("removes the old runner when refresh discovers the move", async () => {
    const svc = dispatchService();
    expect(svc.hasRunner(deviceId)).toBe(true);
    moveDevice();

    expect(svc.refreshDeviceFromDb(deviceId)).toEqual({ installed: false, reason: "foreign_kernel" });
    expect(svc.hasRunner(deviceId)).toBe(false);
    expect(await svc.listDevices()).not.toContainEqual(expect.objectContaining({ id: deviceId }));
  });

  it("refuses an explicitly selected moved device without needing a refresh", async () => {
    const svc = dispatchService();
    expect(svc.hasRunner(deviceId)).toBe(true);
    moveDevice();
    const run = vi.spyOn(JobRunner.prototype, "run");
    const preflight = vi.spyOn(getSafetyGateway(), "validateOnly");
    const jobId = "moved-device-explicit";

    await expect(svc.submitJob({
      localRunAuthority: "decide", jobId, gcodeHash: HASH, kernelId: DISPATCH_KERNEL, deviceId, stepId: "s",
    })).resolves.toEqual({ jobId, deviceId: null, status: "refused", reason: "device_not_runnable_here" });
    expect(run).not.toHaveBeenCalled();
    expect(preflight).not.toHaveBeenCalled();
    expect(svc.hasRunner(deviceId)).toBe(false);
    expect(await svc.listDevices()).not.toContainEqual(expect.objectContaining({ id: deviceId }));
    expect(await svc.getJobStatus(jobId)).toMatchObject({ status: "unknown" });
  });

  it("queues when the moved device was the only runner and no device was named", async () => {
    const svc = dispatchService({ devices: [] });
    expect(svc.hasRunner(deviceId)).toBe(true);
    moveDevice();
    const run = vi.spyOn(JobRunner.prototype, "run");
    const preflight = vi.spyOn(getSafetyGateway(), "validateOnly");
    const jobId = "moved-device-implicit";

    await expect(svc.submitJob({
      localRunAuthority: "decide", jobId, gcodeHash: HASH, kernelId: DISPATCH_KERNEL, stepId: "s",
    })).resolves.toEqual({ jobId, deviceId: null, status: "queued", reason: "no_device_selected" });
    expect(run).not.toHaveBeenCalled();
    expect(preflight).not.toHaveBeenCalled();
    expect(svc.hasRunner(deviceId)).toBe(false);
    expect(await svc.listDevices()).toEqual([]);
  });

  it("still accepts a configured device that has no DB row", async () => {
    const svc = dispatchService();
    expect(getRepos().kernels.findDeviceById("dev-n104")).toBeUndefined();
    const run = vi.spyOn(JobRunner.prototype, "run").mockResolvedValue({ success: true, durationMs: 0 });
    const jobId = "config-only-device";

    await expect(svc.submitJob({
      localRunAuthority: "decide", jobId, gcodeHash: HASH, kernelId: DISPATCH_KERNEL, deviceId: "dev-n104", stepId: "s",
    })).resolves.toEqual({ jobId, deviceId: "dev-n104", status: "accepted" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([deviceId, undefined])("fails closed when the device row cannot be read (deviceId=%s)", async (selectedDeviceId) => {
    const svc = dispatchService({ devices: [] });
    expect(svc.hasRunner(deviceId)).toBe(true);
    const read = vi.spyOn(getRepos().kernels, "findDeviceById").mockImplementation(() => {
      throw new Error("device lookup unavailable");
    });
    const run = vi.spyOn(JobRunner.prototype, "run");
    const preflight = vi.spyOn(getSafetyGateway(), "validateOnly");
    const jobId = "unreadable-device";

    await expect(svc.submitJob({
      localRunAuthority: "decide", jobId, gcodeHash: HASH, kernelId: DISPATCH_KERNEL, deviceId: selectedDeviceId, stepId: "s",
    })).resolves.toEqual({ jobId, deviceId: null, status: "refused", reason: "device_not_runnable_here" });
    expect(read).toHaveBeenCalledWith(deviceId);
    expect(run).not.toHaveBeenCalled();
    expect(preflight).not.toHaveBeenCalled();
    expect(await svc.getJobStatus(jobId)).toMatchObject({ status: "unknown" });
  });

  it.each(["refresh", "submit"] as const)("keeps an already running job when %s discovers the move", async (discovery) => {
    getRepos().kernels.updateDevice(deviceId, { adapterType: HELD_TYPE });
    held = new Promise<void>((resolve) => { releaseHeld = resolve; });
    const svc = dispatchService({ devices: [] });
    const run = vi.spyOn(JobRunner.prototype, "run");
    const dispose = vi.spyOn(heldAdapter!, "dispose");
    const jobId = "running-device-moved";
    getRepos().capabilities.insert({
      id: "cap-moved-device", kernelId: DISPATCH_KERNEL, type: "fdm", name: "Moved device test",
      materials: [], assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "0", minimum: "0" },
      availability: {}, location: { lat: 0, lng: 0 },
    });
    getRepos().jobs.insert({
      id: jobId, stepId: "s", cwmId: "cwm-moved-device", capabilityId: "cap-moved-device",
      kernelId: DISPATCH_KERNEL, status: "queued", assignedDevices: [deviceId], progress: 0,
    });

    try {
      await expect(svc.submitJob({
        localRunAuthority: "decide", jobId, gcodeHash: HASH, kernelId: DISPATCH_KERNEL, deviceId, stepId: "s",
      })).resolves.toEqual({ jobId, deviceId, status: "accepted" });
      await vi.waitFor(() => expect(heldAdapter?.commands).toEqual(["load_gcode", "start"]));
      moveDevice();

      if (discovery === "refresh") {
        expect(svc.refreshDeviceFromDb(deviceId)).toEqual({ installed: false, reason: "foreign_kernel" });
      } else {
        await expect(svc.submitJob({
          localRunAuthority: "decide", jobId: "new-use-after-move", gcodeHash: HASH,
          kernelId: DISPATCH_KERNEL, deviceId, stepId: "s",
        })).resolves.toMatchObject({ status: "refused", reason: "device_not_runnable_here" });
      }

      expect(svc.hasRunner(deviceId)).toBe(false);
      expect(await svc.getJobStatus(jobId)).toMatchObject({ status: "executing", deviceId });
      expect(dispose).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);

      releaseHeld();
      await vi.waitFor(() => expect(getRepos().jobs.findById(jobId)?.status).toBe("completed"));
      expect(run).toHaveBeenCalledTimes(1);
      expect(heldAdapter?.commands).toEqual(["load_gcode", "start"]);
    } finally {
      releaseHeld();
    }
  });
});

describe.each([
  ["Sentry span", false],
  ["Sentry fallback", true],
] as const)("KernelService.submitJob — assurance tiers through %s", (_path, withoutSentry) => {
  let svc: KernelService;

  beforeEach(() => {
    seedDispatchKernel();
    getRepos().capabilities.insert({
      id: "cap-ks-tier", kernelId: DISPATCH_KERNEL, type: "fdm", name: "Assurance tier test",
      materials: [], assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "0", minimum: "0" },
      availability: {}, location: { lat: 0, lng: 0 },
    });
    svc = dispatchService({
      mockMode: false,
      devices: [{ id: "dev-tier", type: "machine", adapterType: RECORDING_TYPE, config: {} }],
    });
    if (withoutSentry) {
      vi.mocked(Sentry.startSpanManual).mockImplementationOnce(() => {
        throw new Error("Sentry unavailable");
      });
    }
  });

  function seedJob(jobId: string): void {
    getRepos().jobs.insert({
      id: jobId, stepId: "s", cwmId: "cwm-ks-tier", capabilityId: "cap-ks-tier",
      kernelId: DISPATCH_KERNEL, status: "queued", assignedDevices: [], progress: 0,
    });
  }

  it.each([5, -1])("accepts tier %s, then fails it without sending any device command", async (assuranceTier) => {
    const jobId = "ks-tier-unsupported";
    seedJob(jobId);
    await expect(svc.submitJob({
      localRunAuthority: "decide", kernelId: DISPATCH_KERNEL, jobId, gcodeHash: HASH,
      stepId: "s", assuranceTier, deviceId: "dev-tier",
    })).resolves.toMatchObject({ status: "accepted" });

    await vi.waitFor(() => expect(getRepos().jobs.findById(jobId)?.status).toBe("failed"));
    expect(await svc.getJobStatus(jobId)).toMatchObject({ status: "failed" });
    expect(recordingAdapter?.commands).toEqual([]);
    expect(Sentry.startSpanManual).toHaveBeenCalledTimes(1);
  });

  it("still runs tier 0 on the same recording adapter", async () => {
    const jobId = "ks-tier-zero";
    seedJob(jobId);
    await expect(svc.submitJob({
      localRunAuthority: "decide", kernelId: DISPATCH_KERNEL, jobId, gcodeHash: HASH,
      stepId: "s", assuranceTier: 0, deviceId: "dev-tier",
    })).resolves.toMatchObject({ status: "accepted" });

    await vi.waitFor(() => expect(getRepos().jobs.findById(jobId)?.status).toBe("completed"));
    expect(await svc.getJobStatus(jobId)).toMatchObject({ status: "completed" });
    expect(recordingAdapter?.commands).toEqual(["load_gcode", "start"]);
    expect(Sentry.startSpanManual).toHaveBeenCalledTimes(1);
  });
});

describe.each(["Sentry span", "Sentry fallback"])("N104 local dispatch final defense — %s", (path) => {
  beforeEach(() => {
    seedDispatchKernel();
    vi.mocked(Sentry.startSpanManual).mockImplementation((_o: unknown, cb: (span: object) => void) => {
      if (path === "Sentry fallback") throw new Error("Sentry unavailable");
      cb({ end: vi.fn(), setStatus: vi.fn() });
    });
  });

  afterEach(() => {
    vi.mocked(Sentry.startSpanManual).mockImplementation((_o: unknown, cb: (span: object) => void) => {
      cb({ end: vi.fn(), setStatus: vi.fn() });
    });
  });

  it.each([
    ["no local kernel id", undefined, DISPATCH_KERNEL, false, false, "not_local"],
    ["empty local kernel id", "", DISPATCH_KERNEL, false, false, "not_local"],
    ["different kernel id", DISPATCH_KERNEL, "remote-kernel", false, false, "not_local"],
    ["queue-only mode", DISPATCH_KERNEL, DISPATCH_KERNEL, true, false, "queue_only"],
    ["emergency stop", DISPATCH_KERNEL, DISPATCH_KERNEL, false, true, "emergency_stop"],
  ] as const)("queues before admission for %s", async (_label, localId, jobKernelId, queueOnly, stopped, reason) => {
    // Explicit undefined is intentional: KernelService may be initialized with
    // an incomplete runtime config, which must never authorize actuation.
    const svc = dispatchService({ kernelId: localId as string });
    if (queueOnly) vi.stubEnv("PCC_JOB_SUBMIT_QUEUE_ONLY", "true");
    if (stopped) stopDispatchKernel();
    const run = vi.spyOn(JobRunner.prototype, "run");
    const preflight = vi.spyOn(getSafetyGateway(), "validateOnly");
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-blocked", kernelId: jobKernelId, stepId: "s" }))
      .resolves.toEqual({ jobId: "n104-blocked", deviceId: null, status: "queued", reason });
    expect(preflight).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(UNAVAILABLE_POLICY_CASES)("queues before admission for $label", async (policyCase) => {
    const svc = dispatchService();
    applyUnavailablePolicy(DISPATCH_KERNEL, policyCase);
    const run = vi.spyOn(JobRunner.prototype, "run");
    const preflight = vi.spyOn(getSafetyGateway(), "validateOnly");
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-unavailable", kernelId: DISPATCH_KERNEL, stepId: "s" }))
      .resolves.toEqual({ jobId: "n104-unavailable", deviceId: null, status: "queued", reason: "policy_unavailable" });
    expect(preflight).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([undefined, "false", "TRUE", "1"])("dispatches a positive match with queue-only=%s", async (flag) => {
    vi.stubEnv("PCC_JOB_SUBMIT_QUEUE_ONLY", flag);
    const svc = dispatchService();
    const run = vi.spyOn(JobRunner.prototype, "run").mockResolvedValue({ success: true, durationMs: 0 });
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-matched", gcodeHash: HASH, kernelId: DISPATCH_KERNEL, stepId: "s" }))
      .resolves.toMatchObject({ deviceId: "dev-n104", status: "accepted" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("rechecks the emergency stop after an awaited safety preflight", async () => {
    const svc = dispatchService();
    const run = vi.spyOn(JobRunner.prototype, "run");
    vi.spyOn(getSafetyGateway(), "validateOnly").mockImplementation(async () => {
      await Promise.resolve();
      stopDispatchKernel();
      return { allowed: true, executed: false };
    });
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-preflight-stop", gcodeHash: HASH, kernelId: DISPATCH_KERNEL, stepId: "s" }))
      .resolves.toMatchObject({ status: "queued" });
    expect(run).not.toHaveBeenCalled();
    expect(Sentry.startSpanManual).not.toHaveBeenCalled();
  });

  it.each(["emergency stop", "queue-only mode"])("rechecks %s immediately before runner.run", async (blocker) => {
    const svc = dispatchService();
    const run = vi.spyOn(JobRunner.prototype, "run");
    vi.mocked(Sentry.startSpanManual).mockImplementation((_o: unknown, cb: (span: object) => void) => {
      if (blocker === "emergency stop") stopDispatchKernel();
      else vi.stubEnv("PCC_JOB_SUBMIT_QUEUE_ONLY", "true");
      if (path === "Sentry fallback") throw new Error("Sentry unavailable");
      cb({ end: vi.fn(), setStatus: vi.fn() });
    });
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-runner-stop", gcodeHash: HASH, kernelId: DISPATCH_KERNEL, stepId: "s" }))
      .resolves.toEqual({
        jobId: "n104-runner-stop", deviceId: null, status: "queued",
        reason: blocker === "emergency stop" ? "emergency_stop" : "queue_only",
      });
    expect(run).not.toHaveBeenCalled();
    expect(await svc.getJobStatus("n104-runner-stop")).toMatchObject({ status: "unknown" });
  });

  it("resets a persisted job to queued when dispatch is blocked in the span callback", async () => {
    const svc = dispatchService();
    getRepos().capabilities.insert({
      id: "cap-n104-persisted", kernelId: DISPATCH_KERNEL, type: "fdm", name: "N104",
      materials: [], assuranceTiers: [0], pricing: { currency: "USDC", baseCost: "0", minimum: "0" },
      availability: {}, location: { lat: 0, lng: 0 },
    });
    getRepos().jobs.insert({
      id: "n104-persisted", stepId: "s", cwmId: "cwm-n104", capabilityId: "cap-n104-persisted",
      kernelId: DISPATCH_KERNEL, status: "queued", assignedDevices: [], progress: 0,
    });
    const run = vi.spyOn(JobRunner.prototype, "run");
    vi.mocked(Sentry.startSpanManual).mockImplementation((_o: unknown, cb: (span: object) => void) => {
      expect(getRepos().jobs.findById("n104-persisted")?.status).toBe("executing");
      stopDispatchKernel();
      if (path === "Sentry fallback") throw new Error("Sentry unavailable");
      cb({ end: vi.fn(), setStatus: vi.fn() });
    });
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-persisted", gcodeHash: HASH, kernelId: DISPATCH_KERNEL, stepId: "s" }))
      .resolves.toEqual({ jobId: "n104-persisted", deviceId: null, status: "queued", reason: "emergency_stop" });
    expect(run).not.toHaveBeenCalled();
    expect(getRepos().jobs.findById("n104-persisted")?.status).toBe("queued");
    expect(await svc.getJobStatus("n104-persisted")).toMatchObject({ status: "queued", progress: 0 });
  });
});

describe("N104 explicit local configuration", () => {
  it.each([undefined, "kernel-from-id-only"])("does not authorize generated defaults with KERNEL_ID=%s", async (id) => {
    vi.stubEnv("KERNEL_ID", id ?? "");
    if (id === undefined) delete process.env.KERNEL_ID;
    const svc = new KernelService();
    expect(svc.hasExplicitConfig).toBe(false);
    const run = vi.spyOn(JobRunner.prototype, "run");
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "default-blocked", kernelId: svc.kernelId, stepId: "s" }))
      .resolves.toEqual({ jobId: "default-blocked", deviceId: null, status: "queued", reason: "no_configured_local_kernel" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["constructor", "KERNEL_CONFIG", "KERNEL_CONFIG_FILE"])("records explicit configuration from %s", (source) => {
    const config = { kernelId: DISPATCH_KERNEL, devices: [] };
    const dir = mkdtempSync(join(tmpdir(), "n104-kernel-config-"));
    try {
      if (source === "KERNEL_CONFIG") vi.stubEnv("KERNEL_CONFIG", JSON.stringify(config));
      if (source === "KERNEL_CONFIG_FILE") {
        const filename = join(dir, "kernel.json");
        writeFileSync(filename, JSON.stringify(config));
        vi.stubEnv("KERNEL_CONFIG_FILE", filename);
      }
      const svc = new KernelService(source === "constructor" ? config : undefined);
      expect(svc.hasExplicitConfig).toBe(true);
      expect(svc.kernelId).toBe(DISPATCH_KERNEL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never treats the placeholder as a local identity even with an explicit config", async () => {
    const svc = dispatchService({ kernelId: "kernel_dev_001" });
    expect(svc.hasExplicitConfig).toBe(true);
    const run = vi.spyOn(JobRunner.prototype, "run");
    await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "placeholder-blocked", kernelId: "kernel_dev_001", stepId: "s" }))
      .resolves.toEqual({ jobId: "placeholder-blocked", deviceId: null, status: "queued", reason: "no_configured_local_kernel" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not load or refresh DB machines under the placeholder (explicit=%s)", (explicit) => {
    const now = new Date().toISOString();
    getRepos().kernels.insert({
      id: "kernel_dev_001", name: "placeholder", operatorAddress: "operator-n104",
      location: { lat: 0, lng: 0 }, physicalAddress: "1 Bench Row", maxAssuranceTier: 2,
      publicKey: "pk", reputation: 0, totalJobsCompleted: 0, status: "online",
      registeredAt: now, lastHeartbeat: now, version: "1",
    } as never);
    getRepos().kernels.insertDevice({
      id: "dev-default-db", kernelId: "kernel_dev_001", type: "machine", model: "BENCH",
      firmware: "1.0", status: "idle", contributesToCapabilities: [], lastUpdated: now,
      adapterType: OFFLINE_TYPE,
    } as never);
    const svc = new KernelService(explicit ? { kernelId: "kernel_dev_001", devices: [] } : undefined);
    expect(svc.hasRunner("dev-default-db")).toBe(false);
    expect(svc.refreshDeviceFromDb("dev-default-db"))
      .toEqual({ installed: false, reason: "no_configured_local_kernel" });
    expect(svc.hasRunner("dev-default-db")).toBe(false);
  });
});

it("does not dispatch a second runner if Sentry throws after invoking the callback", async () => {
  const svc = dispatchService();
  const run = vi.spyOn(JobRunner.prototype, "run").mockResolvedValue({ success: true, durationMs: 0 });
  vi.mocked(Sentry.startSpanManual).mockImplementation((_o: unknown, cb: (span: object) => void) => {
    cb({ end: vi.fn(), setStatus: vi.fn() });
    throw new Error("Sentry failed after dispatch");
  });
  await expect(svc.submitJob({ localRunAuthority: "decide", jobId: "n104-once", gcodeHash: HASH, kernelId: DISPATCH_KERNEL, stepId: "s" }))
    .resolves.toEqual({ jobId: "n104-once", deviceId: "dev-n104", status: "accepted" });
  expect(run).toHaveBeenCalledTimes(1);
});

describe("N104 listDevices runtime inventory", () => {
  it("reports a runtime factory whose adapter id differs from its config id", async () => {
    const svc = dispatchService({
      devices: [{ id: "configured-device-id", type: "machine", adapterType: DIFFERENT_ID_TYPE, config: {} }],
    });
    expect(svc.hasRunner("runtime-device-id")).toBe(true);
    expect(await svc.listDevices()).toContainEqual({
      id: "runtime-device-id", type: "machine", adapterType: "unknown", healthStatus: "offline",
    });
  });

  it("bounds a slow DB device's health check and reports unknown while other devices stay healthy", async () => {
    vi.useFakeTimers();
    seedDispatchKernel();
    getRepos().kernels.insertDevice({
      id: "dev-n104-slow", kernelId: DISPATCH_KERNEL, type: "machine", model: "BENCH",
      firmware: "1.0", status: "idle", contributesToCapabilities: [], lastUpdated: new Date().toISOString(),
      adapterType: SLOW_TYPE,
    } as never);
    const svc = dispatchService();
    expect(svc.hasRunner("dev-n104-slow")).toBe(true);
    let completed = false;
    const inventory = svc.listDevices().then((devices) => { completed = true; return devices; });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await inventory).toEqual(expect.arrayContaining([
      { id: "dev-n104", type: "machine", adapterType: "mock", healthStatus: "healthy" },
      { id: "dev-n104-slow", type: "machine", adapterType: SLOW_TYPE, healthStatus: "unknown" },
    ]));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("includes DB-registered runners absent from config and keeps live adapter metadata", async () => {
    seedDispatchKernel();
    const now = new Date().toISOString();
    getRepos().kernels.insertDevice({
      id: "dev-n104-db", kernelId: DISPATCH_KERNEL, type: "machine", model: "BENCH",
      firmware: "1.0", status: "idle", contributesToCapabilities: [], lastUpdated: now,
      adapterType: OFFLINE_TYPE,
    } as never);
    const svc = initKernelService({
      kernelId: DISPATCH_KERNEL,
      devices: [{ id: "dev-n104", type: "machine", adapterType: "mock", config: {} }],
    });
    expect(svc.hasRunner("dev-n104-db")).toBe(true);
    expect(await svc.listDevices()).toEqual(expect.arrayContaining([
      { id: "dev-n104", type: "machine", adapterType: "mock", healthStatus: "healthy" },
      { id: "dev-n104-db", type: "machine", adapterType: OFFLINE_TYPE, healthStatus: "offline" },
    ]));
    const { default: Fastify } = await import("fastify");
    const { setupRoutes } = await import("../routes/setup.js");
    const app = Fastify({ logger: false });
    try {
      await app.register(setupRoutes);
      const detected = await app.inject({ method: "GET", url: "/api/setup/detect" });
      expect(detected.statusCode).toBe(200);
      expect(detected.json().kernelService).toMatchObject({
        ready: true,
        devices: expect.arrayContaining([
          { id: "dev-n104-db", type: "machine", adapterType: OFFLINE_TYPE, healthy: false },
        ]),
      });
    } finally {
      await app.close();
    }
    // A refreshed DB registration can replace a configured runner; report
    // the installed adapter rather than stale config metadata.
    getRepos().kernels.insertDevice({
      id: "dev-n104", kernelId: DISPATCH_KERNEL, type: "machine", model: "BENCH",
      firmware: "1.0", status: "idle", contributesToCapabilities: [], lastUpdated: now,
      adapterType: OFFLINE_TYPE,
    } as never);
    expect(svc.refreshDeviceFromDb("dev-n104")).toEqual({ installed: true });
    expect(await svc.listDevices()).toContainEqual({
      id: "dev-n104", type: "machine", adapterType: OFFLINE_TYPE, healthStatus: "offline",
    });
  });
});
