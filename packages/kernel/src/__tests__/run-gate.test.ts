import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { compileTierLadder, type CSD } from "@pcc/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobRunner, EvidenceEmitter, SafetyGateway, createRunGate, createLocalStop, CERTIFIED_COMMANDS, narrowCertified, acceptRun, RUN_GRANT_TTL_MS, isRunGate, RunGate, type MachineAdapter, type MachineCommand, type MachineCommandResult, type StopReader, type RunGrant, type JobConfig } from "../index.js";
import { testGrant } from "./helpers/run-gate.js";

const HASH = `sha256:${"ab".repeat(32)}` as const;
const OTHER = `sha256:${"cd".repeat(32)}` as const;
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const hash = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as const;
function fake(type = "fdm") {
  const calls: MachineCommand[] = [];
  const listeners: Array<Parameters<MachineAdapter["onEvidence"]>[0]> = [];
  const machine: MachineAdapter = {
    id: "gate-machine", type, source: { deviceId: "gate-machine", deviceType: "controller", kernelId: "gate-kernel" },
    async execute(cmd) {
      calls.push(cmd); const result = await handle(cmd);
      if (cmd.type === "start" && result.success) for (const listener of listeners) listener({ type: "execution_completed", timestamp: new Date().toISOString(), source: machine.source, payload: {} });
      return result;
    },
    async getStatus() { return "idle"; }, async getProgress() { return 100; },
    onEvidence: vi.fn(cb => { listeners.push(cb); }), quiesceEvidence: vi.fn(async () => {}), async dispose() {},
  };
  let handle: (cmd: MachineCommand) => Promise<MachineCommandResult> = async () => ({ success: true });
  return { machine, calls, setHandle: (fn: typeof handle) => { handle = fn; } };
}
function fixture(stop?: StopReader, certified = CERTIFIED_COMMANDS, type = "fdm") {
  const f = fake(type);
  const safety = new SafetyGateway();
  const localStop = createLocalStop();
  const gate = createRunGate({ safety, stop: stop ?? localStop.read, certified });
  const emitter = new EvidenceEmitter("gate-kernel");
  const register = vi.spyOn(emitter, "registerStep");
  const phase = vi.fn();
  const sensor = { id: "sensor", type: "power_monitor" as const, source: f.machine.source, startRecording: vi.fn(async () => {}), stopRecording: vi.fn(), getCurrentReading: vi.fn(), onEvidence: vi.fn(), quiesceEvidence: vi.fn(async () => {}), dispose: vi.fn() };
  const config: JobConfig = { jobId: "gate-job", stepId: "step", gcodeHash: HASH, assuranceTier: 0, onPhase: phase };
  const runner = new JobRunner(f.machine, [sensor], null, emitter, { gate });
  const run = (overrides: Partial<JobConfig> = {}) => runner.run({ ...config, grant: testGrant(f.machine, config.jobId, HASH), ...overrides });
  return { ...f, safety, localStop, gate, emitter, register, phase, sensor, config, runner, run };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
function holdStart(f: ReturnType<typeof fixture>) {
  const entered = deferred();
  const release = deferred();
  const original = f.safety.validateOnly.bind(f.safety);
  vi.spyOn(f.safety, "validateOnly").mockImplementation(async cmd => {
    const result = await original(cmd);
    if (cmd.type === "start") { entered.resolve(); await release.promise; }
    return result;
  });
  return { entered, release };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("run gate", () => {
  for (const [label, options] of [["C1a", undefined], ["C1b", { gate: { plan() {}, send() {}, complete() {} } }]] as const) {
    it(`${label} refuses without a minted gate before side effects`, async () => {
      const f = fixture();
      const runner = options === undefined
        ? new (JobRunner as unknown as new (...args: unknown[]) => JobRunner)(f.machine, [f.sensor], null, f.emitter)
        : new JobRunner(f.machine, [f.sensor], null, f.emitter, options as never);
      const result = await runner.run(f.config);
      expect(result).toMatchObject({ success: false, error: "refused: no_gate", refused: { reason: "no_gate" } });
      expect(f.calls).toEqual([]); expect(f.phase).not.toHaveBeenCalled(); expect(f.sensor.startRecording).not.toHaveBeenCalled();
      expect(f.register).not.toHaveBeenCalled(); expect(f.machine.onEvidence).not.toHaveBeenCalled();
    });
  }
  it("C2a reads the stop between load and start", async () => {
    const f = fixture(); f.setHandle(async () => { f.localStop.engage(); return { success: true }; });
    expect(await f.run()).toMatchObject({ refused: { reason: "stopped" } });
    expect(f.calls.map(c => c.type)).toEqual(["load_gcode"]);
  });
  it("C2b refuses an unavailable stop", async () => {
    const f = fixture(() => "unavailable");
    expect(await f.run()).toMatchObject({ refused: { reason: "stop_unavailable" } }); expect(f.calls).toEqual([]);
    expect(f.phase).not.toHaveBeenCalled(); expect(f.sensor.startRecording).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled(); expect(f.machine.onEvidence).not.toHaveBeenCalled();
  });
  it("C2c reads the stop after start admission waits", async () => {
    const f = fixture(); const h = holdStart(f); const pending = f.run();
    await h.entered.promise; f.localStop.engage(); h.release.resolve();
    expect(await pending).toMatchObject({ refused: { reason: "stopped" } }); expect(f.calls.map(c => c.type)).toEqual(["load_gcode"]);
  });
  it("C2d treats a throwing reader as unavailable", async () => {
    const f = fixture(() => { throw new Error("no reading"); });
    expect(await f.run()).toMatchObject({ refused: { reason: "stop_unavailable" } }); expect(f.calls).toEqual([]);
    expect(f.phase).not.toHaveBeenCalled(); expect(f.sensor.startRecording).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled(); expect(f.machine.onEvidence).not.toHaveBeenCalled();
  });
  it("C2e reads the breaker after start admission waits", async () => {
    const f = fixture(); const h = holdStart(f); const pending = f.run(); await h.entered.promise;
    for (let i = 0; i < 3; i++) f.safety.recordDeviceFailure(f.machine.id);
    h.release.resolve(); expect(await pending).toMatchObject({ refused: { reason: "circuit_open" } });
    expect(f.calls.map(c => c.type)).toEqual(["load_gcode"]);
  });
  it("C3a refuses a type without a row before sensors start", async () => {
    const f = fixture(undefined, CERTIFIED_COMMANDS, "unlisted");
    expect(await f.run({ assuranceTier: 1 })).toMatchObject({ refused: { reason: "not_certified" } });
    expect(f.calls).toEqual([]); expect(f.sensor.startRecording).not.toHaveBeenCalled();
  });
  it("C3b plans the complete command set before sending", async () => {
    const f = fixture(undefined, narrowCertified(CERTIFIED_COMMANDS, "fdm", ["start"]));
    expect(await f.run()).toMatchObject({ refused: { reason: "not_certified" } }); expect(f.calls).toEqual([]);
  });
  it("C3c refuses accepts outside the row", async () => {
    const f = fixture(); Object.assign(f.machine, { accepts: ["load_gcode", "start", "resume"] });
    const result = f.gate.plan(f.machine, { jobId: f.config.jobId, inputHash: HASH, types: ["load_gcode", "start"] }, testGrant(f.machine, f.config.jobId, HASH));
    expect(result).toEqual({ ok: false, reason: "not_certified" }); expect(f.calls).toEqual([]);
  });
  it("C4a requires a grant", async () => {
    const f = fixture(); expect(await f.run({ grant: undefined })).toMatchObject({ refused: { reason: "no_grant" } }); expect(f.calls).toEqual([]);
    expect(f.phase).not.toHaveBeenCalled(); expect(f.sensor.startRecording).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled(); expect(f.machine.onEvidence).not.toHaveBeenCalled();
  });
  for (const field of ["jobId", "machineId", "inputHash"] as const) {
    it(`C4b matches the grant's ${field}`, async () => {
      const f = fixture(); const input = { jobId: f.config.jobId, machineId: f.machine.id, inputHash: HASH, requester: "test", ttlMs: 60_000 };
      const grant = acceptRun({ ...input, [field]: field === "inputHash" ? OTHER : "another" });
      expect(await f.run({ grant })).toMatchObject({ refused: { reason: "grant_mismatch" } }); expect(f.calls).toEqual([]);
    });
  }
  it("C4c refuses a grant at expiry", async () => {
    vi.useFakeTimers(); const f = fixture(); const grant = testGrant(f.machine, f.config.jobId, HASH); vi.setSystemTime(Date.now() + 60_000);
    expect(await f.run({ grant })).toMatchObject({ refused: { reason: "grant_expired" } }); expect(f.calls).toEqual([]);
  });
  it("C4d requires a registered grant", async () => {
    const f = fixture(); const grant = { jobId: f.config.jobId, machineId: f.machine.id, inputHash: HASH } as unknown as RunGrant;
    expect(await f.run({ grant })).toMatchObject({ refused: { reason: "grant_not_minted" } }); expect(f.calls).toEqual([]);
  });
  it("C4e expires between load and start", async () => {
    vi.useFakeTimers(); const f = fixture(); f.setHandle(async () => { vi.setSystemTime(Date.now() + 60_000); return { success: true }; });
    expect(await f.run()).toMatchObject({ refused: { reason: "grant_expired" } }); expect(f.calls.map(c => c.type)).toEqual(["load_gcode"]);
  });
  it("C4f expires while start admission waits", async () => {
    vi.useFakeTimers(); const f = fixture(); const h = holdStart(f); const pending = f.run(); await h.entered.promise;
    vi.setSystemTime(Date.now() + 60_000); h.release.resolve();
    expect(await pending).toMatchObject({ refused: { reason: "grant_expired" } }); expect(f.calls.map(c => c.type)).toEqual(["load_gcode"]);
  });
  it("C4g bounds grant lifetimes and validates the hash", () => {
    expect(RUN_GRANT_TTL_MS).toBe(3_600_000);
    const input = { jobId: "j", machineId: "m", inputHash: HASH, requester: "test", ttlMs: 3_600_000 };
    const grant = acceptRun(input); expect(Object.isFrozen(grant)).toBe(true); expect(Reflect.ownKeys(grant)).toEqual([]);
    for (const ttlMs of [3_600_001, 0, 1.5]) expect(() => acceptRun({ ...input, ttlMs })).toThrow(TypeError);
    expect(() => acceptRun({ ...input, inputHash: "sha256:abc" })).toThrow(TypeError);
  });
  it("C4h consumes the grant while the machine holds start", async () => {
    const f = fixture(); const grant = testGrant(f.machine, f.config.jobId, HASH);
    const input = { jobId: f.config.jobId, inputHash: HASH, types: ["start"] as const };
    const plan = f.gate.plan(f.machine, input, grant);
    if (!plan.ok) throw new Error(plan.reason);
    const entered = deferred(); const release = deferred();
    f.setHandle(async () => { entered.resolve(); await release.promise; return { success: true }; });
    const command = { type: "start" as const, payload: { jobId: f.config.jobId, inputHash: HASH } };
    const pending = f.gate.send(f.machine, command, plan.run);
    await entered.promise;
    try {
      expect(await f.gate.send(f.machine, command, plan.run)).toEqual({ ok: false, reason: "grant_used" });
      expect(f.gate.plan(f.machine, input, grant)).toEqual({ ok: false, reason: "grant_used" });
      expect(f.calls).toEqual([command]);
    } finally { release.resolve(); }
    expect(await pending).toEqual({ ok: true, result: { success: true } });
  });
  it("C5b refuses prepare bytes that differ from the grant's hash", async () => {
    const f = fixture(); const inputHash = hash(new Uint8Array([1, 2, 3]));
    const plan = f.gate.plan(f.machine, { jobId: f.config.jobId, inputHash, types: ["prepare"] }, testGrant(f.machine, f.config.jobId, inputHash));
    if (!plan.ok) throw new Error(plan.reason);
    expect(await f.gate.send(f.machine, { type: "prepare", payload: { inputData: new Uint8Array([1, 2, 4]) } }, plan.run)).toEqual({ ok: false, reason: "bytes_changed" });
    expect(f.calls).toEqual([]);
  });
  for (const prepare of [false, true]) {
    it(`C5i start names the program on the ${prepare ? "prepare" : "legacy"} path`, async () => {
      const f = fixture();
      const inputData = new Uint8Array([1, 2]); const inputHash = hash(inputData);
      if (prepare) Object.assign(f.machine, { accepts: ["prepare", "start"] });
      f.setHandle(async cmd => cmd.type === "prepare" ? { success: true, data: { jobId: f.config.jobId, inputHash, deviceJobId: "staged" } } : { success: true });
      const tierLadder = await compileTierLadder({ url: "pcc://gate/test/v1", evidence: { tier0: { description: "Run completion", required: ["method_loaded", "execution_completed"], primitives: [{ id: "receipt.kernel_signed", bind: "execution_completed" }] } } } as unknown as CSD);
      const result = await f.runner.run({ ...f.config, gcodeHash: undefined, inputHash, ...(prepare ? { inputData, tierLadder } : {}), grant: testGrant(f.machine, f.config.jobId, inputHash) });
      expect(result.success).toBe(true);
      expect(f.calls[1]).toEqual({ type: "start", payload: { jobId: f.config.jobId, inputHash } });
    });
  }
  it("C5f refuses a malformed legacy hash", async () => {
    const f = fixture(); expect(await f.run({ gcodeHash: "sha256:abc" })).toMatchObject({ refused: { reason: "bad_hash" } }); expect(f.calls).toEqual([]);
  });
  it("C6 a fresh runner cannot reuse a used grant", async () => {
    const f = fixture(); const grant = testGrant(f.machine, f.config.jobId, HASH);
    expect((await f.run({ grant })).success).toBe(true); f.calls.length = 0;
    const fresh = new JobRunner(f.machine, [], null, new EvidenceEmitter("fresh"), { gate: f.gate });
    expect(await fresh.run({ ...f.config, grant })).toMatchObject({ refused: { reason: "grant_used" } }); expect(f.calls).toEqual([]);
  });
  it("B1 start failure opens the default breaker after three runs", async () => {
    const f = fixture(); f.setHandle(async cmd => ({ success: cmd.type !== "start" }));
    for (let i = 0; i < 3; i++) { expect((await f.run()).success).toBe(false); expect(f.safety.isCircuitOpen(f.machine.id)).toBe(i === 2); }
  });
  it("B2 stop refusals record no failure", async () => {
    const f = fixture(); const failure = vi.spyOn(f.safety, "recordDeviceFailure"); f.setHandle(async () => { f.localStop.engage(); return { success: true }; });
    for (let i = 0; i < 3; i++) { f.localStop.clear(); expect(await f.run()).toMatchObject({ refused: { reason: "stopped" } }); }
    expect(failure).not.toHaveBeenCalled(); expect(f.safety.isCircuitOpen(f.machine.id)).toBe(false);
  });
  it("B3 records completion exactly once for either outcome", async () => {
    const f = fixture(); const failure = vi.spyOn(f.safety, "recordDeviceFailure"); const success = vi.spyOn(f.safety, "recordDeviceSuccess");
    vi.spyOn(f.machine, "getProgress").mockRejectedValueOnce(new Error("completion failed"));
    expect((await f.run()).success).toBe(false); expect(failure).toHaveBeenCalledTimes(1); expect(success).not.toHaveBeenCalled();
    expect((await f.run()).success).toBe(true); expect(failure).toHaveBeenCalledTimes(1); expect(success).toHaveBeenCalledTimes(1);
  });
  it("B4 load failure records no failure", async () => {
    const f = fixture(); const failure = vi.spyOn(f.safety, "recordDeviceFailure"); f.setHandle(async () => ({ success: false }));
    for (let i = 0; i < 3; i++) expect((await f.run()).success).toBe(false);
    expect(failure).not.toHaveBeenCalled(); expect(f.safety.isCircuitOpen(f.machine.id)).toBe(false);
  });
  it("C7a copies the caller's bytes before admission waits", async () => {
    const f = fixture(); const bytes = new Uint8Array([1, 2, 3]); const inputHash = hash(bytes);
    const plan = f.gate.plan(f.machine, { jobId: "bytes", inputHash, types: ["prepare"] }, testGrant(f.machine, "bytes", inputHash));
    if (!plan.ok) throw new Error(plan.reason);
    const entered = deferred(); const release = deferred();
    vi.spyOn(f.safety, "validateOnly").mockImplementation(async () => { entered.resolve(); await release.promise; return { allowed: true }; });
    const pending = f.gate.send(f.machine, { type: "prepare", payload: { inputData: bytes } }, plan.run);
    await entered.promise; bytes.fill(9); release.resolve(); await pending;
    expect(f.calls).toHaveLength(1); expect(f.calls[0].payload?.inputData).toEqual(new Uint8Array([1, 2, 3]));
  });
  it("C7b admission receives no reference to the executed command", async () => {
    const f = fixture(); vi.spyOn(f.safety, "validateOnly").mockImplementation(async cmd => { cmd.type = "resume"; cmd.params.jobId = "changed"; return { allowed: true }; });
    await f.run(); expect(f.calls).toEqual([{ type: "load_gcode", payload: { jobId: f.config.jobId, gcodeHash: HASH } }, { type: "start", payload: { jobId: f.config.jobId, inputHash: HASH } }]);
  });
  it("C7c reads type and payload once and sends an equal copy", async () => {
    for (const type of ["stop", "load_gcode"] as const) {
      const f = fixture(); const payload = { jobId: f.config.jobId, gcodeHash: HASH };
      let typeReads = 0; let payloadReads = 0;
      const command: MachineCommand = { get type() { typeReads++; return type; }, get payload() { payloadReads++; return payload; } };
      const plan = type === "load_gcode" ? f.gate.plan(f.machine, { jobId: f.config.jobId, inputHash: HASH, types: [type] }, testGrant(f.machine, f.config.jobId, HASH)) : undefined;
      if (plan && !plan.ok) throw new Error(plan.reason);
      expect(await f.gate.send(f.machine, command, plan?.run)).toEqual({ ok: true, result: { success: true } });
      expect(f.calls).toEqual([{ type, payload }]); expect(f.calls[0] === command).toBe(false); expect(f.calls[0].payload).not.toBe(payload);
      expect(typeReads).toBe(1); expect(payloadReads).toBe(1);
    }
  });
  it("C8 stop pause and status need no run and read no admission state", async () => {
    const reader = vi.fn<StopReader>(() => "stopped"); const f = fixture(reader); const admission = vi.spyOn(f.safety, "validateOnly"); const breaker = vi.spyOn(f.safety, "isCircuitOpen");
    for (const type of ["stop", "pause", "status"] as const) expect((await f.gate.send(f.machine, { type })).ok).toBe(true);
    expect(await f.gate.send(f.machine, { type: "resume" })).toEqual({ ok: false, reason: "no_grant" });
    expect(f.calls.map(c => c.type)).toEqual(["stop", "pause", "status"]); expect(reader).not.toHaveBeenCalled(); expect(admission).not.toHaveBeenCalled(); expect(breaker).not.toHaveBeenCalled();
  });
  it("C1c construction and certification require the public factory", () => {
    expect(isRunGate(fixture().gate)).toBe(true); expect(isRunGate({ plan() {}, send() {}, complete() {} })).toBe(false);
    expect(() => new RunGate(Symbol(), {} as never)).toThrow(TypeError);
    expect(() => createRunGate({ safety: {} as never, stop: () => "clear", certified: CERTIFIED_COMMANDS })).toThrow(TypeError);
    expect(() => createRunGate({ safety: new SafetyGateway(), stop: null as never, certified: CERTIFIED_COMMANDS })).toThrow(TypeError);
    expect(() => createRunGate({ safety: new SafetyGateway(), stop: () => "clear", certified: { ...CERTIFIED_COMMANDS } })).toThrow(TypeError);
    expect(() => narrowCertified({}, "fdm", [])).toThrow(TypeError);
  });
});
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (["__tests__", "node_modules", "dist"].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}
function repoSources() {
  return [...readdirSync(join(root, "packages")).flatMap(name => {
    try { return sources(join(root, "packages", name, "src")); } catch { return []; }
  }), ...sources(join(root, "scripts"))];
}
describe("source cells", () => {
  it("S1 machine dispatch lives in the gate", () => {
    expect(readFileSync(join(root, "packages/kernel/src/job-runner.ts"), "utf8").match(/\.execute\(/g) ?? []).toHaveLength(0);
    expect(readFileSync(join(root, "packages/kernel/src/safety/run-gate.ts"), "utf8").match(/\.execute\(/g)).toHaveLength(1);
  });
  it("S2 only acceptance sites mint grants", () => {
    const allowed = ["packages/kernel/src/safety/run-gate.ts", "packages/gateway/src/services/kernel-service.ts", "packages/agent-kernel/src/kernel-agent.ts", "packages/onboard-kit/src/scaffolder.ts", "scripts/e2e-simulation.ts", "scripts/sovereign-e2e-simulation.ts"];
    const found = repoSources().filter(path => /acceptRun\(/.test(readFileSync(path, "utf8"))).map(path => path.slice(root.length));
    expect(found.sort()).toEqual(allowed.sort());
  });
  it("S3 every runner construction supplies its gate", () => {
    for (const path of repoSources()) {
      const text = readFileSync(path, "utf8");
      for (const match of text.matchAll(/new JobRunner\(/g)) {
        const tail = text.slice(match.index!).replace(/\$\{[^}]+\}/g, "machineName");
        const sf = ts.createSourceFile("runner.ts", tail, ts.ScriptTarget.Latest, true);
        const statement = sf.statements[0];
        if (!statement || !ts.isExpressionStatement(statement) || !ts.isNewExpression(statement.expression)) throw new Error(path);
        const args = statement.expression.arguments;
        expect(args?.length, path).toBe(5); expect(args?.[4].getText(sf), path).toMatch(/gate/);
      }
    }
    const guide = readFileSync(join(root, "packages/onboard-kit/AGENT_INSTRUCTIONS.md"), "utf8");
    const snippets = [...guide.matchAll(/new JobRunner\([\s\S]*?\);/g)];
    expect(snippets).toHaveLength(2); for (const snippet of snippets) expect(snippet[0]).toMatch(/gate/);
  });
});
