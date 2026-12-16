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
    /** Requests cancellation; polling must still confirm the device's terminal state. */
    stop: HttpEndpointConfig;
    pause?: HttpEndpointConfig;
    resume?: HttpEndpointConfig;
  };
  statusMapping: StatusMapping;
  progressMapping: ProgressMapping;
  /** Default: 2000 ms, or 500 ms in mock mode. */
  pollIntervalMs?: number;
  /** Total time limit for each request, including its response body. Default: 5000 ms. */
  requestTimeoutMs?: number;
  /**
   * Terminal confirmation deadline after stop or an unreadable outcome. Default: 20000 ms.
   * Keep this plus a request and poll interval within the kernel's cancelWindowMs.
   * The first uncertainty owns the deadline; retries and nonterminal replies never extend it.
   */
  cancelConfirmMs?: number;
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
  pollInFlight: boolean;
  cancelRequested: boolean;
  terminalTimer: ReturnType<typeof setTimeout> | null;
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
  private stopWhenPrepared = false;
  private starting: ActiveJob | null = null;
  private disposed = false;
  private disposing: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private endPolling: (() => void) | null = null;
  private mockJobSequence = 0;
  private mockStatus: MachineStatus = "idle";
  private mockProgress = 0;
  private mockPaused = false;
  /** Count the polling loop, each poll, and every command until its final emission. */
  private readonly work = new OutstandingWork();

  constructor(id: string, private config: GenericHttpAdapterConfig) {
    for (const value of [config.requestTimeoutMs ?? 5000, config.cancelConfirmMs ?? 20000,
      config.pollIntervalMs ?? (config.mockMode ? 500 : 2000)]) {
      if (!Number.isInteger(value) || value < 1 || value > 0x7fffffff) {
        throw new Error("Adapter time limits must be positive integers within the timer range");
      }
    }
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

  async getStatus(): Promise<MachineStatus> {
    return this.readStatus(false);
  }

  private async readStatus(requireMappedState: boolean): Promise<MachineStatus> {
    if (this.config.mockMode) return this.mockStatus;
    const data = await this.callEndpoint(this.config.endpoints.status);
    const raw = this.extractField(data, this.config.statusMapping.statusField);
    const status = this.config.statusMapping.map[String(raw)];
    // A display fallback is no evidence that a device became idle, offline or failed.
    if (requireMappedState && status === undefined) throw new Error("Device returned no mapped status");
    return status ?? this.config.statusMapping.default;
  }

  async getProgress(): Promise<number> {
    if (this.config.mockMode) return this.mockProgress;
    const data = await this.callEndpoint(this.config.endpoints.progress);
    const value = this.extractField(data, this.config.progressMapping.progressField);
    if ((typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && value.trim() === "")) {
      throw new Error("Device returned no readable progress");
    }
    const raw = Number(value);
    if (!Number.isFinite(raw)) throw new Error("Device returned no readable progress");
    const scale = this.config.progressMapping.scale;
    const progress = scale ? ((raw - scale.min) / (scale.max - scale.min)) * 100 : raw;
    if (!Number.isFinite(progress)) throw new Error("Device returned no readable progress");
    return Math.min(100, Math.max(0, progress));
  }

  execute(command: MachineCommand): Promise<MachineCommandResult> {
    // Begin before invoking the body: even a synchronous mock event can call quiesceEvidence.
    const end = this.work.begin();
    return this.runCommand(command).finally(end);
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
          if (!run || run.cancelRequested) return { success: false, message: "No running job" };
          const endpoint = this.config.endpoints[command.type]!;
          try {
            if (!this.config.mockMode) {
              await this.callJobEndpoint(endpoint, run.staged.deviceJobId);
            }
            this.mockPaused = command.type === "pause";
            return { success: true, message: command.type === "pause" ? "Paused" : "Resumed" };
          } catch (error) {
            this.armTerminalDeadline(run, "job-unobservable");
            throw error;
          }
        }
        case "stop":
          return await this.stop();
        case "status": {
          const run = this.active;
          try {
            return {
              success: true,
              data: {
                status: await this.getStatus(),
                progress: await this.getProgress(),
                ...(this.config.mockMode ? { mock: true } : {}),
              },
            };
          } catch (error) {
            if (run) this.armTerminalDeadline(run, "job-unobservable");
            throw error;
          }
        }
      }
    } catch (error) {
      return { success: false, message: this.errorMessage(error) };
    }
  }

  private async prepare(payload: Record<string, unknown> | undefined): Promise<MachineCommandResult> {
    if (this.active || this.preparing || this.starting) {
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
    this.stopWhenPrepared = false;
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
      if (this.stopWhenPrepared) {
        await this.stop();
        return { success: false, message: "Preparation cancelled" };
      }
      // The kernel records its input-proof event from this ack; the adapter emits none.
      return { success: true, data: { jobId, inputHash, deviceJobId } };
    } finally {
      this.preparing = false;
      this.stopWhenPrepared = false;
    }
  }

  private async start(payload: Record<string, unknown> | undefined): Promise<MachineCommandResult> {
    const staged = this.staged;
    if (!staged || this.active || this.starting ||
        payload?.jobId !== staged.jobId || payload.inputHash !== staged.inputHash) {
      return { success: false, message: "No matching acknowledged staged job" };
    }
    // Consume the ack once, including when the device's start response fails.
    this.staged = null;
    // Start may have reached the device even if its acknowledgement is lost.
    const run = this.createRun(staged);
    this.starting = run;
    try {
      if (!this.config.mockMode) {
        await this.callJobEndpoint(this.config.endpoints.start, staged.deviceJobId);
      }
      if (!this.isCurrentRun(run)) return { success: false, message: "Run already ended" };
      this.mockStatus = "busy";
      this.mockProgress = 0;
      this.mockPaused = false;
      if (!run.cancelRequested) this.emitExecution("execution_started", staged.deviceJobId, {});
      return { success: true, message: "Started" };
    } catch (error) {
      this.armTerminalDeadline(run, "job-unobservable");
      throw error;
    } finally {
      if (this.starting === run) this.starting = null;
    }
  }

  private async stop(): Promise<MachineCommandResult> {
    const run = this.active ?? (this.staged ? this.createRun(this.staged) : null);
    if (!run && this.preparing) {
      this.stopWhenPrepared = true;
      return { success: false, message: "Stop queued until preparation supplies a device job id" };
    }
    this.staged = null;
    if (!run) return { success: true, message: "Already stopped" };
    run.cancelRequested = true;
    if (this.config.mockMode) {
      this.finishRun(run, "execution_failed", { error: "Job cancelled", cancelled: true, origin: "device" });
      return { success: true, message: "Stopped" };
    }
    this.armTerminalDeadline(run, "cancel-unconfirmed");
    // Forward every retry, even with a prepare/start/stop request still in flight.
    await this.callJobEndpoint(this.config.endpoints.stop, run.staged.deviceJobId);
    return { success: true, message: "Stop requested" };
  }

  onEvidence(callback: (event: Omit<EvidenceEvent, "id" | "hash">) => void): void {
    this.listeners.push(callback);
  }

  /** Resolves after the terminal emission and every poll and command in flight. */
  quiesceEvidence(): Promise<void> {
    return this.work.idle();
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    this.disposing = this.disposeRun();
    return this.disposing;
  }

  private async disposeRun(): Promise<void> {
    // Keep the run counted through terminal confirmation, even during shutdown.
    if (this.active) {
      const end = this.work.begin();
      try { await this.stop(); } catch { /* The fixed confirmation deadline still owns the run. */ }
      finally { end(); }
    }
    this.staged = null;
    await this.work.idle();
    this.listeners = [];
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
    const controller = new AbortController();
    options.signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Device request timed out: ${endpoint.method} ${endpoint.path}`));
        controller.abort();
      }, this.config.requestTimeoutMs ?? 5000);
    });
    try {
      // The race also bounds a fetch or body reader that ignores AbortSignal.
      return await Promise.race([timeout, (async () => {
        const response = await fetch(url.toString(), options);
        if (!response.ok) throw new Error(`${endpoint.method} ${endpoint.path}: ${response.status}`);
        const text = await response.text();
        return text ? JSON.parse(text) as Record<string, unknown> : {};
      })()]);
    } finally {
      clearTimeout(timer);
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
    this.stopPolling();
    this.endPolling = this.work.begin();
    this.pollTimer = setInterval(() => {
      if (this.active !== run || this.starting === run || run.pollInFlight) return;
      run.pollInFlight = true;
      const end = this.work.begin();
      void this.poll(run).finally(() => {
        run.pollInFlight = false;
        end();
      });
    }, this.config.pollIntervalMs ?? (this.config.mockMode ? 500 : 2000));
  }

  private async poll(run: ActiveJob): Promise<void> {
    try {
      if (this.config.mockMode && !this.mockPaused) {
        this.mockProgress = Math.min(100, this.mockProgress + 10);
      }
      // Status comes first so a broken progress endpoint cannot hide a terminal error/stop.
      const status = await this.readStatus(true);
      if (this.active !== run) return;

      if (status === "error" || status === "offline") {
        this.finishRun(run, "execution_failed", { error: `Device reported ${status} status`, origin: "device" });
        return;
      }
      if (run.cancelRequested && status === "idle") {
        this.finishRun(run, "execution_failed", { error: "Job cancelled", cancelled: true, origin: "device" });
        return;
      }
      const progress = await this.getProgress();
      if (this.active !== run) return;
      if (progress >= 100) {
        this.finishRun(run, "execution_completed", { progress: 100 });
      } else if (Math.floor(progress / 25) > Math.floor(run.lastProgress / 25)) {
        this.emitExecution("execution_progress", run.staged.deviceJobId, { progress });
      }
      run.lastProgress = progress;
    } catch {
      this.armTerminalDeadline(run, "job-unobservable");
    }
  }

  private createRun(staged: StagedJob): ActiveJob {
    const run: ActiveJob = {
      staged, lastProgress: 0, pollInFlight: false, cancelRequested: false, terminalTimer: null,
    };
    this.active = run;
    this.startPolling(run);
    return run;
  }

  private isCurrentRun(run: ActiveJob): boolean {
    return this.active === run;
  }

  private armTerminalDeadline(run: ActiveJob, reason: "cancel-unconfirmed" | "job-unobservable"): void {
    if (this.active !== run || run.terminalTimer !== null) return;
    run.terminalTimer = setTimeout(() => {
      try {
        this.finishRun(run, "execution_failed", {
          error: "Device terminal confirmation deadline expired", reason, origin: "device",
        });
      } catch { /* A subscriber cannot restart a finished run or extend its deadline. */ }
    }, this.config.cancelConfirmMs ?? 20000);
  }

  private finishRun(
    run: ActiveJob,
    type: "execution_completed" | "execution_failed",
    payload: Record<string, unknown>,
  ): void {
    if (this.active !== run) return;
    this.active = null;
    if (run.terminalTimer !== null) clearTimeout(run.terminalTimer);
    this.mockStatus = "idle";
    // Fence this loop before notifying listeners, which can synchronously submit new work.
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
    const end = this.endPolling;
    this.endPolling = null;
    try {
      this.emitExecution(type, run.staged.deviceJobId, payload);
    } finally {
      end?.();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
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

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "API error";
  }
}
