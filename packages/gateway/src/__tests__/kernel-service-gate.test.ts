import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { schema } from "@pcc/store";
import { JobRunner, getSafetyGateway, resetSafetyGateway, registerMachineAdapter, unregisterMachineAdapter, type MachineAdapter, type MachineCommand } from "@pcc/kernel";
import { initStore, closeStore, getRepos, getStore } from "../db.js";
import { initKernelService, resetKernelService, type KernelService } from "../services/kernel-service.js";
import { emergencyStopState } from "../routes/device-relay.js";
import { setupRoutes } from "../routes/setup.js";
import { jobSubmitRoutes } from "../routes/job-submit.js";
import { startTrace } from "../tracing.js";
import { actAsJobParty, SEED_OPERATORS } from "./helpers/job-read-party.js";

vi.mock("../tracing.js", async importOriginal => {
  const original = await importOriginal<typeof import("../tracing.js")>();
  return { ...original, startTrace: vi.fn(original.startTrace) };
});
vi.mock("../services/settlement-service.js", () => ({ getSettlementService: () => ({ processEvidence: async () => {} }) }));
vi.mock("../sentry.js", () => ({ Sentry: { startSpanManual: (_opts: unknown, cb: (span: unknown) => void) => cb({ end() {}, setStatus() {} }), startSpan: (_opts: unknown, cb: () => unknown) => cb(), addBreadcrumb() {}, captureException() {} } }));
const KERNEL = "kernel-nyc";
const DEVICE = "gate-service-device";
const HASH = `sha256:${"ab".repeat(32)}`;
const ADAPTER = "gate-service-recording";
/** A caller-chosen jobId is kept only for the admin, so the API submissions below carry the admin key. */
const TEST_ADMIN_KEY = "TEST_kernel_service_gate_admin";
const ADMIN = { "x-admin-key": TEST_ADMIN_KEY };
class RecordingMachine implements MachineAdapter {
  readonly type = "fdm";
  readonly id = DEVICE;
  readonly source = { deviceId: DEVICE, deviceType: "controller" as const, kernelId: KERNEL, simulated: false };
  readonly calls: MachineCommand[] = [];
  stopOnLoad = false;
  failStart = false;
  private listeners: Array<Parameters<MachineAdapter["onEvidence"]>[0]> = [];
  async execute(command: MachineCommand) {
    this.calls.push(command);
    if (command.type === "load_gcode" && this.stopOnLoad) setStop(true);
    if (command.type === "start" && !this.failStart) for (const cb of this.listeners) cb({ type: "execution_completed", timestamp: new Date().toISOString(), source: this.source, payload: {} });
    return { success: command.type !== "start" || !this.failStart };
  }
  async getProgress() { return 100; }
  async getStatus() { return "idle" as const; }
  onEvidence(cb: Parameters<MachineAdapter["onEvidence"]>[0]) { this.listeners.push(cb); }
  async quiesceEvidence() {}
  async dispose() {}
}
function setStop(emergencyStop: boolean) {
  getStore().db.insert(schema.operatorPolicies).values({ kernelId: KERNEL, policy: { emergencyStop }, updatedAt: new Date().toISOString() }).onConflictDoUpdate({ target: schema.operatorPolicies.kernelId, set: { policy: { emergencyStop } } }).run();
}
let svc: KernelService;
let machine: RecordingMachine;
let app: FastifyInstance;
beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "test"); vi.stubEnv("PCC_DB_PATH", ":memory:"); vi.stubEnv("DATABASE_URL", ":memory:"); vi.stubEnv("PCC_JOB_SUBMIT_QUEUE_ONLY", "false"); vi.stubEnv("KERNEL_CONFIG", ""); vi.stubEnv("KERNEL_CONFIG_FILE", ""); vi.stubEnv("PCC_ADMIN_KEY", TEST_ADMIN_KEY);
  closeStore(); initStore({ seed: true }); resetKernelService(); resetSafetyGateway();
  registerMachineAdapter(ADAPTER, () => (machine = new RecordingMachine()));
  getRepos().kernels.insertDevice({ id: DEVICE, kernelId: KERNEL, type: "machine", model: "Recording machine", firmware: "1", status: "idle", contributesToCapabilities: [], lastUpdated: new Date().toISOString(), adapterType: ADAPTER, adapterConfig: "{}" });
  svc = initKernelService({ kernelId: KERNEL, devices: [{ id: DEVICE, type: "machine", adapterType: ADAPTER as never, config: {} }] });
  app = Fastify({ logger: false }); actAsJobParty(app, SEED_OPERATORS[KERNEL]);
  await app.register(setupRoutes); await app.register(jobSubmitRoutes); await app.ready();
});
afterEach(async () => {
  await app.close(); resetKernelService(); unregisterMachineAdapter(ADAPTER); resetSafetyGateway(); closeStore(); vi.restoreAllMocks(); vi.unstubAllEnvs();
});
async function run(jobId: string) {
  const spy = vi.spyOn(JobRunner.prototype, "run");
  const submitted = await svc.submitJob({ jobId, kernelId: KERNEL, deviceId: DEVICE, stepId: "step", localRunAuthority: "decide", assuranceTier: 0, gcodeHash: HASH });
  expect(submitted.status).toBe("accepted");
  expect(spy).toHaveBeenCalled();
  const result = await spy.mock.results[spy.mock.results.length - 1].value;
  await vi.waitFor(() => expect((svc as unknown as { runningJobs: Map<string, unknown> }).runningJobs.size).toBe(0));
  spy.mockRestore(); return result;
}
describe("kernel service gate", () => {
  it("G1 reads the kernel's stop store between load and start", async () => {
    machine.stopOnLoad = true; expect(emergencyStopState(KERNEL)).toBe("clear");
    expect(await run("gate-stop")).toMatchObject({ refused: { reason: "stopped" } });
    expect(emergencyStopState(KERNEL)).toBe("stopped"); expect(machine.calls.map(c => c.type)).toEqual(["load_gcode"]);
  });
  it("G2 start failure records exactly one failure", async () => {
    machine.failStart = true; const failure = vi.spyOn(getSafetyGateway(), "recordDeviceFailure");
    expect((await run("gate-start-fails")).success).toBe(false); expect(failure).toHaveBeenCalledTimes(1); expect(failure).toHaveBeenCalledWith(DEVICE);
  });
  it("G3 three last-check refusals keep the breaker closed", async () => {
    machine.stopOnLoad = true; const failure = vi.spyOn(getSafetyGateway(), "recordDeviceFailure");
    for (let i = 0; i < 3; i++) { setStop(false); expect(await run(`gate-refused-${i}`)).toMatchObject({ refused: { reason: "stopped" } }); }
    expect(machine.calls.map(c => c.type)).toEqual(["load_gcode", "load_gcode", "load_gcode"]); expect(failure).not.toHaveBeenCalled(); expect(getSafetyGateway().isCircuitOpen(DEVICE)).toBe(false);
  });
  it("G4 requires the program hash before admission", async () => {
    const admission = vi.spyOn(getSafetyGateway(), "validateOnly");
    for (const gcodeHash of [undefined, "sha256:abc"]) {
      expect(await svc.submitJob({ jobId: "missing-hash", kernelId: KERNEL, deviceId: DEVICE, stepId: "step", localRunAuthority: "decide", gcodeHash })).toEqual({ jobId: "missing-hash", deviceId: null, status: "refused", reason: "program_hash_required" });
    }
    expect(admission).not.toHaveBeenCalled(); expect(machine.calls).toEqual([]);
  });
  it("G5 setup test jobs require a program hash", async () => {
    const response = await app.inject({ method: "POST", url: "/api/setup/test-job", payload: { kernelId: KERNEL, deviceId: DEVICE, assuranceTier: 0 } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "program_hash_required", message: `Nothing was sent to device "${DEVICE}" on kernel "${KERNEL}": a job runs on this gateway only with a program hash of the form sha256: followed by 64 lowercase hex digits, and this test job carries none.`, kernelId: KERNEL, deviceId: DEVICE, ran: false, passed: false });
    expect(machine.calls).toEqual([]);
  });
  it("G6 the admin's API jobs with missing or 0x hashes fail through the facade", async () => {
    for (const [index, gcodeHash] of [undefined, "0x" + "ab".repeat(32)].entries()) {
      const jobId = `api-hash-${index}`;
      const response = await app.inject({ method: "POST", url: "/api/jobs/submit", headers: ADMIN, payload: { jobId, kernelId: KERNEL, deviceId: DEVICE, stepId: "step", gcodeHash } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "program_hash_required", message: "Nothing was sent to the device: a job runs on this gateway only with a gcodeHash of the form sha256: followed by 64 lowercase hex digits, and this job's gcodeHash is missing or in another form." });
      expect(getRepos().jobs.findById(jobId)?.status).toBe("failed");
    }
    expect(machine.calls).toEqual([]);
  });
  it("G7 requires a non-empty string jobId before dispatch", async () => {
    const admission = vi.spyOn(getSafetyGateway(), "validateOnly"); const trace = vi.mocked(startTrace); trace.mockClear();
    const update = vi.spyOn(getRepos().jobs, "updateStatus");
    const internal = svc as unknown as { runningJobs: Map<unknown, unknown>; jobAdapters: Map<unknown, unknown> };
    for (const jobId of ["", 7]) {
      expect(await svc.submitJob({ jobId: jobId as never, kernelId: KERNEL, deviceId: DEVICE, stepId: "step", localRunAuthority: "decide", gcodeHash: HASH })).toEqual({ jobId, deviceId: null, status: "refused", reason: "job_id_required" });
      expect(internal.runningJobs.has(jobId)).toBe(false); expect(internal.jobAdapters.has(jobId)).toBe(false);
    }
    expect(admission).not.toHaveBeenCalled(); expect(trace).not.toHaveBeenCalled();
    expect(update.mock.calls.filter(([, status]) => status === "executing")).toEqual([]); expect(machine.calls).toEqual([]);
    for (const jobId of ["", 7]) {
      const response = await app.inject({ method: "POST", url: "/api/jobs/submit", headers: ADMIN, payload: { jobId, kernelId: KERNEL, deviceId: DEVICE, stepId: "step", gcodeHash: HASH } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "job_id_required", message: "Nothing was sent: a job runs on this gateway only with a jobId that is a non-empty string, and this job's jobId is empty or not a string." });
      expect(internal.runningJobs.has(jobId)).toBe(false); expect(internal.jobAdapters.has(jobId)).toBe(false);
      expect(update.mock.calls.filter(([, status]) => status === "executing")).toEqual([]); expect(machine.calls).toEqual([]);
    }
    expect(admission).not.toHaveBeenCalled(); expect(trace).not.toHaveBeenCalled();
  });
});
