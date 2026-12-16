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
    /** Returns only once cancellation is terminal; adapt to your device's confirmation API. */
    stop: HttpEndpointConfig;
    pause?: HttpEndpointConfig;
    resume?: HttpEndpointConfig;
  };
  statusMapping: StatusMapping;
  progressMapping: ProgressMapping;
  /** Default: 2000 ms, or 500 ms in mock mode. */
  pollIntervalMs?: number;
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
  stopping: boolean;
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
  private disposed = false;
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

  async getStatus(): Promise<MachineStatus> {
    if (this.config.mockMode) return this.mockStatus;
    try {
      const data = await this.callEndpoint(this.config.endpoints.status);
      const raw = this.extractField(data, this.config.statusMapping.statusField);
      return this.config.statusMapping.map[String(raw)] ?? this.config.statusMapping.default;
    } catch {
      return "offline";
    }
  }

  async getProgress(): Promise<number> {
    if (this.config.mockMode) return this.mockProgress;
    try {
      const data = await this.callEndpoint(this.config.endpoints.progress);
      const raw = Number(this.extractField(data, this.config.progressMapping.progressField));
      if (!Number.isFinite(raw)) return 0;
      const scale = this.config.progressMapping.scale;
      const progress = scale ? ((raw - scale.min) / (scale.max - scale.min)) * 100 : raw;
      return Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : 0;
    } catch {
      return 0;
    }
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
          if (!run || run.stopping) return { success: false, message: "No running job" };
          const endpoint = this.config.endpoints[command.type]!;
          try {
            if (!this.config.mockMode) {
              await this.callJobEndpoint(endpoint, run.staged.deviceJobId);
            }
            this.mockPaused = command.type === "pause";
            return { success: true, message: command.type === "pause" ? "Paused" : "Resumed" };
          } catch (error) {
            this.finishRun(run, "execution_failed", { error: this.errorMessage(error) });
            throw error;
          }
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
      // The kernel records its input-proof event from this ack; the adapter emits none.
      return { success: true, data: { jobId, inputHash, deviceJobId } };
    } finally {
      this.preparing = false;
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
    this.starting = staged;
    try {
      if (!this.config.mockMode) {
        await this.callJobEndpoint(this.config.endpoints.start, staged.deviceJobId);
      }
      if (this.disposed) return { success: false, message: "Adapter disposed" };
      const run: ActiveJob = { staged, lastProgress: 0, pollInFlight: false, stopping: false };
      this.active = run;
      this.mockStatus = "busy";
      this.mockProgress = 0;
      this.mockPaused = false;
      this.startPolling(run);
      this.emitExecution("execution_started", staged.deviceJobId, {});
      return { success: true, message: "Started" };
    } catch (error) {
      if (!this.disposed) {
        const run = this.active;
        if (run?.staged === staged) {
          // A listener can throw after start has installed the loop; failure still ends it.
          this.finishRun(run, "execution_failed", { error: this.errorMessage(error) });
        } else {
          this.emitExecution("execution_failed", staged.deviceJobId, { error: this.errorMessage(error) });
        }
      }
      throw error;
    } finally {
      this.starting = null;
    }
  }

  private async stop(): Promise<MachineCommandResult> {
    if (this.starting || this.preparing) {
      return { success: false, busy: true, message: "Wait for the in-flight command before stopping" };
    }
    this.staged = null;
    const run = this.active;
    if (!run) return { success: true, message: "Already stopped" };
    if (run.stopping) return { success: false, busy: true, message: "Cancellation already in flight" };
    run.stopping = true;
    this.stopPolling();
    try {
      if (!this.config.mockMode) {
        await this.callJobEndpoint(this.config.endpoints.stop, run.staged.deviceJobId);
      }
      this.finishRun(run, "execution_failed", { error: "Job cancelled", cancelled: true, origin: "device" });
      return { success: true, message: "Stopped" };
    } catch (error) {
      this.finishRun(run, "execution_failed", { error: this.errorMessage(error) });
      throw error;
    }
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
    this.active = null;
    this.staged = null;
    this.stopPolling();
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
    const response = await fetch(url.toString(), options);
    if (!response.ok) throw new Error(`${endpoint.method} ${endpoint.path}: ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) as Record<string, unknown> : {};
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
      if (this.active !== run || run.stopping || run.pollInFlight) return;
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
      const progress = await this.getProgress();
      // Cancellation or disposal can finish while the progress request is in flight.
      if (this.active !== run || run.stopping) return;
      const status = await this.getStatus();
      if (this.active !== run || run.stopping) return;

      if (status === "error" || status === "offline") {
        this.finishRun(run, "execution_failed", { error: `Device reported ${status} status`, progress });
      } else if (progress >= 100) {
        this.finishRun(run, "execution_completed", { progress: 100 });
      } else if (Math.floor(progress / 25) > Math.floor(run.lastProgress / 25)) {
        this.emitExecution("execution_progress", run.staged.deviceJobId, { progress });
      }
      run.lastProgress = progress;
    } catch (error) {
      this.finishRun(run, "execution_failed", { error: this.errorMessage(error) });
    }
  }

  private finishRun(
    run: ActiveJob,
    type: "execution_completed" | "execution_failed",
    payload: Record<string, unknown>,
  ): void {
    if (this.active !== run) return;
    this.active = null;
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
