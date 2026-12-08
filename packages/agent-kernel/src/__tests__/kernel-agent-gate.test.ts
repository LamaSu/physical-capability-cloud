import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageBus, type A2AMessage, type Intent } from "@pcc/a2a";
import { DEFAULT_OPERATOR_POLICY } from "@pcc/spec";
import { resetSafetyGateway, type MachineAdapter, type MachineCommand } from "@pcc/kernel";
import { KernelAgent, type KernelAgentConfig } from "../kernel-agent.js";
import { NanoClawAgent } from "../nanoclaw-agent.js";

const HASH = `sha256:${"ab".repeat(32)}`;
type Internals = { intentHandlers: Map<string, (msg: A2AMessage) => Promise<Intent>>; activeJobs: Map<string, { grant?: unknown; status: string }>; jobQueue: string[]; isProcessing: boolean };
const agents: KernelAgent[] = [];
function recording() {
  const calls: MachineCommand[] = [];
  const listeners: Array<Parameters<MachineAdapter["onEvidence"]>[0]> = [];
  const machine: MachineAdapter = {
    id: "agent-gate-machine", type: "fdm", source: { deviceId: "agent-gate-machine", deviceType: "controller", kernelId: "agent-gate" },
    async execute(cmd) {
      calls.push(cmd);
      if (cmd.type === "start") for (const cb of listeners) cb({ type: "execution_completed", timestamp: new Date().toISOString(), source: machine.source, payload: {} });
      return { success: true };
    },
    async getStatus() { return "idle"; }, async getProgress() { return 100; }, onEvidence(cb) { listeners.push(cb); }, async quiesceEvidence() {}, async dispose() {},
  };
  return { machine, calls };
}
function setup(auto = true, stop?: KernelAgentConfig["stop"]) {
  const f = recording();
  const config: KernelAgentConfig = { kernelId: "agent-gate", name: "Agent gate", location: { lat: 0, lng: 0 }, capabilities: [], adapters: { machine: f.machine, sensors: [] }, stop };
  if (auto) config.operatorPolicy = { ...DEFAULT_OPERATOR_POLICY, approvalMode: "auto", operatingHours: {} };
  const agent = new KernelAgent(new MessageBus(), config); agents.push(agent);
  vi.spyOn(agent, "send").mockResolvedValue(undefined as never);
  return { ...f, agent, internal: agent as unknown as Internals };
}
async function execute(agent: KernelAgent, extra: Record<string, unknown> = {}) {
  const internal = agent as unknown as Internals;
  return internal.intentHandlers.get("execute_job")!({ from: "requester", conversationId: "conversation", intent: { type: "execute_job", jobId: "agent-job", stepId: "step", gcodeHash: HASH, ...extra } } as unknown as A2AMessage);
}
beforeEach(() => { resetSafetyGateway(); });
afterEach(() => { vi.useRealTimers(); for (const agent of agents.splice(0)) agent.stop(); vi.restoreAllMocks(); resetSafetyGateway(); });
describe("kernel agent gate", () => {
  it("A1 the default manual policy queues no job and mints no grant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 10, 25, 12));
    const f = setup(false); const result = await execute(f.agent);
    expect(result).toMatchObject({ type: "text_message", text: expect.stringContaining("pending_approval") });
    expect(f.internal.activeJobs.size).toBe(0); expect(f.internal.jobQueue).toEqual([]); expect(f.calls).toEqual([]);
  });
  it("A2 auto acceptance binds start to the submitted hash", async () => {
    const f = setup(); await execute(f.agent);
    await vi.waitFor(() => expect(f.internal.isProcessing).toBe(false));
    expect(f.calls).toEqual([{ type: "load_gcode", payload: { jobId: "agent-job", gcodeHash: HASH } }, { type: "start", payload: { jobId: "agent-job", inputHash: HASH } }]);
    expect(f.internal.activeJobs.get("agent-job")?.grant).toBeDefined();
  });
  for (const gcodeHash of [undefined, "sha256:abc"]) {
    it(`A3 auto acceptance requires a complete hash (${String(gcodeHash)})`, async () => {
      const f = setup();
      expect(await execute(f.agent, { gcodeHash })).toEqual({ type: "error", code: "bad_hash", message: "Job rejected: gcodeHash must be sha256: followed by 64 lowercase hex digits.", retryable: false });
      expect(f.internal.activeJobs.size).toBe(0); expect(f.internal.jobQueue).toEqual([]); expect(f.calls).toEqual([]);
    });
  }
  it("A4 the local stop refuses sends and can be cleared", async () => {
    const f = setup(); f.agent.emergencyStop(); await execute(f.agent);
    await vi.waitFor(() => expect(f.internal.isProcessing).toBe(false)); expect(f.calls).toEqual([]);
    f.agent.clearEmergencyStop(); await execute(f.agent, { jobId: "after-clear" });
    await vi.waitFor(() => expect(f.internal.isProcessing).toBe(false)); expect(f.calls.map(c => c.type)).toEqual(["load_gcode", "start"]);
    const external = setup(true, () => "clear");
    expect(() => external.agent.emergencyStop()).toThrow("This agent reads its stop from config.stop.");
    expect(() => external.agent.clearEmergencyStop()).toThrow("This agent reads its stop from config.stop.");
  });
  for (const jobId of ["", 7]) {
    it(`A5 auto acceptance requires a non-empty string jobId (${JSON.stringify(jobId)})`, async () => {
      const f = setup();
      expect(await execute(f.agent, { jobId })).toEqual({ type: "error", code: "bad_ids", message: "Job rejected: jobId, the sender's id and this machine's id must each be a non-empty string.", retryable: false });
      expect(f.internal.activeJobs.size).toBe(0); expect(f.internal.jobQueue).toEqual([]); expect(f.calls).toEqual([]);
    });
  }
  it("N1 NanoClaw execute_job sends nothing to its adapter", async () => {
    const agent = new NanoClawAgent(new MessageBus(), { kernelId: "nano-gate", name: "Nano gate", location: { lat: 0, lng: 0 }, operatorAddress: "operator", opentrons: { url: "http://localhost:31950", mockMode: true }, pricing: { baseCost: "1", perMinute: "1", minimum: "1", currency: "USDC" } });
    agents.push(agent); await agent.startOperator();
    const adapter = agent.getOperator().getAdapter(); const calls: MachineCommand[] = [];
    vi.spyOn(adapter, "execute").mockImplementation(async cmd => { calls.push(cmd); return { success: true }; });
    try {
      await execute(agent, { cwm: { protocolSource: "def run(p): pass" } });
      await vi.waitFor(() => expect(agent.getOperator().getJobs()[0]).toMatchObject({ status: "failed", error: "refused: no_gate" }));
      expect(calls).toEqual([]); expect(agent.getOperator().getQueueStatus().locked).toBe(false);
    } finally { await agent.stopOperator(); }
  });
});
