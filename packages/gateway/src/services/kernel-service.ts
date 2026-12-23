/**
 * KernelService — manages kernel adapter instances and routes jobs to devices.
 *
 * Lives in the gateway process (not a separate kernel server). Creates
 * JobRunner instances for each machine adapter declared in the KernelConfig,
 * then coordinates job submission, status tracking, and device health checks.
 */

import { JobRunner, createRunGate, CERTIFIED_COMMANDS, acceptRun, RUN_GRANT_TTL_MS, type RunGate } from "@pcc/kernel";
import { EvidenceEmitter } from "@pcc/kernel";
import { createAdaptersFromConfig, loadKernelConfig } from "@pcc/kernel";
import { initSafetyGateway, getSafetyGateway } from "@pcc/kernel";
import type { KernelConfig } from "@pcc/kernel";
import type { MachineAdapter } from "@pcc/kernel";
import { OctoPrintAdapter, OPCUAAdapter, OpentronsMachineAdapter, SiLAAdapter } from "@pcc/kernel";
import type { EvidenceBundle } from "@pcc/spec";
import { getRepos } from "../db.js";
import { getSettlementService } from "./settlement-service.js";
import { Sentry } from "../sentry.js";
import { startTrace, endTrace } from "../tracing.js";
import { pipelineTelemetry } from "../telemetry.js";
import { localJobDispatchDecision, type LocalJobDispatchReason } from "./local-job-dispatch.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LocalRunQueueReason = LocalJobDispatchReason | "local_run_not_authorized" | "no_device_selected";

export interface SubmitJobParams {
  jobId: string;
  kernelId: string;
  stepId: string;
  /**
   * The SUBMITTER's authority. A path that re-dispatches an existing job (a resume,
   * a retry, a reconciler) passes "none" until the submitter's authority is persisted.
   */
  localRunAuthority: "decide" | "none";
  deviceId?: string;
  gcodeHash?: string;
  assuranceTier?: number;
  /** DID of the requesting agent (for safety audit trail) */
  agentDid?: string;
  /** Execution scope ID (required for class-3 / scoped commands) */
  scopeId?: string;
}

export interface JobStatusResult {
  status: string;
  progress: number;
  deviceId?: string;
  evidenceBundleId?: string;
}

export interface DeviceInfo {
  id: string;
  type: string;
  adapterType: string;
  healthStatus: string;
}

// ---------------------------------------------------------------------------
// In-memory job tracking (augments the DB)
// ---------------------------------------------------------------------------

interface RunningJob {
  jobId: string;
  deviceId: string;
  startedAt: number;
}

// ---------------------------------------------------------------------------
// KernelService
// ---------------------------------------------------------------------------

/**
 * The built-in machine adapters whose every simulating path sets
 * `source.simulated: true`, checked per class (N59 rounds 4 and 5): each
 * simulates only in its declared mock mode (SiLA's `mock`), which sets the
 * marker at construction, and OPC UA and SiLA refuse real operations they do
 * not implement. An instance of EXACTLY one of these classes with no marker is
 * driving its real transport. Any other adapter counts as real only when its
 * source says `simulated: false`: an extension registered at runtime, a
 * subclass, Hamilton (@pcc/kernel does not export it), and IPP. A real-mode
 * IppAdapter is marked `simulated: false` from construction; declared mock mode
 * is `simulated: true`. Counting an unmarked IPP as simulated remains defence
 * in depth.
 */
const MARKS_ITS_OWN_SIMULATION: ReadonlySet<object> = new Set<object>([
  OctoPrintAdapter.prototype,
  OPCUAAdapter.prototype,
  OpentronsMachineAdapter.prototype,
  SiLAAdapter.prototype,
]);

const MOCK_LIKE_CLASS = /mock|chatterbox|stub|simulat|fake/i;

/**
 * Whether `machine` is serving simulation, as far as the gateway can tell.
 * Fail closed: no adapter, no evidence source, a mock-like class name, a
 * marker that is anything but a clean boolean, or no marker on an adapter
 * outside MARKS_ITS_OWN_SIMULATION all count as simulated. This says what the
 * adapter reports about itself, not what hardware is attached: physical
 * verification against the kernel's registered key is D4a, #428.
 */
export function adapterIsSimulated(machine: MachineAdapter | undefined): boolean {
  if (!machine) return true;
  if (MOCK_LIKE_CLASS.test(machine.constructor?.name ?? "")) return true;
  const source: unknown = machine.source;
  if (typeof source !== "object" || source === null) return true; // nothing to read a marker from
  const marker = (source as { simulated?: unknown }).simulated;
  if (marker === false) return false; // the adapter says, affirmatively, that it is real
  if (marker !== undefined) return true; // true, or anything but a clean boolean
  return !MARKS_ITS_OWN_SIMULATION.has(Object.getPrototypeOf(machine) as object);
}

/** How many finished jobs keep the adapter that ran them; an evicted one reads as simulated. */
const JOB_ADAPTER_MEMORY = 1000;
/** Bound inventory reads even when an adapter never answers its health check. */
const DEVICE_HEALTH_TIMEOUT_MS = 2_000;

export class KernelService {
  private readonly gate: RunGate;
  private runners: Map<string, JobRunner> = new Map();
  private machines: Map<string, MachineAdapter> = new Map();
  /** Metadata captured when the runtime adapter is installed, including DB devices. */
  private runnerDevices = new Map<string, { id: string; type: string; adapterType: string }>();
  private emitter: EvidenceEmitter;
  private config: KernelConfig;
  /** A generated dev config never authorizes this process to run local jobs. */
  readonly hasExplicitConfig: boolean;
  private runningJobs: Map<string, RunningJob> = new Map();
  /** The adapter each dispatched job ran on, for jobRanSimulated (the newest JOB_ADAPTER_MEMORY jobs). */
  private jobAdapters: Map<string, MachineAdapter | undefined> = new Map();
  /** Cache of finalized evidence bundles, keyed by jobId */
  private completedBundles: Map<string, EvidenceBundle> = new Map();

  /** Sensors loaded from KERNEL_CONFIG; used when wiring DB-loaded machines. */
  private sensors: ReturnType<typeof createAdaptersFromConfig>["sensors"] = [];
  /** Cameras loaded from KERNEL_CONFIG; used when wiring DB-loaded machines. */
  private cameras: ReturnType<typeof createAdaptersFromConfig>["cameras"] = [];

  constructor(config?: KernelConfig) {
    this.hasExplicitConfig = config !== undefined
      || Boolean(process.env.KERNEL_CONFIG || process.env.KERNEL_CONFIG_FILE);
    this.config = config ?? loadKernelConfig();
    this.emitter = new EvidenceEmitter(this.config.kernelId);
    // Initialize the safety gateway before any adapters or runners are created.
    // This guarantees the singleton exists before submitJob can be called.
    this.gate = createRunGate({
      safety: initSafetyGateway(),
      stop: () => {
        const decision = localJobDispatchDecision(this.config.kernelId, this.config.kernelId, this.hasExplicitConfig, undefined, this.usesTestSigner);
        return decision.ok ? "clear" : decision.reason === "emergency_stop" ? "stopped" : "unavailable";
      },
      certified: CERTIFIED_COMMANDS,
    });
    this.initAdapters();
    // Also load any DB-registered devices for this kernel so test-job runs the
    // adapter registered for the operator's device, not the KERNEL_CONFIG mock
    // fallback. (Whether that adapter served real I/O for a job is jobRanSimulated.)
    this.loadDbDevicesIntoRuntime();
    // Cache finalized bundles so we can pass them to the settlement service
    this.emitter.onBundle((bundle) => {
      this.completedBundles.set(bundle.jobId, bundle);
    });
  }

  /** The kernel this in-process service runs jobs for (from KERNEL_CONFIG). */
  get kernelId(): string {
    return this.config.kernelId;
  }

  /** True while this emitter signs with the TEST-ONLY zero-address key.
   * The gateway holds no kernel key (N267, Q3), so production dispatch refuses every run here. */
  get usesTestSigner(): boolean {
    return this.emitter.isTestSigner();
  }

  /**
   * Whether a machine runner for `deviceId` is loaded in this running service,
   * i.e. a job on that device would actually execute here rather than on a
   * remote operator node. Used by /api/setup/test-job to refuse a test it
   * cannot honestly run.
   */
  hasRunner(deviceId: string): boolean {
    return this.runners.has(deviceId);
  }

  private initAdapters(): void {
    const adapters = createAdaptersFromConfig(this.config);
    this.sensors = adapters.sensors;
    this.cameras = adapters.cameras;
    for (const machine of adapters.machines) {
      this.machines.set(machine.id, machine);
      const runner = new JobRunner(
        machine,
        adapters.sensors,
        adapters.cameras[0] ?? null,
        this.emitter,
        { gate: this.gate },
      );
      this.runners.set(machine.id, runner);
      const device = this.config.devices.find((d) => d.id === machine.id);
      this.runnerDevices.set(machine.id, { id: machine.id, type: "machine", adapterType: device?.adapterType ?? "unknown" });
    }
  }

  /**
   * Build a single-device adapter from a DB row + add it to the running
   * machines/runners maps. Idempotent — calling twice on the same id
   * replaces the previous adapter (so register-device upsert flows
   * through cleanly).
   *
   * Failure here is non-fatal — invalid adapter configs are logged and
   * skipped. The DB row stays put for later retry / inspection.
   */
  private installMachineFromDbRow(row: {
    id: string;
    type: string;
    adapterType: string | null;
    adapterConfig: string | null;
  }): { installed: boolean; reason?: string } {
    if (row.type !== "machine") {
      // sensors + cameras don't need a runner of their own.
      return { installed: false, reason: "non_machine" };
    }
    if (!row.adapterType) {
      return { installed: false, reason: "missing_adapter_type" };
    }
    let cfg: Record<string, unknown> = {};
    if (row.adapterConfig) {
      try {
        const parsed = JSON.parse(row.adapterConfig);
        if (parsed && typeof parsed === "object") {
          cfg = parsed as Record<string, unknown>;
        }
      } catch {
        return { installed: false, reason: "invalid_adapter_config_json" };
      }
    }
    try {
      const tinyConfig: KernelConfig = {
        kernelId: this.config.kernelId,
        devices: [
          {
            id: row.id,
            type: "machine",
            adapterType: row.adapterType as any,
            config: cfg,
          },
        ],
      };
      const { machines } = createAdaptersFromConfig(tinyConfig);
      for (const m of machines) {
        this.machines.set(m.id, m);
        const runner = new JobRunner(
          m,
          this.sensors,
          this.cameras[0] ?? null,
          this.emitter,
          { gate: this.gate },
        );
        this.runners.set(m.id, runner);
        this.runnerDevices.set(m.id, { id: m.id, type: "machine", adapterType: row.adapterType });
      }
      return { installed: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { installed: false, reason: `factory_error: ${msg}` };
    }
  }

  /**
   * Load every DB-registered device for this kernel into the running
   * runtime. Called once during construction; safe to re-call.
   */
  private loadDbDevicesIntoRuntime(): { installed: boolean; reason?: string } {
    if (!this.hasExplicitConfig || this.config.kernelId === "kernel_dev_001") {
      return { installed: false, reason: "no_configured_local_kernel" };
    }
    try {
      const rows = getRepos().kernels.findDevicesByKernel(this.config.kernelId);
      for (const row of rows) {
        this.installMachineFromDbRow(row);
      }
    } catch {
      // DB may not be initialized in test paths; ignore.
    }
    return { installed: true };
  }

  private removeDeviceFromRuntime(deviceId: string): void {
    // Stop future use without disturbing jobs already holding this runner.
    this.runners.delete(deviceId);
    this.machines.delete(deviceId);
    this.runnerDevices.delete(deviceId);
  }

  /**
   * Public: re-read a single DB device row and install it into the running
   * runtime. Called by setup/register-device after a successful upsert so
   * the very next test-job uses the real device.
   */
  refreshDeviceFromDb(deviceId: string): { installed: boolean; reason?: string } {
    if (!this.hasExplicitConfig || this.config.kernelId === "kernel_dev_001") {
      return { installed: false, reason: "no_configured_local_kernel" };
    }
    const row = getRepos().kernels.findDeviceById(deviceId);
    if (!row) return { installed: false, reason: "row_not_found" };
    // N59 F1: never load a device from another kernel into this service's
    // runtime. The runners map is keyed by device id alone, and the emitter and
    // adapters here belong to THIS kernel; loading a foreign row would let a
    // device-id collision actuate the wrong kernel's hardware.
    if (row.kernelId !== this.config.kernelId) {
      this.removeDeviceFromRuntime(deviceId);
      return { installed: false, reason: "foreign_kernel" };
    }
    return this.installMachineFromDbRow(row);
  }

  /**
   * Whether the job `jobId` ran on an adapter serving simulation, judged on the
   * adapter instance submitJob dispatched it to, read now. So an IPP downgrade
   * during the run counts, and an adapter a refresh installs under the same
   * device id meanwhile does not stand in for the one that ran (N59 round 4).
   * A job this service did not dispatch, or no longer remembers, counts as
   * simulated (fail closed).
   */
  jobRanSimulated(jobId: string): boolean {
    if (!this.jobAdapters.has(jobId)) return true;
    return adapterIsSimulated(this.jobAdapters.get(jobId));
  }

  /**
   * Select only an exact named runner, or the sole loaded machine runner
   * when no device was named.
   */
  private selectDevice(deviceId?: string): string | null {
    if (deviceId !== undefined && deviceId !== null) {
      return this.runners.has(deviceId) ? deviceId : null;
    }
    return this.runners.size === 1 ? this.runners.keys().next().value ?? null : null;
  }

  /**
   * Submit a job to a device. The actual execution is fire-and-forget;
   * this method returns immediately with { jobId, deviceId, status }.
   *
   * Preflight is admission only and records no device outcome. The run gate
   * records start's failure and the run's completion, and nothing else.
   */
  async submitJob(params: SubmitJobParams): Promise<
    { jobId: string; deviceId: string; status: "accepted" } |
    { jobId: string; deviceId: null; status: "queued"; reason: LocalRunQueueReason } |
    { jobId: string; deviceId: null; status: "refused"; reason: "device_not_runnable_here" | "program_hash_required" | "job_id_required" }
  > {
    const { jobId, stepId, gcodeHash, assuranceTier = 0 } = params;
    let decision = localJobDispatchDecision(this.config.kernelId, params.kernelId, this.hasExplicitConfig, undefined, this.usesTestSigner);
    const queued = () => {
      if (decision.ok) throw new Error("local_dispatch_not_blocked");
      return { jobId, deviceId: null, status: "queued" as const, reason: decision.reason };
    };
    const refreshDecision = () => {
      decision = localJobDispatchDecision(this.config.kernelId, params.kernelId, this.hasExplicitConfig, undefined, this.usesTestSigner);
      return decision.ok;
    };
    // A route cannot bypass local identity, the operator's queue-only switch,
    // or the kernel's stop by calling the service directly.
    if (!decision.ok) return queued();
    if (params.localRunAuthority !== "decide") {
      return { jobId, deviceId: null, status: "queued", reason: "local_run_not_authorized" };
    }

    const deviceId = this.selectDevice(params.deviceId);
    if (deviceId === null) {
      if (params.deviceId !== undefined && params.deviceId !== null) {
        return { jobId, deviceId: null, status: "refused", reason: "device_not_runnable_here" };
      }
      return { jobId, deviceId: null, status: "queued", reason: "no_device_selected" };
    }

    // A DB-registered device may have moved since its runner was installed.
    // Config-only devices have no row and retain their configured authority.
    try {
      const row = getRepos().kernels.findDeviceById(deviceId);
      if (row && row.kernelId !== this.config.kernelId) {
        this.removeDeviceFromRuntime(deviceId);
        if (params.deviceId !== undefined && params.deviceId !== null) {
          return { jobId, deviceId: null, status: "refused", reason: "device_not_runnable_here" };
        }
        return { jobId, deviceId: null, status: "queued", reason: "no_device_selected" };
      }
    } catch {
      return { jobId, deviceId: null, status: "refused", reason: "device_not_runnable_here" };
    }

    if (typeof gcodeHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(gcodeHash)) {
      return { jobId, deviceId: null, status: "refused", reason: "program_hash_required" };
    }
    if (typeof jobId !== "string" || jobId.length === 0) {
      return { jobId, deviceId: null, status: "refused", reason: "job_id_required" };
    }

    const runner = this.runners.get(deviceId)!;
    // The adapter this runner drives, captured with it in this same turn (both
    // maps are only ever set together): the post-run simulation check must
    // judge the adapter that ran, whatever a refresh installs meanwhile.
    const machine = this.machines.get(deviceId);

    // ── Safety gateway pre-flight ──────────────────────────────────────────
    // Build a PhysicalCommand descriptor for this job. Jobs submitted without
    // an explicit scopeId use class "safe" (operator-initiated or system jobs).
    // Jobs with a scopeId use class "scoped" (agent-initiated, requires scope).
    const gateway = getSafetyGateway();
    const cmdClass = params.scopeId ? "scoped" : "safe";

    // Admission is checked before accepting the job and records no outcome.
    const preflightCmd = {
      commandId: `preflight:${jobId}`,
      deviceId,
      class: cmdClass as "safe" | "scoped",
      type: "submit_job",
      params: { jobId, stepId, gcodeHash, assuranceTier },
      agentDid: params.agentDid ?? "kernel-service",
      scopeId: params.scopeId,
    };

    // Admission check with NO execution. (Previously this passed a no-op execute
    // to validateAndRelay, which recorded a phantom success on every job and
    // prevented the breaker from ever tripping on real device failures.)
    const preflight = await gateway.validateOnly(preflightCmd);
    // The asynchronous governor may yield while an operator engages the stop.
    if (!refreshDecision()) return queued();
    if (!preflight.allowed) {
      throw new Error(
        `[safety-gateway] Job ${jobId} denied: ${preflight.verdict?.reason ?? preflight.reason ?? "unknown"}`,
      );
    }

    // Track in-memory
    this.runningJobs.set(jobId, { jobId, deviceId, startedAt: Date.now() });
    this.jobAdapters.set(jobId, machine);
    if (this.jobAdapters.size > JOB_ADAPTER_MEMORY) {
      this.jobAdapters.delete(this.jobAdapters.keys().next().value as string);
    }

    // Telemetry: job accepted by a device
    pipelineTelemetry.emit(jobId, "job_accepted", "completed", {
      metadata: { deviceId, kernelId: this.config.kernelId ?? "default" },
    });

    // Start a local trace (alongside Sentry) so the dashboard waterfall sees it
    const { traceId, spanId: lifecycleLocalSpanId } = startTrace(
      "job.lifecycle",
      "kernel",
      { "job.id": jobId, "job.type": stepId, "job.assurance_tier": assuranceTier },
    );
    // Store traceId on the running job so we can reference it in callbacks
    (this.runningJobs.get(jobId) as unknown as { traceId: string }).traceId = traceId;
    (this.runningJobs.get(jobId) as unknown as { lifecycleLocalSpanId: string }).lifecycleLocalSpanId = lifecycleLocalSpanId;

    // Update DB status to "executing"
    try {
      const repos = getRepos();
      repos.jobs.updateStatus(jobId, "executing", 0);
    } catch {
      // DB may not have this job yet — that's okay, the route layer inserts first
    }

    // Fire-and-forget execution — wrapped in a Sentry lifecycle span so the
    // async chain is visible as a waterfall in the Sentry trace view.
    let dispatched = false;
    let dispatchBlocked = false;
    const blockDispatch = () => {
      dispatchBlocked = true;
      this.runningJobs.delete(jobId);
      this.jobAdapters.delete(jobId);
      try {
        getRepos().jobs.updateStatus(jobId, "queued", 0);
      } catch {
        // The caller may not have inserted the job yet.
      }
      endTrace(traceId, lifecycleLocalSpanId, "error");
    };
    try {
      Sentry.startSpanManual(
        {
          name: "job.lifecycle",
          op: "job.lifecycle",
          attributes: {
            "job.id": jobId,
            "job.type": stepId,
            "job.assurance_tier": assuranceTier,
          },
        },
        (lifecycleSpan) => {
          if (!refreshDecision()) {
            blockDispatch();
            lifecycleSpan.end();
            return;
          }
          const grant = acceptRun({ jobId, machineId: deviceId, inputHash: gcodeHash, requester: params.agentDid ?? "kernel-service", ttlMs: RUN_GRANT_TTL_MS });
          // Telemetry: job execution starting only after the final dispatch guard.
          pipelineTelemetry.emit(jobId, "job_started", "completed", { metadata: { deviceId } });
          dispatched = true;
          runner
            .run({
              jobId,
              stepId,
              grant,
              gcodeHash: gcodeHash as `sha256:${string}`,
              assuranceTier: assuranceTier as 0 | 1 | 2 | 3,
              // Bridge job-runner phase events to gateway telemetry
              onPhase: (jid, phase, status, meta) => {
                pipelineTelemetry.emit(jid, phase, status, { metadata: meta });
              },
            })
            .then(async (result) => {
              this.runningJobs.delete(jobId);
              try {
                const repos = getRepos();
                if (result.success) {
                  repos.jobs.update(jobId, {
                    status: "completed",
                    progress: 100,
                    completedAt: new Date().toISOString(),
                    evidenceBundleId: result.bundleId,
                  });
                } else {
                  repos.jobs.updateStatus(jobId, "failed");
                }
              } catch {
                // DB update failure is non-fatal
              }

              // ── Evidence-to-settlement pipeline ──────────────────────────
              if (result.success) {
                const bundle = this.completedBundles.get(jobId);
                if (bundle) {
                  // Note: evidence_capture telemetry is already emitted via the
                  // onPhase callback wired into runner.run() above.
                  try {
                    const settlementService = getSettlementService();
                    const contractAddress = process.env.ESCROW_CONTRACT_ADDRESS;
                    await settlementService.processEvidence(bundle, jobId, {
                      // For tier 0 jobs, auto-release immediately (no challenge window)
                      autoRelease: assuranceTier === 0,
                      contractAddress,
                    });
                  } catch (err) {
                    // Settlement pipeline is non-fatal — the job itself succeeded
                    console.warn("[kernel-service] Settlement pipeline failed:", err instanceof Error ? err.message : err);
                  } finally {
                    // Clean up in-memory evidence data
                    this.emitter.cleanup(jobId, stepId);
                  }
                  this.completedBundles.delete(jobId);
                }
              }

              lifecycleSpan.setStatus({ code: result.success ? 1 : 2, message: result.error ?? "ok" });
              lifecycleSpan.end();
              // End local trace span
              endTrace(traceId, lifecycleLocalSpanId, result.success ? "ok" : "error");
            })
            .catch((err: unknown) => {
              this.runningJobs.delete(jobId);
              try {
                const repos = getRepos();
                repos.jobs.updateStatus(jobId, "failed");
              } catch {
                // DB update failure is non-fatal
              }
              lifecycleSpan.setStatus({ code: 2, message: String(err) });
              lifecycleSpan.end();
              // End local trace span
              endTrace(traceId, lifecycleLocalSpanId, "error");
            });
        },
      );
    } catch {
      // Sentry not initialised — fall back to plain fire-and-forget
      // Never let a stopped callback or a span error after dispatch start a
      // second runner through the fallback.
      if (dispatchBlocked) return queued();
      if (dispatched) return { jobId, deviceId, status: "accepted" };
      if (!refreshDecision()) {
        blockDispatch();
        return queued();
      }
      const grant = acceptRun({ jobId, machineId: deviceId, inputHash: gcodeHash, requester: params.agentDid ?? "kernel-service", ttlMs: RUN_GRANT_TTL_MS });
      // Telemetry: job execution starting (fallback path)
      pipelineTelemetry.emit(jobId, "job_started", "completed", { metadata: { deviceId } });
      runner
        .run({
          jobId,
          stepId,
          grant,
          gcodeHash: gcodeHash as `sha256:${string}`,
          assuranceTier: assuranceTier as 0 | 1 | 2 | 3,
          // Bridge job-runner phase events to gateway telemetry (fallback path)
          onPhase: (jid, phase, status, meta) => {
            pipelineTelemetry.emit(jid, phase, status, { metadata: meta });
          },
        })
        .then(async (result) => {
          this.runningJobs.delete(jobId);
          try {
            const repos = getRepos();
            if (result.success) {
              repos.jobs.update(jobId, {
                status: "completed",
                progress: 100,
                completedAt: new Date().toISOString(),
                evidenceBundleId: result.bundleId,
              });
            } else {
              repos.jobs.updateStatus(jobId, "failed");
            }
          } catch {
            // DB update failure is non-fatal
          }

          if (result.success) {
            const bundle = this.completedBundles.get(jobId);
            if (bundle) {
              // Note: evidence_capture telemetry is already emitted via the
              // onPhase callback wired into runner.run() above.
              try {
                const settlementService = getSettlementService();
                const contractAddress = process.env.ESCROW_CONTRACT_ADDRESS;
                await settlementService.processEvidence(bundle, jobId, {
                  autoRelease: assuranceTier === 0,
                  contractAddress,
                });
              } catch (err) {
                console.warn("[kernel-service] Settlement pipeline failed:", err instanceof Error ? err.message : err);
              } finally {
                // Clean up in-memory evidence data
                this.emitter.cleanup(jobId, stepId);
              }
              this.completedBundles.delete(jobId);
            }
          }
          // End local trace span (fallback path)
          endTrace(traceId, lifecycleLocalSpanId, result.success ? "ok" : "error");
        })
        .catch(() => {
          this.runningJobs.delete(jobId);
          try {
            const repos = getRepos();
            repos.jobs.updateStatus(jobId, "failed");
          } catch {
            // DB update failure is non-fatal
          }
          // End local trace span on error (fallback path)
          endTrace(traceId, lifecycleLocalSpanId, "error");
        });
    }

    return dispatchBlocked ? queued() : { jobId, deviceId, status: "accepted" };
  }

  /**
   * Get the status of a job. Checks DB first, then falls back to in-memory.
   */
  async getJobStatus(jobId: string): Promise<JobStatusResult> {
    try {
      const repos = getRepos();
      const job = repos.jobs.findById(jobId);
      if (job) {
        const running = this.runningJobs.get(jobId);
        return {
          status: job.status,
          progress: job.progress,
          deviceId: running?.deviceId ?? (job.assignedDevices[0] as string | undefined),
          evidenceBundleId: job.evidenceBundleId ?? undefined,
        };
      }
    } catch {
      // fall through to in-memory
    }

    // Check in-memory only
    const running = this.runningJobs.get(jobId);
    if (running) {
      return { status: "executing", progress: 0, deviceId: running.deviceId };
    }

    return { status: "unknown", progress: 0 };
  }

  /**
   * List configured devices and every runnable DB device with real health.
   *
   * Health is derived from the live machine adapter (getStatus()) and the
   * safety circuit-breaker state — never hardcoded. See deriveHealthStatus.
   */
  async listDevices(): Promise<DeviceInfo[]> {
    // Snapshot circuit-breaker state once (per-device command-path health).
    let circuits: Map<string, { state: string; failures: number }> | null = null;
    try {
      circuits = getSafetyGateway().getStatus().circuits as Map<
        string,
        { state: string; failures: number }
      >;
    } catch {
      // Gateway not initialised (some test paths) — fall back to adapter health.
      circuits = null;
    }

    const devices = new Map<string, { id: string; type: string; adapterType: string }>(
      this.config.devices.map((d) => [d.id, d]),
    );
    for (const id of this.runners.keys()) {
      // Runtime metadata wins if a DB registration replaced a config adapter.
      devices.set(id, this.runnerDevices.get(id)!);
    }
    return Promise.all(
      [...devices.values()].map(async (d) => ({
        id: d.id,
        type: d.type,
        adapterType: d.adapterType,
        healthStatus: await this.deriveHealthStatus(d, circuits),
      })),
    );
  }

  /**
   * Derive a device's health from its live adapter status + circuit-breaker
   * state. Returns one of the DeviceStatusDTO healthStatus values:
   * "healthy" | "degraded" | "offline" | "unknown".
   *
   * - Machine with a running adapter: map its getStatus() (offline→offline,
   *   error/maintenance→degraded, idle/busy→healthy; a thrown/unreachable
   *   adapter→offline; a health timeout→unknown).
   * - Sensor/camera: "healthy" if a live adapter was constructed for the id,
   *   else "unknown".
   * - Configured machine with no running adapter: "unknown".
   *
   * A tripped (open) or recovering (half_open) breaker never reports "healthy",
   * because the gateway is refusing / tentatively testing commands to it.
   */
  private async deriveHealthStatus(
    device: { id: string; type: string },
    circuits: Map<string, { state: string; failures: number }> | null,
  ): Promise<string> {
    // 1. Physical / adapter signal.
    let adapterHealth = "unknown";
    const machine = this.machines.get(device.id);
    if (machine) {
      try {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let status: Awaited<ReturnType<MachineAdapter["getStatus"]>> | undefined;
        try {
          status = await Promise.race([
            machine.getStatus(),
            new Promise<undefined>((resolve) => {
              timeout = setTimeout(() => resolve(undefined), DEVICE_HEALTH_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
        adapterHealth =
          status === undefined
            ? "unknown"
            : status === "offline"
              ? "offline"
              : status === "error" || status === "maintenance"
                ? "degraded"
                : "healthy"; // idle | busy
      } catch {
        adapterHealth = "offline"; // adapter unreachable
      }
    } else if (device.type !== "machine") {
      // Sensor/camera: healthy if a live adapter was constructed for this id.
      const hasAdapter =
        this.sensors.some((s) => s.id === device.id) ||
        this.cameras.some((c) => c.id === device.id);
      adapterHealth = hasAdapter ? "healthy" : "unknown";
    }
    // else: configured machine with no running adapter → adapterHealth = "unknown".

    // 2. Circuit-breaker overlay — a tripped breaker after real failures means
    // the gateway is refusing to relay to this device; never report healthy.
    const breakerState = circuits?.get(device.id)?.state;
    if (breakerState === "open") {
      return adapterHealth === "offline" ? "offline" : "degraded";
    }
    if (breakerState === "half_open") {
      return adapterHealth === "healthy" ? "degraded" : adapterHealth;
    }

    return adapterHealth;
  }

  /**
   * Ping a device adapter for health.
   */
  async checkDeviceHealth(deviceId: string): Promise<{ healthy: boolean; details?: string }> {
    const machine = this.machines.get(deviceId);
    if (!machine) {
      return { healthy: false, details: "device_not_found" };
    }
    try {
      const status = await machine.getStatus();
      const healthy = status !== "error" && status !== "offline";
      return { healthy, details: status };
    } catch (err) {
      return {
        healthy: false,
        details: err instanceof Error ? err.message : "unknown_error",
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let _kernelService: KernelService | null = null;

export function getKernelService(): KernelService {
  if (!_kernelService) {
    throw new Error("[kernel-service] Not initialised — call initKernelService() first");
  }
  return _kernelService;
}

export function initKernelService(config?: KernelConfig): KernelService {
  if (_kernelService) return _kernelService;
  _kernelService = new KernelService(config);
  return _kernelService;
}

/** Reset the singleton (for tests). */
export function resetKernelService(): void {
  _kernelService = null;
}
