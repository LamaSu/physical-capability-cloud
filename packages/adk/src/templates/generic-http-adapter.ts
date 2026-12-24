/**
 * Worked HTTP machine adapter: read and adapt it to the operator's device API.
 * The operator's kernel controls the machine and collects its evidence.
 */

import type { EvidenceEvent, EvidenceSource } from "@pcc/spec";
import { OutstandingWork } from "./outstanding-work.js";

/** Local declarations keep this example independent of the kernel package. */
export type MachineStatus = "idle" | "busy" | "error" | "offline" | "maintenance";

export interface MachineCommand {
  type: "prepare" | "start" | "pause" | "resume" | "stop" | "status";
  payload?: Record<string, unknown>;
}

export interface MachineCommandResult {
  success: boolean;
  busy?: true;
  message?: string;
  data?: Record<string, unknown>;
}

export interface HttpEndpointConfig {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Path relative to baseUrl. */
  path: string;
  /** For ordinary endpoint requests; staging and job commands supply their own exact body. */
  bodyTemplate?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface StatusMapping {
  statusField: string;
  map: Record<string, MachineStatus>;
  default: MachineStatus;
}

export interface ProgressMapping {
  progressField: string;
  /** The device's scale, normalized to 0–100. */
  scale?: { min: number; max: number };
}

export interface GenericHttpAdapterConfig {
  baseUrl: string;
  kernelId: string;
  machineType: string;
  auth?: { type: "header" | "bearer" | "query"; key: string; value: string };
  endpoints: {
    status: HttpEndpointConfig;
    progress: HttpEndpointConfig;
    /**
     * NON-ACTUATING staging API: POST/PUT the exact input bytes, with X-Job-Id and
     * X-Input-Hash headers. It returns JSON { deviceJobId } for the staged bytes.
     * It must never start motion, heating, dispensing, or execution.
     */
    loadProgram?: HttpEndpointConfig;
    /** Starts only the staged job named by the JSON { deviceJobId } body. */
    start: HttpEndpointConfig;
    /** Accepts cancellation; polling must still observe the device's terminal state. */
    stop: HttpEndpointConfig;
    pause?: HttpEndpointConfig;
    resume?: HttpEndpointConfig;
    /**
     * NON-ACTUATING read of the device's own record of a job, sent JSON { deviceJobId }.
     * It returns JSON { deviceJobId, outcome: "completed" | "failed" | "cancelled" }.
     * Asked only for a run never seen busy, so a job that ended between two polls
     * resolves from the device's record instead of from a snapshot.
     */
    jobRecord?: HttpEndpointConfig;
  };
  statusMapping: StatusMapping;
  progressMapping: ProgressMapping;
  /** Default: 2000 ms, or 500 ms in mock mode. */
  pollIntervalMs?: number;
  /** Bound each request, including its response body (default: 15000 ms). */
  requestTimeoutMs?: number;
  /** After an accepted stop, bound terminal confirmation (default: 20000 ms).
   * Keep cancelConfirmMs + pollIntervalMs within the kernel's cancelWindowMs. */
  cancelConfirmMs?: number;
  /** A run first read idle before it was seen busy ends as "not-observed" this long after
   * that reading, unless it is seen busy, a stop is accepted, or the device's job record
   * resolves it first. A timer, not a later reading, ends it (default: 60000 ms). */
  unobservedMs?: number;
  /** No HTTP requests; all emitted evidence is marked simulated and mock. */
  mockMode?: boolean;
}

interface StagedJob {
  jobId: string;
  inputHash: string;
  deviceJobId: string;
  inputData: Uint8Array;
}

interface ActiveJob {
  staged: StagedJob;
  lastProgress: number;
  /** Progress read only after this run was seen busy; the only progress public reads expose. */
  liveProgress: number;
  sawLive: boolean;
  pollInFlight: boolean;
  cancelAccepted: boolean;
}

export class GenericHttpAdapter {
  readonly id: string;
  readonly type: string;
  readonly source: EvidenceSource;
  readonly accepts: readonly MachineCommand["type"][];

  private listeners: Array<(event: Omit<EvidenceEvent, "id" | "hash">) => void> = [];
  private staged: StagedJob | null = null;
  private active: ActiveJob | null = null;
  private preparing = false;
  private starting: StagedJob | null = null;
  /** Retain the device binding even after an unconfirmed cancellation deadline. */
  private deviceJob: StagedJob | null = null;
  private cancelUnconfirmed = false;
  /** How the last run ended, until the next start: null before any run ends. */
  private lastRunCompleted: boolean | null = null;
  private prepareSettled: Promise<void> = Promise.resolve();
  private startSettled: Promise<void> = Promise.resolve();
  private stopRequests = 0;
  private disposed = false;
  private cancelTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pending "not-observed" deadline for a run read idle before it was seen busy. */
  private unobservedTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly abortRequests = new Set<() => void>();
  /** Commands/reads drain separately from an unresolved physical run during disposal. */
  private readonly operations = new OutstandingWork();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private endPolling: (() => void) | null = null;
  private mockJobSequence = 0;
  private mockStatus: MachineStatus = "idle";
  private mockProgress = 0;
  private mockPaused = false;
  /** Count the polling loop, each poll, and every command until its final emission. */
  private readonly work = new OutstandingWork();

  constructor(id: string, private config: GenericHttpAdapterConfig) {
    this.id = id;
    this.type = config.machineType;
    this.accepts = [
      "prepare", "start", "stop", "status",
      ...(config.endpoints.pause ? ["pause" as const] : []),
      ...(config.endpoints.resume ? ["resume" as const] : []),
    ];
    this.source = {
      deviceId: id,
      deviceType: "controller",
      kernelId: config.kernelId,
      firmwareVersion: `GenericHttp-${config.machineType}-1.0.0`,
      ...(config.mockMode ? { simulated: true } : {}),
    };
  }

  /**
   * A runner may treat idle or full progress as the end of a run, so public reads never
   * say more than this adapter has recorded: an active run reads busy, and progress
   * reaches 100 only once the adapter itself has recorded completion.
   */
  async getStatus(): Promise<MachineStatus> {
    if (this.config.mockMode) return this.mockStatus;
    if (this.active) return "busy";
    let status: MachineStatus;
    try { status = (await this.readStatus()).status; }
    catch { status = "offline"; }
    return this.active ? "busy" : status;
  }

  async getProgress(): Promise<number> {
    if (this.config.mockMode) return this.mockProgress;
    let device: number | null = null;
    if (!this.active && this.lastRunCompleted !== true) {
      try { device = (await this.readProgress()) ?? 0; }
      catch { device = 0; }
    }
    // Decide from the state after the read: a run may have started or ended meanwhile.
    return this.publicProgress(device);
  }

  private publicProgress(device: number | null): number {
    const run = this.active;
    if (run) return run.sawLive ? Math.min(99, run.liveProgress) : 0;
    if (this.lastRunCompleted === true) return 100;
    const progress = device ?? 0;
    return this.lastRunCompleted === false ? Math.min(99, progress) : progress;
  }

  /** Public reads keep the runner's fallback contract; polling needs the uncertainty too. */
  private async readStatus(): Promise<{ status: MachineStatus; mapped: boolean }> {
    const data = await this.callEndpoint(this.config.endpoints.status);
    const raw = this.extractField(data, this.config.statusMapping.statusField);
    const map = this.config.statusMapping.map;
    const mapped = Object.hasOwn(map, String(raw)) ? map[String(raw)] : undefined;
    return { status: mapped ?? this.config.statusMapping.default, mapped: mapped !== undefined };
  }

  private async readProgress(): Promise<number | null> {
    const data = await this.callEndpoint(this.config.endpoints.progress);
    const value = this.extractField(data, this.config.progressMapping.progressField);
    if ((typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && value.trim() === "")) return null;
    const raw = Number(value);
    if (!Number.isFinite(raw)) return null;
    const scale = this.config.progressMapping.scale;
    const progress = scale ? ((raw - scale.min) / (scale.max - scale.min)) * 100 : raw;
    return Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : null;
  }

  execute(command: MachineCommand): Promise<MachineCommandResult> {
    // Begin before invoking the body: even a synchronous mock event can call quiesceEvidence.
    const end = this.work.begin();
    return this.operations.track(this.runCommand(command).finally(end));
  }

  private async runCommand(command: MachineCommand): Promise<MachineCommandResult> {
    if (this.disposed) return { success: false, message: "Adapter disposed" };
    if (!this.accepts.includes(command.type)) {
      return { success: false, message: `Unsupported command: ${command.type}` };
    }

    try {
      switch (command.type) {
        case "prepare":
          return await this.prepare(command.payload);
        case "start":
          return await this.start(command.payload);
        case "pause":
        case "resume": {
          const run = this.active;
          if (!run || this.starting || run.cancelAccepted) return { success: false, message: "No running job" };
          const endpoint = this.config.endpoints[command.type]!;
          if (!this.config.mockMode) {
            await this.callJobEndpoint(endpoint, run.staged.deviceJobId);
          }
          this.mockPaused = command.type === "pause";
          return { success: true, message: command.type === "pause" ? "Paused" : "Resumed" };
        }
        case "stop":
          return await this.stop();
        case "status":
          return {
            success: true,
            data: {
              status: await this.getStatus(),
              progress: await this.getProgress(),
              ...(this.config.mockMode ? { mock: true } : {}),
            },
          };
      }
    } catch (error) {
      return { success: false, message: this.errorMessage(error) };
    }
  }

  private async prepare(payload: Record<string, unknown> | undefined): Promise<MachineCommandResult> {
    if (this.active || this.preparing || this.starting || this.stopRequests || this.cancelUnconfirmed) {
      return { success: false, busy: true, message: "Device already has work in flight" };
    }
    // A failed replacement must never leave an earlier acknowledged job available to start.
    this.staged = null;
    const { jobId, inputHash, inputData } = payload ?? {};
    if (typeof jobId !== "string" || jobId.length === 0 ||
        typeof inputHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(inputHash)) {
      return { success: false, message: "Invalid input binding" };
    }
    if (inputData === undefined) return { success: false, message: "prepare: no input data" };
    if (!(inputData instanceof Uint8Array)) {
      return { success: false, message: "Expected exact input bytes" };
    }

    this.preparing = true;
    let settled!: () => void;
    this.prepareSettled = new Promise(resolve => { settled = resolve; });
    try {
      // Snapshot before the first await; preserve every byte, including BOMs and newlines.
      const bytes = new Uint8Array(inputData);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      const hash = `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      if (hash !== inputHash) return { success: false, message: "Input hash mismatch" };

      let deviceJobId: string;
      if (this.config.mockMode) {
        deviceJobId = `mock-${++this.mockJobSequence}`;
      } else {
        const endpoint = this.config.endpoints.loadProgram;
        if (!endpoint) return { success: false, message: "prepare: staging is not implemented for this device" };
        if (endpoint.method !== "POST" && endpoint.method !== "PUT") {
          return { success: false, message: "Staging requires a POST or PUT endpoint" };
        }
        const staged = await this.callEndpoint(endpoint, {
          body: bytes,
          headers: { "Content-Type": "application/octet-stream", "X-Job-Id": jobId, "X-Input-Hash": inputHash },
        });
        if (typeof staged.deviceJobId !== "string" || staged.deviceJobId.length === 0) {
          return { success: false, message: "Device returned no staged-job id" };
        }
        deviceJobId = staged.deviceJobId;
      }
      if (this.disposed) return { success: false, message: "Adapter disposed" };
      this.staged = { jobId, inputHash, deviceJobId, inputData: bytes };
      this.deviceJob = this.staged;
      // The kernel records its input-proof event from this ack; the adapter emits none.
      return { success: true, data: { jobId, inputHash, deviceJobId } };
    } finally {
      this.preparing = false;
      settled();
    }
  }

  private async start(payload: Record<string, unknown> | undefined): Promise<MachineCommandResult> {
    const staged = this.staged;
    if (!staged || this.active || this.starting || this.stopRequests ||
        payload?.jobId !== staged.jobId || payload.inputHash !== staged.inputHash) {
      return { success: false, message: "No matching acknowledged staged job" };
    }
    this.staged = null;
    this.starting = staged;
    let settled!: () => void;
    this.startSettled = new Promise(resolve => { settled = resolve; });
    // A lost start reply cannot prove the device did not start. Own its evidence work now.
    const run: ActiveJob = {
      staged, lastProgress: 0, liveProgress: 0, sawLive: false,
      pollInFlight: false, cancelAccepted: false,
    };
    this.active = run;
    this.lastRunCompleted = null;
    this.endPolling = this.work.begin();
    try {
      if (!this.config.mockMode) {
        await this.callJobEndpoint(this.config.endpoints.start, staged.deviceJobId);
      }
      if (this.disposed) return { success: false, message: "Adapter disposed" };
      this.mockStatus = "busy";
      this.mockProgress = 0;
      this.mockPaused = false;
      this.emitExecution("execution_started", staged.deviceJobId, {});
      return { success: true, message: "Started" };
    } catch (error) {
      // Only mock execution can be ended by a local listener/command failure.
      if (this.config.mockMode && !this.disposed) {
        this.finishRun(run, "execution_failed", { error: this.errorMessage(error) });
      }
      throw error;
    } finally {
      this.starting = null;
      if (!this.disposed && this.active === run) this.startPolling(run);
      settled();
    }
  }

  private async stop(): Promise<MachineCommandResult> {
    if (this.config.mockMode && (this.starting || this.preparing)) {
      return { success: false, busy: true, message: "Wait for the in-flight command before stopping" };
    }
    this.stopRequests++;
    try {
      // Deliver after staging/start settles, so an idle device cannot consume stop then start.
      await this.prepareSettled;
      await this.startSettled;
      if (this.disposed) return { success: false, message: "Adapter disposed" };
      this.staged = null;
      const run = this.active;
      if (this.config.mockMode) {
        if (!run) {
          this.deviceJob = null;
          return { success: true, message: "Already stopped" };
        }
        this.finishRun(run, "execution_failed", { error: "Job cancelled", cancelled: true, origin: "device" });
      } else {
        const job = this.deviceJob;
        if (job) await this.callJobEndpoint(this.config.endpoints.stop, job.deviceJobId);
        else await this.callEndpoint(this.config.endpoints.stop);
        // Acknowledgement means accepted, not terminal. Failed attempts never arm a timer.
        if (run && this.active === run) {
          run.cancelAccepted = true;
          // From here only the device's idle report or the cancel-confirm deadline ends it.
          this.disarmUnobservedDeadline();
          this.armCancelDeadline(run);
        }
      }
      return { success: true, message: "Stopped" };
    } finally {
      this.stopRequests--;
    }
  }

  private armCancelDeadline(run: ActiveJob): void {
    if (this.cancelTimer !== null) return;
    this.cancelTimer = setTimeout(() => {
      this.cancelTimer = null;
      if (this.active !== run) return;
      this.finishRun(run, "execution_failed", {
        error: "Cancellation was not confirmed by the device", cancelled: true,
        reason: "cancel-unconfirmed", origin: "device",
      }, false);
    }, this.config.cancelConfirmMs ?? 20000);
  }

  /** One-shot: armed at the first mapped idle reading before busy, never re-armed while pending. */
  private armUnobservedDeadline(run: ActiveJob): void {
    if (this.unobservedTimer !== null) return;
    this.unobservedTimer = setTimeout(() => {
      this.unobservedTimer = null;
      if (this.active !== run || run.sawLive || run.cancelAccepted) return;
      // No device end is confirmed: keep the device binding so a later stop still reaches it.
      this.finishRun(run, "execution_failed", {
        error: "The device was never observed running this job", reason: "not-observed", origin: "kernel",
      }, false);
    }, this.unobservedMs());
  }

  private disarmUnobservedDeadline(): void {
    if (this.unobservedTimer !== null) clearTimeout(this.unobservedTimer);
    this.unobservedTimer = null;
  }

  onEvidence(callback: (event: Omit<EvidenceEvent, "id" | "hash">) => void): void {
    this.listeners.push(callback);
  }

  /** Resolves after the terminal emission and every poll and command in flight. */
  quiesceEvidence(): Promise<void> {
    return this.work.idle();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.staged = null;
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const abort of this.abortRequests) abort();
    await this.operations.idle();
    // An already accepted stop still owes its terminal confirmation before listeners drain.
    if (this.cancelTimer !== null) await this.work.idle();
    this.listeners = [];
    // Disposal cannot assert a physical end. An unresolved run keeps quiescence pending.
  }

  private async callEndpoint(
    endpoint: HttpEndpointConfig,
    request?: { body: BodyInit; headers?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    if (this.config.mockMode) throw new Error("Mock mode has no device requests");
    const url = new URL(`${this.config.baseUrl}${endpoint.path}`);
    const headers: Record<string, string> = {
      "Content-Type": "application/json", ...endpoint.headers, ...request?.headers,
    };
    const auth = this.config.auth;
    if (auth?.type === "bearer") headers.Authorization = `Bearer ${auth.value}`;
    else if (auth?.type === "header") headers[auth.key] = auth.value;
    else if (auth?.type === "query") url.searchParams.set(auth.key, auth.value);
    const options: RequestInit = { method: endpoint.method, headers };
    if (request) options.body = request.body;
    else if (endpoint.bodyTemplate && (endpoint.method === "POST" || endpoint.method === "PUT")) {
      options.body = JSON.stringify(endpoint.bodyTemplate);
    }
    if (this.disposed) throw new Error("Adapter disposed");
    const abort = new AbortController();
    options.signal = abort.signal;
    let cancel!: () => void;
    let timer!: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      cancel = () => { reject(new Error("Device request interrupted")); abort.abort(); };
      timer = setTimeout(() => {
        reject(new Error("Device request timed out"));
        abort.abort();
      }, this.requestTimeoutMs());
    });
    this.abortRequests.add(cancel);
    const end = this.work.begin();
    const endOperation = this.operations.begin();
    try {
      // Race the entire response, even if a copied transport ignores AbortSignal.
      return await Promise.race([deadline, (async () => {
        const response = await fetch(url.toString(), options);
        if (!response.ok) throw new Error(`${endpoint.method} ${endpoint.path}: ${response.status}`);
        const text = await response.text();
        return text ? JSON.parse(text) as Record<string, unknown> : {};
      })()]);
    } finally {
      clearTimeout(timer);
      this.abortRequests.delete(cancel);
      end();
      endOperation();
    }
  }

  private callJobEndpoint(endpoint: HttpEndpointConfig, deviceJobId: string): Promise<Record<string, unknown>> {
    return this.callEndpoint(endpoint, {
      body: JSON.stringify({ deviceJobId }),
      headers: { "Content-Type": "application/json" },
    });
  }

  private extractField(data: Record<string, unknown>, fieldPath: string): unknown {
    let current: unknown = data;
    for (const part of fieldPath.split(".")) {
      if (current == null || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  private startPolling(run: ActiveJob): void {
    this.pollTimer = setInterval(() => {
      if (this.disposed || this.active !== run || run.pollInFlight) return;
      run.pollInFlight = true;
      const end = this.work.begin();
      void this.operations.track(this.poll(run)).finally(() => {
        run.pollInFlight = false;
        end();
      });
    }, this.config.pollIntervalMs ?? (this.config.mockMode ? 500 : 2000));
  }

  private async poll(run: ActiveJob): Promise<void> {
    try {
      const previousProgress = run.lastProgress;
      let status: MachineStatus;
      let mapped = true;
      if (this.config.mockMode) {
        if (!this.mockPaused) this.mockProgress = Math.min(100, this.mockProgress + 10);
        run.lastProgress = this.mockProgress;
        status = run.lastProgress >= 100 ? "idle" : this.mockStatus;
      } else {
        // Progress can disappear at a device end; it must never gate the status read.
        const progress = await this.readProgress().catch(() => null);
        if (this.disposed || this.active !== run) return;
        const observation = await this.readStatus().catch(() => ({ status: "offline" as const, mapped: false }));
        if (this.disposed || this.active !== run) return;
        status = observation.status;
        mapped = observation.mapped;
        // Until this run is seen running, a snapshot can still belong to the previous job,
        // including its full progress. Only a mapped busy status is live; maintenance,
        // offline, unmapped or failed reads are not. A mapped error still ends the run.
        const live = mapped && status === "busy";
        if (live) {
          run.sawLive = true;
          this.disarmUnobservedDeadline();
        } else if (!(mapped && status === "error") && !run.sawLive && !run.cancelAccepted) {
          // A job can end between two polls and never be read busy. Only a mapped idle
          // reading arms the deadline; the device's own record of this job may resolve it.
          // Failed, unmapped, offline and maintenance readings neither arm nor disarm it.
          if (mapped && status === "idle") await this.resolveUnobserved(run);
          return;
        }
        if (progress !== null) {
          run.lastProgress = progress;
          if (run.sawLive) run.liveProgress = progress;
        }
      }
      if (this.disposed || this.active !== run) return;
      const progress = run.lastProgress;
      // The configured default still applies, but an unknown vocabulary is no terminal proof.
      if (mapped && status === "error") {
        this.finishRun(run, "execution_failed", { error: "Device reported error status", progress, origin: "device" });
      } else if (mapped && status === "idle") {
        if (run.cancelAccepted) {
          this.finishRun(run, "execution_failed", { error: "Job cancelled", cancelled: true, progress, origin: "device" });
        } else if (progress >= 100) {
          this.finishRun(run, "execution_completed", { progress: 100 });
        } else {
          this.finishRun(run, "execution_failed", { error: "Device went idle before completion", progress, origin: "device" });
        }
      } else if (Math.floor(progress / 25) > Math.floor(previousProgress / 25)) {
        this.emitExecution("execution_progress", run.staged.deviceJobId, { progress });
      }
    } catch {
      // Failed/timed-out/unreadable observations and listener errors are not device ends.
      // Keep polling; a later good observation resumes progress without a recovery deadline.
    }
  }

  /** Mapped idle before this run was seen busy, with no accepted stop. */
  private async resolveUnobserved(run: ActiveJob): Promise<void> {
    // Arm before the record request is awaited, so a slow record read cannot delay it.
    this.armUnobservedDeadline(run);
    const record = await this.readJobRecord(run.staged.deviceJobId);
    // An accepted stop meanwhile is confirmed only by the device's idle report.
    if (this.disposed || this.active !== run || run.cancelAccepted) return;
    if (record?.outcome === "completed") {
      this.finishRun(run, "execution_completed", { progress: 100, record });
    } else if (record?.outcome === "failed") {
      this.finishRun(run, "execution_failed", { error: "Device recorded the job as failed", origin: "device", record });
    } else if (record?.outcome === "cancelled") {
      this.finishRun(run, "execution_failed", { error: "Job cancelled", cancelled: true, origin: "device", record });
    }
    // No usable record: the run stays open until a later reading or the deadline ends it.
  }

  /** Only this job's record with a known terminal outcome counts; anything else is none. */
  private async readJobRecord(deviceJobId: string): Promise<Record<string, unknown> | null> {
    const endpoint = this.config.endpoints.jobRecord;
    if (!endpoint) return null;
    let data: unknown;
    try { data = await this.callJobEndpoint(endpoint, deviceJobId); }
    catch { return null; }
    if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    if (record.deviceJobId !== deviceJobId) return null;
    const outcome = record.outcome;
    return outcome === "completed" || outcome === "failed" || outcome === "cancelled" ? record : null;
  }

  private unobservedMs(): number {
    const value = this.config.unobservedMs ?? 60000;
    return Number.isFinite(value) && value >= 0 ? value : 60000;
  }

  private finishRun(
    run: ActiveJob,
    type: "execution_completed" | "execution_failed",
    payload: Record<string, unknown>,
    deviceEnded = true,
  ): void {
    if (this.active !== run) return;
    this.active = null;
    this.lastRunCompleted = type === "execution_completed";
    this.cancelUnconfirmed = !deviceEnded;
    if (deviceEnded && this.deviceJob === run.staged) this.deviceJob = null;
    this.mockStatus = "idle";
    try {
      this.emitExecution(type, run.staged.deviceJobId, payload);
    } finally {
      this.stopPolling();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.cancelTimer !== null) clearTimeout(this.cancelTimer);
    this.cancelTimer = null;
    this.disarmUnobservedDeadline();
    this.endPolling?.();
    this.endPolling = null;
  }

  private emitExecution(
    type: "execution_started" | "execution_progress" | "execution_completed" | "execution_failed",
    deviceJobId: string,
    payload: Record<string, unknown>,
  ): void {
    const event: Omit<EvidenceEvent, "id" | "hash"> = {
      type,
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: { ...payload, deviceJobId, ...(this.config.mockMode ? { mock: true } : {}) },
    };
    for (const listener of this.listeners) listener(event);
  }

  private requestTimeoutMs(): number {
    const value = this.config.requestTimeoutMs ?? 15000;
    return Number.isFinite(value) && value > 0 ? value : 15000;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "API error";
  }
}
