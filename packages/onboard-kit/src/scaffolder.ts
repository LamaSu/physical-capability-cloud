/**
 * Scaffolder — generates a complete kernel project from an OnboardConfig.
 *
 * Given a configuration describing your devices, capabilities, and kernel settings,
 * this generates all the boilerplate code needed to run on the PCC network.
 */

import type { OnboardConfig, AdapterManifest } from "./types.js";
import { commentText, lit, scaffoldRuleProblems, toCamelCase, toEnvVar, toKebabCase } from "./scaffold-rules.js";

export interface ScaffoldOptions {
  /** The onboarding configuration */
  config: OnboardConfig;
  /** Output directory (default: current directory) */
  outputDir?: string;
  /** Whether to overwrite existing files */
  overwrite?: boolean;
}

export interface GeneratedFile {
  path: string;
  content: string;
  description: string;
}

export interface ScaffoldResult {
  files: GeneratedFile[];
  summary: string;
}

export function scaffold(options: ScaffoldOptions): ScaffoldResult {
  const problems = scaffoldRuleProblems(options.config);
  if (problems.length > 0) {
    throw new Error(problems.map(p => `${p.name}: ${p.message}`).join("\n"));
  }
  const { config } = options;
  // A class chooses the command path; resolve every machine before generating any file.
  for (const adapter of config.adapters) {
    if (adapter.adapterType === "machine") machineCapabilityClass(config, adapter);
  }
  const files: GeneratedFile[] = [];

  // 1. Generate package.json
  files.push({
    path: "package.json",
    content: generatePackageJson(config),
    description: "Node.js package configuration",
  });

  // 2. Generate tsconfig.json
  files.push({
    path: "tsconfig.json",
    content: generateTsConfig(),
    description: "TypeScript configuration",
  });

  // 3. Generate adapter files
  for (const adapter of config.adapters) {
    files.push({
      path: `src/adapters/${toKebabCase(adapter.className)}.ts`,
      content: generateAdapter(adapter, config),
      description: `${adapter.adapterType} adapter for ${adapter.adapterId}`,
    });
  }

  // 4. Generate capabilities definition
  files.push({
    path: "src/capabilities.ts",
    content: generateCapabilities(config),
    description: "Capability definitions for the PCC network",
  });

  // 5. Generate kernel entry point
  files.push({
    path: "src/kernel.ts",
    content: generateKernelEntryPoint(config),
    description: "Shop Kernel entry point — starts adapters, evidence collection, HTTP server",
  });

  // 6. Generate agent entry point
  files.push({
    path: "src/agent.ts",
    content: generateAgentEntryPoint(config),
    description: "Kernel Agent entry point — connects to A2A network, handles intents",
  });

  // 7. Generate .env template
  files.push({
    path: ".env.example",
    content: generateEnvTemplate(config),
    description: "Environment variable template",
  });

  // 8. Generate machine profiles (if defined)
  if (config.profiles && config.profiles.length > 0) {
    files.push({
      path: "src/profiles.ts",
      content: generateProfiles(config),
      description: "Machine profiles for the contract builder",
    });
  }

  // 9. Generate test file
  files.push({
    path: "src/__tests__/adapters.test.ts",
    content: generateTests(config),
    description: "Adapter integration tests",
  });

  const summary = [
    `Scaffolded ${files.length} files for kernel "${config.kernel.name}"`,
    `  Kernel ID: ${config.kernel.kernelId}`,
    `  Adapters: ${config.adapters.length} (${config.adapters.map(a => a.className).join(", ")})`,
    `  Capabilities: ${config.capabilities.length} (${config.capabilities.map(c => c.type).join(", ")})`,
    `  Profiles: ${config.profiles?.length ?? 0}`,
    "",
    "Next steps:",
    "  1. Copy .env.example to .env and fill in your device credentials",
    "  2. Run: pnpm install",
    "  3. Run: pnpm build",
    "  4. Test mock mode: MOCK_MODE=true npx tsx src/kernel.ts",
    "  5. Test with agents: MOCK_MODE=true npx tsx src/agent.ts",
    "  5b. Without MOCK_MODE=true the agent runs your generated adapters; with it, every slot runs a PCC mock. A machine whose capability class isn't fdm takes the prepare path, and its jobs are refused until KernelAgent passes inputHash, inputData and tierLadder. Nothing loads .env, so export its variables or put them on the command line. A slot with no adapter in the config runs a PCC mock, and the start-up banner says so.",
    "  6. Connect to live network: export GATEWAY_URL",
  ].join("\n");

  return { files, summary };
}

// ── Code Generators ─────────────────────────────────────────────────

function generatePackageJson(config: OnboardConfig): string {
  return JSON.stringify({
    name: `@pcc/kernel-${toKebabCase(config.kernel.name)}`,
    version: "0.1.0",
    private: true,
    description: `PCC Shop Kernel: ${config.kernel.name}`,
    type: "module",
    scripts: {
      build: "tsc",
      test: "vitest run --passWithNoTests",
      start: "tsx src/kernel.ts",
      agent: "tsx src/agent.ts",
    },
    dependencies: {
      "@pcc/spec": "workspace:*",
      "@pcc/kernel": "workspace:*",
      "@pcc/a2a": "workspace:*",
      "@pcc/agent-runtime": "workspace:*",
      "@pcc/agent-kernel": "workspace:*",
      "@pcc/contract-builder": "workspace:*",
      fastify: "^4.0.0",
    },
    devDependencies: {
      vitest: "^1.6.0",
      tsx: "^4.11.0",
    },
  }, null, 2);
}

function generateTsConfig(): string {
  return JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      declaration: true,
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      outDir: "dist",
      rootDir: "src",
    },
    include: ["src/**/*"],
  }, null, 2);
}

function machineCapabilityClass(config: OnboardConfig, adapter: AdapterManifest): string {
  const classes = [...new Set(config.capabilities
    .filter(cap => cap.adapterId === adapter.adapterId)
    .map(cap => cap.type))];
  if (classes.length === 0) {
    throw new Error(`Adapter "${adapter.adapterId}": add exactly one capability class for it`);
  }
  if (classes.length > 1) {
    throw new Error(`Adapter "${adapter.adapterId}" has several capability classes: ${classes.join(", ")}; add exactly one capability class for it`);
  }
  return classes[0];
}

function generateAdapter(adapter: AdapterManifest, config: OnboardConfig): string {
  if (adapter.adapterType === "sensor") {
    return generateSensorAdapterCode(adapter, config.kernel.kernelId);
  }
  if (adapter.adapterType === "camera") {
    return generateCameraAdapterCode(adapter, config.kernel.kernelId);
  }
  return generateHttpMachineAdapter(adapter, config.kernel.kernelId, machineCapabilityClass(config, adapter));
}

function generateHttpMachineAdapter(adapter: AdapterManifest, kernelId: string, capabilityClass: string): string {
  const legacy = capabilityClass === "fdm";
  const statusEndpoint = adapter.endpoints?.find(e => e.purpose === "status");
  const startEndpoint = adapter.endpoints?.find(e => e.purpose === "start");
  const stopEndpoint = adapter.endpoints?.find(e => e.purpose === "stop");
  const progressEndpoint = adapter.endpoints?.find(e => e.purpose === "progress");
  const loadEndpoint = adapter.endpoints?.find(e => e.purpose === "load_program");

  return `/**
 * ${commentText(adapter.className)} — PCC adapter for ${commentText(adapter.adapterId)}
 * Protocol: ${commentText(adapter.protocol)}
 * Generated by @pcc/onboard-kit scaffolder
 */

import type { EvidenceEvent, EvidenceSource } from "@pcc/spec";

type MachineStatus = "idle" | "busy" | "error" | "offline" | "maintenance";

interface MachineCommand {
  type: "${legacy ? "load_gcode" : "prepare"}" | "start" | "pause" | "resume" | "stop" | "status";
  payload?: Record<string, unknown>;
}

interface MachineCommandResult {
  success: boolean;
  message?: string;
  data?: Record<string, unknown>;
}

export interface ${adapter.className}Config {
  /** Base URL of the device API */
  baseUrl: string;
  /** API key or auth token */
  apiKey?: string;
  /** Poll interval in ms (default ${adapter.pollIntervalMs ?? 2000}) */
  pollIntervalMs?: number;
  /** Use mock mode (no real HTTP calls) */
  mockMode?: boolean;
}

export class ${adapter.className} {
  readonly id: string;
  readonly type = ${JSON.stringify(capabilityClass)} as const;
  // The complete list of the commands this adapter implements.
  readonly accepts = ["${legacy ? "load_gcode" : "prepare"}", "start", "stop", "status"] as const;
  readonly source: EvidenceSource;

  private config: ${adapter.className}Config;
  private listeners: Array<(event: Omit<EvidenceEvent, "id" | "hash">) => void> = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastProgress = 0;
${legacy ? "" : `  private staged: { jobId: string; deviceJobId: string; inputData: Uint8Array } | null = null;
  private stagedCount = 0;
`}  private endPolling: (() => void) | null = null;

  constructor(id: string, config: ${adapter.className}Config) {
    this.id = id;
    this.config = config;
    this.source = {
      deviceId: id,
      deviceType: ${lit(adapter.deviceType)},
      kernelId: ${lit(kernelId)},
      firmwareVersion: ${lit(adapter.firmwareVersion)},
      ...(config.mockMode ? { simulated: true } : {}),
    };
  }

  async getStatus(): Promise<MachineStatus> {
    if (this.config.mockMode) return "idle";

    try {
      const res = await this.apiGet(${lit(statusEndpoint?.path ?? "/api/status")});
      // TODO: Map your device's status field to PCC status
      // Example: return res.state === "running" ? "busy" : "idle";
      return "idle";
    } catch {
      return "offline";
    }
  }

  async getProgress(): Promise<number> {
    if (this.config.mockMode) return 0;

    try {
      const res = await this.apiGet(${lit(progressEndpoint?.path ?? "/api/progress")});
      // TODO: Extract progress (0-100) from your device's response
      // Example: return res.percentComplete ?? 0;
      return 0;
    } catch {
      return 0;
    }
  }

  execute(command: MachineCommand): Promise<MachineCommandResult> {
    // A command in flight can still emit (after its request returns).
    return this.track(this.runCommand(command));
  }

  private async runCommand(command: MachineCommand): Promise<MachineCommandResult> {
    switch (command.type) {
      ${legacy ? `case "load_gcode": {
        ${loadEndpoint
    ? `await this.apiPost(${lit(loadEndpoint.path)}, { filename: command.payload?.filename });`
    : '// TODO: Upload program to your device\n        // await this.apiPost("/api/programs/upload", { file: command.payload?.filename });'}

        this.emit({
          type: "gcode_received",
          timestamp: new Date().toISOString(),
          source: this.source,
          payload: { gcodeHash: command.payload?.gcodeHash },
        });
        return { success: true, message: "Program loaded" };
      }` : `case "prepare": {
        // NON-ACTUATING: stage and validate only; no motion, heat, dispense or other device-state change.
        const inputData = command.payload?.inputData;
        if (inputData === undefined) return { success: false, message: "prepare: no input data" };
        const jobId = command.payload?.jobId;
        const inputHash = command.payload?.inputHash;
        if (typeof jobId !== "string" || jobId.length === 0 ||
            typeof inputHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(inputHash)) {
          return { success: false };
        }
        if (!(inputData instanceof Uint8Array)) return { success: false };
        // Forward exactly the bytes the kernel hashed as base64.
        // Adapt this staging call to your device's real upload API without actuating.
        let deviceJobId: string;
        if (this.config.mockMode) {
          deviceJobId = \`mock-\${++this.stagedCount}\`;
        } else {
          ${loadEndpoint
    ? `const response = await this.apiPost(${lit(loadEndpoint.path)}, { jobId, inputHash,
            inputBase64: Buffer.from(inputData).toString("base64") }); // Staging only.
          const staged = await response.json();
          if (typeof staged.deviceJobId !== "string" || staged.deviceJobId.length === 0) return { success: false };
          deviceJobId = staged.deviceJobId;`
    : '// TODO: Stage the input through your device API without actuating.\n          return { success: false, message: "prepare: staging is not implemented for this device" };'}
        }
        this.staged = { jobId, deviceJobId, inputData: inputData.slice() };
        // The kernel records method_loaded from this ack; never emit method_loaded.
        return { success: true, data: { jobId, inputHash, deviceJobId } };
      }`}

      case "start": {
        ${legacy ? "" : `if (!this.staged || command.payload?.jobId !== this.staged.jobId) return { success: false };
        const { deviceJobId } = this.staged;
        if (!this.config.mockMode) {`}
        ${legacy ? "" : "  "}${startEndpoint
    ? `await this.apiPost(${lit(startEndpoint.path)}, ${legacy ? "{}" : "{ deviceJobId }"});`
    : `// TODO: Start your device\n        ${legacy ? "" : "  "}// await this.apiPost("/api/job/start", ${legacy ? "{}" : "{ deviceJobId }"});`}
        ${legacy ? "" : "}"}

        this.emit({
          type: "execution_started",
          timestamp: new Date().toISOString(),
          source: this.source,
          payload: ${legacy ? "{}" : "{ deviceJobId: this.staged.deviceJobId }"},
        });
        this.startPolling();
        return { success: true, message: "Started" };
      }

      case "stop": {
        ${legacy ? "" : "if (!this.config.mockMode) {"}
        ${legacy ? "" : "  "}${stopEndpoint
    ? `await this.apiPost(${lit(stopEndpoint.path)}, {});`
    : `// TODO: Stop your device\n        ${legacy ? "" : "  "}// await this.apiPost("/api/job/stop", {});`}
        ${legacy ? "" : "}"}
        this.stopPolling();
        return { success: true, message: "Stopped" };
      }

      case "status": {
        const status = await this.getStatus();
        const progress = await this.getProgress();
        return { success: true, data: { status, progress } };
      }

      default:
        return { success: false, message: \`Unknown command: \${command.type}\` };
    }
  }

  onEvidence(callback: (event: Omit<EvidenceEvent, "id" | "hash">) => void): void {
    this.listeners.push(callback);
  }

  async dispose(): Promise<void> {
    this.stopPolling();
    this.listeners = [];
  }

  // ── Evidence handshake ──────────────────────────────────────────
  // REQUIRED by the PCC kernel (the JobRunner refuses an adapter without it):
  // quiesceEvidence() resolves once every evidence event of the work this adapter
  // was given has been emitted, and never while that work can still emit; called
  // again with no new work, it resolves at once. The kernel keeps the device from
  // the next job until it resolves. Count each thing that can still emit with
  // begin()/track(), and end it only after its last emission.
  private outstanding = 0;
  private whenIdle: Array<() => void> = [];

  quiesceEvidence(): Promise<void> {
    if (this.outstanding === 0) return Promise.resolve();
    return new Promise((resolve) => this.whenIdle.push(resolve));
  }

  private begin(): () => void {
    this.outstanding++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.outstanding === 0) for (const resolve of this.whenIdle.splice(0)) resolve();
    };
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const end = this.begin();
    work.then(end, end);
    return work;
  }

  // ── HTTP helpers ────────────────────────────────────────────────

  private async apiGet(path: string): Promise<Record<string, any>> {
    const headers: Record<string, string> = {};
    if (this.config.apiKey) headers["X-Api-Key"] = this.config.apiKey;

    const res = await fetch(\`\${this.config.baseUrl}\${path}\`, { headers });
    if (!res.ok) throw new Error(\`GET \${path}: \${res.status}\`);
    return res.json();
  }

  private async apiPost(path: string, body: Record<string, unknown>): Promise<${legacy ? "void" : "Response"}> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey) headers["X-Api-Key"] = this.config.apiKey;

    const res = await fetch(\`\${this.config.baseUrl}\${path}\`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(\`POST \${path}: \${res.status}\`);
    ${legacy ? "" : "return res;"}
  }

  // ── Polling ─────────────────────────────────────────────────────

  // The loop is outstanding work until it reports how the job ended and stops.
  // This poll loop relies on the kernel serializing jobs per device.
  private startPolling(): void {
    this.stopPolling();
    this.endPolling = this.begin();
    this.pollTimer = setInterval(() => {
      void this.track(this.poll());
    }, this.config.pollIntervalMs ?? ${adapter.pollIntervalMs ?? 2000});
  }

  private async poll(): Promise<void> {
    try {
      const progress = await this.getProgress();
      if (Math.floor(progress / 25) > Math.floor(this.lastProgress / 25)) {
        this.emit({
          type: "execution_progress",
          timestamp: new Date().toISOString(),
          source: this.source,
          payload: { ${legacy ? "" : "deviceJobId: this.staged!.deviceJobId, "}progress },
        });
      }
      if (this.lastProgress < 100 && progress >= 100) {
        this.emit({
          type: "execution_completed",
          timestamp: new Date().toISOString(),
          source: this.source,
          payload: { ${legacy ? "" : "deviceJobId: this.staged!.deviceJobId, "}progress: 100 },
        });
        this.stopPolling();
      }
      // TODO: report your device's failure and cancel states too (emit execution_failed${legacy ? "" : " with payload.deviceJobId = this.staged!.deviceJobId"},
      // then stopPolling()). A loop that never ends keeps quiesceEvidence() pending, and
      // the kernel keeps the device from every later job.
      this.lastProgress = progress;
    } catch {}
  }

  private stopPolling(): void {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.endPolling?.();
    this.endPolling = null;
  }

  private emit(event: Omit<EvidenceEvent, "id" | "hash">): void {
    for (const listener of this.listeners) listener(event);
  }
}
`;
}

function generateSensorAdapterCode(adapter: AdapterManifest, kernelId: string): string {
  return `/**
 * ${commentText(adapter.className)} — PCC sensor adapter for ${commentText(adapter.adapterId)}
 * Generated by @pcc/onboard-kit scaffolder
 */

import type { EvidenceEvent, EvidenceSource } from "@pcc/spec";

export interface ${adapter.className}Config {
  readingUrl: string;
  apiKey?: string;
  sampleIntervalMs?: number;
  mockMode?: boolean;
}

export class ${adapter.className} {
  readonly id: string;
  readonly type = "power_monitor" as const;
  readonly source: EvidenceSource;

  private config: ${adapter.className}Config;
  private listeners: Array<(event: Omit<EvidenceEvent, "id" | "hash">) => void> = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  // The recording running now. A read keeps the recording it was started for, and a read
  // of a recording that was replaced is dropped: its value belongs to neither job.
  private current: { jobId: string; samples: Array<{ timestamp: string; value: number }> } | null = null;
  private endRecording: (() => void) | null = null;

  constructor(id: string, config: ${adapter.className}Config) {
    this.id = id;
    this.config = config;
    this.source = {
      deviceId: id,
      deviceType: ${lit(adapter.deviceType)},
      kernelId: ${lit(kernelId)},
      firmwareVersion: ${lit(adapter.firmwareVersion)},
    };
  }

  // The recording is outstanding work from here until stopRecording; each read in flight too.
  async startRecording(jobId: string): Promise<void> {
    this.stopSampling();
    const recording = { jobId, samples: [] as Array<{ timestamp: string; value: number }> };
    this.current = recording;
    this.endRecording = this.begin();
    this.pollTimer = setInterval(() => {
      void this.track(this.sample(recording));
    }, this.config.sampleIntervalMs ?? 1000);
  }

  private async sample(recording: { jobId: string; samples: Array<{ timestamp: string; value: number }> }): Promise<void> {
    try {
      // TODO: Read from your sensor's API
      const value = this.config.mockMode
        ? Math.random() * 500 + 100
        : await this.readSensor();
      if (this.current !== recording) return; // replaced while this read was in flight
      recording.samples.push({ timestamp: new Date().toISOString(), value });
    } catch {}
  }

  private stopSampling(): void {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.endRecording?.();
    this.endRecording = null;
  }

  async stopRecording(): Promise<Omit<EvidenceEvent, "id" | "hash">> {
    this.stopSampling();
    const samples = this.current?.samples ?? [];
    const values = samples.map(s => s.value);
    return {
      type: "sensor_data_summary",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: {
        sampleCount: values.length,
        statistics: values.length > 0 ? {
          min: Math.min(...values),
          max: Math.max(...values),
          mean: values.reduce((a, b) => a + b, 0) / values.length,
        } : {},
        samples,
      },
    };
  }

  async getCurrentReading(): Promise<Record<string, unknown>> {
    const value = this.config.mockMode ? Math.random() * 500 : await this.readSensor();
    return { value, timestamp: new Date().toISOString() };
  }

  onEvidence(callback: (event: Omit<EvidenceEvent, "id" | "hash">) => void): void {
    this.listeners.push(callback);
  }

  async dispose(): Promise<void> {
    this.stopSampling();
    this.listeners = [];
  }

  // ── Evidence handshake ──────────────────────────────────────────
  // REQUIRED by the PCC kernel (the JobRunner refuses an adapter without it):
  // quiesceEvidence() resolves once every evidence event of the work this adapter
  // was given has been emitted, and never while that work can still emit; called
  // again with no new work, it resolves at once. The kernel keeps the device from
  // the next job until it resolves. Count each thing that can still emit with
  // begin()/track(), and end it only after its last emission.
  private outstanding = 0;
  private whenIdle: Array<() => void> = [];

  quiesceEvidence(): Promise<void> {
    if (this.outstanding === 0) return Promise.resolve();
    return new Promise((resolve) => this.whenIdle.push(resolve));
  }

  private begin(): () => void {
    this.outstanding++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.outstanding === 0) for (const resolve of this.whenIdle.splice(0)) resolve();
    };
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const end = this.begin();
    work.then(end, end);
    return work;
  }

  private async readSensor(): Promise<number> {
    const res = await fetch(this.config.readingUrl);
    const data = await res.json();
    // TODO: Extract value from your sensor's response
    return Number(data.value ?? data.watts ?? 0);
  }

  private emit(event: Omit<EvidenceEvent, "id" | "hash">): void {
    for (const listener of this.listeners) listener(event);
  }
}
`;
}

function generateCameraAdapterCode(adapter: AdapterManifest, kernelId: string): string {
  return `/**
 * ${commentText(adapter.className)} — PCC camera adapter for ${commentText(adapter.adapterId)}
 * Generated by @pcc/onboard-kit scaffolder
 */

import type { EvidenceEvent, EvidenceSource } from "@pcc/spec";

export interface ${adapter.className}Config {
  captureUrl: string;
  inspectUrl?: string;
  apiKey?: string;
  mockMode?: boolean;
}

export class ${adapter.className} {
  readonly id: string;
  readonly source: EvidenceSource;

  private config: ${adapter.className}Config;
  private listeners: Array<(event: Omit<EvidenceEvent, "id" | "hash">) => void> = [];

  constructor(id: string, config: ${adapter.className}Config) {
    this.id = id;
    this.config = config;
    this.source = {
      deviceId: id,
      deviceType: "camera",
      kernelId: ${lit(kernelId)},
      firmwareVersion: ${lit(adapter.firmwareVersion)},
    };
  }

  // A capture or inspection in flight can still emit.
  captureSnapshot(): Promise<{ imageHash: string; storageRef: string }> {
    return this.track(this.capture());
  }

  runInspection(referenceHash?: string): Promise<{ passed: boolean; confidence: number; findings: string[]; imageHash: string }> {
    return this.track(this.inspect(referenceHash));
  }

  private async capture(): Promise<{ imageHash: string; storageRef: string }> {
    if (this.config.mockMode) {
      const hash = \`mock_\${Date.now()}\`;
      this.emit({ type: "camera_snapshot", timestamp: new Date().toISOString(), source: this.source, payload: { imageHash: hash } });
      return { imageHash: hash, storageRef: \`mock://\${hash}\` };
    }
    // TODO: Call your camera's capture endpoint
    const res = await fetch(this.config.captureUrl, { method: "POST" });
    const data = await res.json();
    const imageHash = String(data.hash ?? data.imageHash ?? "");
    this.emit({ type: "camera_snapshot", timestamp: new Date().toISOString(), source: this.source, payload: { imageHash } });
    return { imageHash, storageRef: data.url ?? "" };
  }

  private async inspect(referenceHash?: string): Promise<{ passed: boolean; confidence: number; findings: string[]; imageHash: string }> {
    const snap = await this.captureSnapshot();
    if (this.config.mockMode) {
      const passed = Math.random() > 0.05;
      this.emit({ type: "cv_inspection_result", timestamp: new Date().toISOString(), source: this.source, payload: { passed, confidence: passed ? 0.95 : 0.3, findings: passed ? [] : ["defect"] } });
      return { passed, confidence: passed ? 0.95 : 0.3, findings: passed ? [] : ["defect"], imageHash: snap.imageHash };
    }
    // TODO: Call your inspection endpoint
    return { passed: true, confidence: 1.0, findings: [], imageHash: snap.imageHash };
  }

  onEvidence(callback: (event: Omit<EvidenceEvent, "id" | "hash">) => void): void {
    this.listeners.push(callback);
  }

  async dispose(): Promise<void> { this.listeners = []; }

  // ── Evidence handshake ──────────────────────────────────────────
  // REQUIRED by the PCC kernel (the JobRunner refuses an adapter without it):
  // quiesceEvidence() resolves once every evidence event of the work this adapter
  // was given has been emitted, and never while that work can still emit; called
  // again with no new work, it resolves at once. The kernel keeps the device from
  // the next job until it resolves. Count each thing that can still emit with
  // begin()/track(), and end it only after its last emission.
  private outstanding = 0;
  private whenIdle: Array<() => void> = [];

  quiesceEvidence(): Promise<void> {
    if (this.outstanding === 0) return Promise.resolve();
    return new Promise((resolve) => this.whenIdle.push(resolve));
  }

  private begin(): () => void {
    this.outstanding++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.outstanding === 0) for (const resolve of this.whenIdle.splice(0)) resolve();
    };
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const end = this.begin();
    work.then(end, end);
    return work;
  }

  private emit(event: Omit<EvidenceEvent, "id" | "hash">): void {
    for (const listener of this.listeners) listener(event);
  }
}
`;
}

function generateCapabilities(config: OnboardConfig): string {
  const caps = config.capabilities.map(cap => `  {
    id: ids.capability(),
    kernelId: ${lit(config.kernel.kernelId)},
    type: ${lit(cap.type)},
    name: ${lit(cap.name)},
    description: ${cap.description ? lit(cap.description) : "undefined"},
    materials: ${JSON.stringify(cap.materials)},
    tolerances: ${JSON.stringify(cap.tolerances ?? {})},
${cap.workEnvelope ? `    envelope: ${JSON.stringify({ x: cap.workEnvelope.x, y: cap.workEnvelope.y, z: cap.workEnvelope.z, unit: cap.workEnvelope.unit === "inch" ? "in" : cap.workEnvelope.unit })},\n` : ""}    assuranceTiers: ${JSON.stringify(cap.assuranceTiers)},
    pricing: ${JSON.stringify(cap.pricing)},
    // Every day, 00:00-23:59 UTC. Change this schedule to your own hours.
    availability: ${JSON.stringify({ timezone: "UTC", windows: {
      0: [{ start: "00:00", end: "23:59" }],
      1: [{ start: "00:00", end: "23:59" }],
      2: [{ start: "00:00", end: "23:59" }],
      3: [{ start: "00:00", end: "23:59" }],
      4: [{ start: "00:00", end: "23:59" }],
      5: [{ start: "00:00", end: "23:59" }],
      6: [{ start: "00:00", end: "23:59" }],
    } })},
    location: ${JSON.stringify(config.kernel.location)},
    queueDepth: 0,
  }`).join(",\n");

  return `import type { Capability } from "@pcc/spec";
import { ids } from "@pcc/spec";

export const capabilities: Capability[] = [
${caps}
];
`;
}

function generateAdapterImports(config: OnboardConfig): string {
  return config.adapters.map(a =>
    `import { ${a.className} } from ${lit(`./adapters/${toKebabCase(a.className)}.js`)};`
  ).join("\n");
}

// Drops URL userinfo through the last @ before a path, query or fragment.
function stripUrlUserinfo(value: unknown): string {
  return String(value).replace(/^((?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/)?[^\/?#]*@/, "$1");
}

function generateAdapterInstances(config: OnboardConfig): string {
  return config.adapters.map(a => {
    if (a.adapterType === "machine") {
      return `const ${toCamelCase(a.adapterId)} = new ${a.className}(${lit(a.adapterId)}, {
  baseUrl: process.env.${toEnvVar(a.adapterId)}_URL ?? ${lit(stripUrlUserinfo(a.connectionString))},
  apiKey: process.env.${toEnvVar(a.adapterId)}_API_KEY,
  mockMode: process.env.MOCK_MODE === "true",
});`;
    }
    if (a.adapterType === "sensor") {
      return `const ${toCamelCase(a.adapterId)} = new ${a.className}(${lit(a.adapterId)}, {
  readingUrl: process.env.${toEnvVar(a.adapterId)}_URL ?? ${lit(stripUrlUserinfo(a.connectionString))},
  mockMode: process.env.MOCK_MODE === "true",
});`;
    }
    return `const ${toCamelCase(a.adapterId)} = new ${a.className}(${lit(a.adapterId)}, {
  captureUrl: process.env.${toEnvVar(a.adapterId)}_URL ?? ${lit(stripUrlUserinfo(a.connectionString))},
  mockMode: process.env.MOCK_MODE === "true",
});`;
  }).join("\n\n");
}

function selectAdapters(config: OnboardConfig) {
  const machineAdapter = config.adapters.find(a => a.adapterType === "machine");
  const sensorAdapters = config.adapters.filter(a => a.adapterType === "sensor");
  const cameraAdapter = config.adapters.find(a => a.adapterType === "camera");
  return { machineAdapter, sensorAdapters, cameraAdapter };
}

function generateKernelEntryPoint(config: OnboardConfig): string {
  const adapterImports = generateAdapterImports(config);
  const adapterInits = generateAdapterInstances(config);

  const jobGuidance = config.adapters.filter(a => a.adapterType === "machine").map(a =>
    machineCapabilityClass(config, a) === "fdm"
      ? `// ${commentText(a.adapterId)}: run({ jobId, stepId, gcodeHash, assuranceTier }).`
      : `// ${commentText(a.adapterId)}: run({ jobId, stepId, inputHash, inputData, assuranceTier, tierLadder }), with tierLadder from compileTierLadder(<your capability's CSD>).`
  ).join("\n");
  const { machineAdapter, sensorAdapters, cameraAdapter } = selectAdapters(config);

  return `/**
 * Shop Kernel entry point for ${commentText(config.kernel.name)}
 * Generated by @pcc/onboard-kit scaffolder
 *
 * Start with: npx tsx src/kernel.ts
 * Environment: MOCK_MODE=true for testing without real hardware
 */

import { EvidenceEmitter, JobRunner } from "@pcc/kernel";
import { CERTIFIED_COMMANDS, createLocalStop, createRunGate, initSafetyGateway } from "@pcc/kernel";
import { capabilities } from "./capabilities.js";
${adapterImports}

const KERNEL_ID = ${lit(config.kernel.kernelId)};

// ── Initialize adapters ───────────────────────────────────────────

${adapterInits}

// ── Initialize evidence pipeline ──────────────────────────────────

const evidenceEmitter = new EvidenceEmitter(KERNEL_ID);

evidenceEmitter.onBundle((bundle) => {
  console.log(\`[EVIDENCE] Bundle finalized: \${bundle.id}\`);
  console.log(\`  Hash: \${bundle.bundleHash}\`);
  console.log(\`  Events: \${bundle.events.length}\`);
});

// ── Initialize job runner ─────────────────────────────────────────

const runStop = createLocalStop();
const runGate = createRunGate({ safety: initSafetyGateway(), stop: runStop.read, certified: CERTIFIED_COMMANDS });
// Before each run, mint its grant with acceptRun({ jobId, machineId, inputHash, requester, ttlMs }), using the machine adapter's id and the run's program hash, and pass it to run as grant.
${jobGuidance}
const jobRunner = new JobRunner(
  ${machineAdapter ? toCamelCase(machineAdapter.adapterId) : "null /* TODO: add machine adapter */"},
  [${sensorAdapters.map(a => toCamelCase(a.adapterId)).join(", ")}],
  ${cameraAdapter ? toCamelCase(cameraAdapter.adapterId) : "null"},
  evidenceEmitter,
  { gate: runGate },
);

// ── Kernel ready ──────────────────────────────────────────────────

console.log(\`[KERNEL] \${KERNEL_ID} initialized\`);
console.log(\`  Capabilities: \${capabilities.map(c => c.type).join(", ")}\`);
console.log(\`  Mock mode: \${process.env.MOCK_MODE === "true"}\`);

export { KERNEL_ID, capabilities, jobRunner, evidenceEmitter };
export { runStop };
`;
}

function generateAgentEntryPoint(config: OnboardConfig): string {
  const adapterImports = generateAdapterImports(config);
  const adapterInits = generateAdapterInstances(config);
  const { machineAdapter, sensorAdapters, cameraAdapter } = selectAdapters(config);
  const adapterParts = [
    ...(machineAdapter ? [`machine: ${toCamelCase(machineAdapter.adapterId)}`] : []),
    ...(sensorAdapters.length ? [`sensors: [${sensorAdapters.map(a => toCamelCase(a.adapterId)).join(", ")}]`] : []),
    ...(cameraAdapter ? [`camera: ${toCamelCase(cameraAdapter.adapterId)}`] : []),
  ];
  const adapterConfig = [
    ...(machineAdapter ? [] : ["  mockPrintDuration: 3000,  // Fast mock for testing"]),
    ...(adapterParts.length ? [
      "  // MOCK_MODE=true passes no generated adapter, so every slot runs a PCC mock.",
      `  ...(process.env.MOCK_MODE === "true" ? {} : { adapters: { ${adapterParts.join(", ")} } }),`,
    ] : []),
  ].join("\n");
  const label = (a: AdapterManifest) => `${a.className} (${a.adapterId})`;
  const machineNote = machineAdapter && machineCapabilityClass(config, machineAdapter) !== "fdm"
    ? "; its jobs are refused until KernelAgent passes inputHash, inputData and tierLadder"
    : "";
  const banner = (slot: string, labels?: string) => labels
    ? `console.log(process.env.MOCK_MODE === "true"
  ? ${lit(`  ${slot}: PCC mock (MOCK_MODE=true)`)}
  : ${lit(`  ${slot}: ${labels}`)});`
    : `console.log(${lit(`  ${slot}: PCC mock (no ${slot === "Sensors" ? "sensor" : slot.toLowerCase()} adapter in config)`)});`;
  return `/**
 * Kernel Agent entry point for ${commentText(config.kernel.name)}
 * Generated by @pcc/onboard-kit scaffolder
 *
 * Start with: npx tsx src/agent.ts
 * This connects your kernel to the PCC A2A network.
 */

import { MessageBus } from "@pcc/a2a";
import { KernelAgent } from "@pcc/agent-kernel";
import { capabilities } from "./capabilities.js";
${config.profiles?.length ? 'import { profiles } from "./profiles.js";\n' : ""}${adapterImports ? `${adapterImports}\n` : ""}

const KERNEL_ID = ${lit(config.kernel.kernelId)};
const GATEWAY_URL = process.env.GATEWAY_URL ?? ${lit(stripUrlUserinfo(config.kernel.gatewayUrl))};

${adapterInits ? `// ── Initialize adapters ───────────────────────────────────────────

${adapterInits}

` : ""}// ── Create message bus ────────────────────────────────────────────

const bus = new MessageBus();

// ── Create kernel agent ───────────────────────────────────────────

const kernelAgent = new KernelAgent(bus, {
  kernelId: KERNEL_ID,
  name: ${lit(config.kernel.name)},
  location: ${JSON.stringify(config.kernel.location)},
  capabilities,
${adapterConfig}
  ${config.profiles?.length ? "machineProfiles: profiles," : "// machineProfiles: [],  // Add machine profiles for contract builder"}
  gatewayUrl: GATEWAY_URL,
});

// ── Start ─────────────────────────────────────────────────────────

kernelAgent.start();

console.log(\`[AGENT] Kernel agent started: \${kernelAgent.id}\`);
console.log(\`  Kernel: \${KERNEL_ID}\`);
console.log(\`  Capabilities: \${capabilities.map(c => c.type).join(", ")}\`);
console.log(\`  Gateway: \${GATEWAY_URL}\`);
console.log(\`  Wallet: \${kernelAgent.wallet?.address ?? "not configured"}\`);
${banner("Machine", machineAdapter ? label(machineAdapter) + machineNote : undefined)}
${banner("Sensors", sensorAdapters.length ? sensorAdapters.map(label).join(", ") : undefined)}
${banner("Camera", cameraAdapter ? label(cameraAdapter) : undefined)}
console.log(\`  Mock mode: \${process.env.MOCK_MODE === "true"}\`);
console.log("");
console.log("Waiting for jobs from the PCC network...");

// ── Graceful shutdown ─────────────────────────────────────────────

process.on("SIGINT", () => {
  console.log("\\n[AGENT] Shutting down...");
  kernelAgent.stop();
  process.exit(0);
});

export { kernelAgent, bus };
`;
}

function generateEnvTemplate(config: OnboardConfig): string {
  const lines = [
    `# ${commentText(config.kernel.name)} — Environment Variables`,
    `# Copy to .env and fill in real values`,
    "",
    "# Kernel wallet (for signing messages + receiving payment)",
    `${config.kernel.walletPrivateKeyEnvVar}=0x_YOUR_PRIVATE_KEY_HERE`,
    "",
    "# PCC Gateway URL",
    `GATEWAY_URL=${stripUrlUserinfo(config.kernel.gatewayUrl)}`,
    "",
    "# Set to true for testing without real hardware",
    "MOCK_MODE=true",
    "",
    "# Device connections",
  ];

  for (const adapter of config.adapters) {
    lines.push(`${toEnvVar(adapter.adapterId)}_URL=${stripUrlUserinfo(adapter.connectionString)}`);
    if (adapter.endpoints?.some(e => e.auth)) {
      lines.push(`${toEnvVar(adapter.adapterId)}_API_KEY=your_api_key_here`);
    }
  }

  return lines.join("\n") + "\n";
}

function generateProfiles(config: OnboardConfig): string {
  const profileDefs = (config.profiles ?? []).map(p => `  {
    id: ${lit(p.profileId)},
    capabilityType: ${lit(p.capabilityType)},
    machineName: ${lit(p.profileName)},
    kernelId: ${lit(config.kernel.kernelId)},
    paramOverrides: ${JSON.stringify(p.paramOverrides ?? [], null, 4)},
    pricingOverrides: ${JSON.stringify(p.pricingOverrides ?? {}, null, 4)},
  }`).join(",\n");

  return `import type { MachineProfile } from "@pcc/spec";

export const profiles: MachineProfile[] = [
${profileDefs}
];
`;
}

function generateTests(config: OnboardConfig): string {
  const testCases = config.adapters.map(a => `
  describe(${lit(a.className)}, () => {
    it("should create adapter in mock mode", () => {
      const adapter = new ${a.className}(${lit(`test-${a.adapterId}`)}, {
        ${a.adapterType === "machine" ? 'baseUrl: "http://mock:8080"' :
    a.adapterType === "sensor" ? 'readingUrl: "http://mock:9090/reading"' :
      'captureUrl: "http://mock:8000/capture"'},
        mockMode: true,
      });
      expect(adapter.id).toBe(${lit(`test-${a.adapterId}`)});
    });

    ${a.adapterType === "machine" ? machineCapabilityClass(config, a) === "fdm" ? `it("should emit evidence on execute", async () => {
      const adapter = new ${a.className}(${lit(`test-${a.adapterId}`)}, {
        baseUrl: "http://mock:8080",
        mockMode: true,
      });
      const events: any[] = [];
      adapter.onEvidence((e) => events.push(e));
      await adapter.execute({ type: "load_gcode", payload: { filename: "test.nc" } });
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].type).toBe("gcode_received");
    });` : `it("should stage input without actuating and bind execution to the staged job", async () => {
      const adapter = new ${a.className}(${lit(`test-${a.adapterId}`)}, {
        baseUrl: "http://mock:8080",
        mockMode: true,
      });
      const events: any[] = [];
      adapter.onEvidence((e) => events.push(e));
      expect(adapter.accepts).toEqual(["prepare", "start", "stop", "status"]);
      expect((await adapter.execute({ type: "start", payload: { jobId: "test-job" } })).success).toBe(false);
      expect(events).toEqual([]);
      const jobId = "test-job";
      const inputHash = "sha256:" + "ab".repeat(32);
      const inputData = new TextEncoder().encode("test method");
      const ack = await adapter.execute({ type: "prepare", payload: { jobId, inputHash, inputData } });
      expect(ack.success).toBe(true);
      expect(ack.data).toEqual({ jobId, inputHash, deviceJobId: expect.any(String) });
      expect((ack.data?.deviceJobId as string).length).toBeGreaterThan(0);
      expect(events).toEqual([]);
      expect((await adapter.execute({ type: "start", payload: { jobId } })).success).toBe(true);
      expect(events[0]).toMatchObject({ type: "execution_started", payload: { deviceJobId: ack.data?.deviceJobId } });
      events.length = 0;
      expect((await adapter.execute({ type: "pause", payload: { jobId } })).success).toBe(false);
      expect(events).toEqual([]);
      await adapter.dispose();
    });` : ""}
  });`).join("\n");

  const imports = config.adapters.map(a =>
    `import { ${a.className} } from ${lit(`../adapters/${toKebabCase(a.className)}.js`)};`
  ).join("\n");

  return `import { describe, it, expect } from "vitest";
${imports}

${testCases}
`;
}
