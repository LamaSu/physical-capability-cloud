import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { SetupAgent } from "../setup-agent.js";
import type { MessageBus, A2AMessage } from "@pcc/a2a";
import { DEVICE_ADAPTER_TYPE_VALUES } from "@pcc/spec";

// ── Mock MessageBus ────────────────────────────────────────────────────────

function makeMockBus(): MessageBus {
  return {
    register: vi.fn(),
    unregister: vi.fn(),
    subscribe: vi.fn(),
    send: vi.fn(),
    findAgents: vi.fn().mockReturnValue([]),
    findByIntent: vi.fn().mockReturnValue([]),
    getConversation: vi.fn(),
    getAgents: vi.fn().mockReturnValue([]),
    setSecurityMiddleware: vi.fn(),
  } as unknown as MessageBus;
}

// ── Mock fetch ─────────────────────────────────────────────────────────────

const DETECT_PAYLOAD = {
  envVars: [],
  db: { kernels: 1, devices: 2, jobs: 0, initialized: true },
  kernelService: { ready: true, devices: [] },
  chain: { connected: false, network: null },
  storage: { type: "local", configured: true },
  identity: { configured: false, accountAddress: null },
  litProtocol: { real: false },
};

const STATUS_PAYLOAD = {
  overall: "partial",
  categories: [
    { name: "gateway", status: "ready", details: "Running on port 3200" },
  ],
};

const VALIDATE_PAYLOAD = {
  valid: true,
  checks: [{ name: "kernel_id", status: "pass", message: "kernelId: kernel_dev_001" }],
  errors: [],
  warnings: [],
};

const TEST_JOB_PAYLOAD = {
  jobId: "test-job-abc",
  deviceId: "dev_001",
  status: "completed",
  evidenceBundleId: null,
  duration: 1234,
};

const GENERATE_CONFIG_PAYLOAD = {
  config: { kernelId: "kernel_test", devices: [] },
  envLine: "KERNEL_CONFIG='{}'",
  configJson: "{}",
};

const MACHINE_IDENTIFICATION = {
  vendor: "Prusa",
  model: "MK4",
  firmware: "6.1.0",
  mappedAdapterType: "octoprint",
  confidence: 0.92,
};

const IDENTIFIED_MACHINE = {
  identified: true,
  make: "Prusa",
  model: "MK4",
  firmware: "6.1.0",
  confidence: 0.92,
  suggestedAdapterType: "octoprint",
  requiresConfirmation: true,
  serverChecked: true,
};

const UNCHECKED_MACHINE = {
  make: "Prusa",
  model: "MK4",
  firmware: "6.1.0",
  adapterType: "octoprint",
  confidence: 0.92,
};

const MANUAL_ENTRY_GUIDANCE =
  "You can enter or correct make, model and adapter by hand and must confirm before applying configuration or registering the device.";
const API_KEY_REQUIRED = `The gateway check needs a PCC API key. ${MANUAL_ENTRY_GUIDANCE}`;
const CHECK_INCOMPLETE = `The gateway check did not complete. ${MANUAL_ENTRY_GUIDANCE}`;
const LOCAL_IDENTIFICATION_FAILED =
  "Use your own model to read the photo or nameplate and supply vendor, model, mappedAdapterType, and confidence (0 to 1), plus firmware when known (null or omitted otherwise). " +
  "PCC does not identify photos for this setup step.";
const UNSUPPORTED_ADAPTER_REASON =
  "Unsupported adapter kind. Choose an adapter accepted by registration: octoprint, modbus, opcua, sila, generic-http. " +
  "The mock test adapter cannot identify a live machine.";
const UNCHECKED_IDENTIFICATION = {
  identified: false,
  manualEntry: true,
  reason: API_KEY_REQUIRED,
  unchecked: UNCHECKED_MACHINE,
};

function expectNoIdentificationSideEffects(mock: ReturnType<typeof vi.fn>) {
  for (const [url] of mock.mock.calls) {
    expect(String(url)).not.toMatch(/identify-device|register-device/);
  }
}

function makeFetchMock(overrides?: Record<string, unknown>) {
  return vi.fn((url: string | URL, _init?: RequestInit) => {
    const urlStr = String(url);

    // Must check detect-connection before /api/setup/detect (prefix match avoidance)
    if (urlStr.includes("/api/setup/detect-connection")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.detectConnection ?? {
          adapterType: "octoprint",
          url: "http://192.168.1.50:5000",
          apiVersion: "0.1.0",
          capabilities: ["print", "preheat"],
        }),
      });
    }
    if (urlStr.includes("/api/setup/detect")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.detect ?? DETECT_PAYLOAD),
      });
    }
    if (urlStr.includes("/api/setup/status")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.status ?? STATUS_PAYLOAD),
      });
    }
    if (urlStr.includes("/api/setup/validate")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.validate ?? VALIDATE_PAYLOAD),
      });
    }
    if (urlStr.includes("/api/setup/test-job")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.testJob ?? TEST_JOB_PAYLOAD),
      });
    }
    if (urlStr.includes("/api/setup/generate-config")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.generateConfig ?? GENERATE_CONFIG_PAYLOAD),
      });
    }
    if (urlStr.includes("/api/setup/register-device")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ registered: true, device: { id: "dev_001" } }),
      });
    }
    if (urlStr.includes("/api/setup/scan-network")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(overrides?.scanNetwork ?? {
          devices: [
            { address: "192.168.1.50", hostname: "octopi.local", service: "OctoPrint" },
          ],
        }),
      });
    }
    return Promise.resolve({ ok: false, status: 404, statusText: "Not Found", text: () => Promise.resolve("Not Found") });
  });
}

function makeMessage(overrides?: Partial<A2AMessage>): A2AMessage {
  return {
    id: "msg_test_001",
    conversationId: "conv_test_001",
    from: "agent_user_001",
    to: "agent_setup_001",
    intent: { type: "text_message", text: "hello" } as any,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("SetupAgent", () => {
  let bus: MessageBus;
  let agent: SetupAgent;
  let fetchMock: ReturnType<typeof makeFetchMock>;

  beforeEach(() => {
    bus = makeMockBus();
    agent = new SetupAgent(bus, { gatewayUrl: "http://localhost:3200" });
    fetchMock = makeFetchMock();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── Constructor ─────────────────────────────────────────────────

  describe("constructor", () => {
    it("creates agent with default gateway URL", () => {
      const a = new SetupAgent(bus);
      expect(a.id).toBe("agent_setup_001");
    });

    it("creates agent with custom gateway URL", () => {
      const a = new SetupAgent(bus, { gatewayUrl: "http://custom:9000" });
      expect(a.id).toBe("agent_setup_001");
    });

    it("registers 11 tools on construction", () => {
      expect(agent.getTools()).toHaveLength(11);
    });
  });

  // ── start / stop ────────────────────────────────────────────────

  describe("start()", () => {
    it("registers with the bus on start", () => {
      agent.start();
      expect(bus.register).toHaveBeenCalledOnce();
      const card = (bus.register as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(card.id).toBe("agent_setup_001");
    });

    it("subscribes to the bus on start", () => {
      agent.start();
      expect(bus.subscribe).toHaveBeenCalledOnce();
      const [agentId] = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(agentId).toBe("agent_setup_001");
    });

    it("does not double-register if called twice", () => {
      agent.start();
      agent.start();
      expect(bus.register).toHaveBeenCalledOnce();
    });
  });

  describe("stop()", () => {
    it("unregisters from the bus on stop", () => {
      agent.start();
      agent.stop();
      expect(bus.unregister).toHaveBeenCalledWith("agent_setup_001");
    });
  });

  // ── Intent handlers ─────────────────────────────────────────────

  describe("handleSetupDetect", () => {
    it("calls GET /api/setup/detect and replies with result", async () => {
      agent.start();
      const handler = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const message = makeMessage({ intent: { type: "setup_detect" } as any });

      await handler(message);

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/detect");
      expect(bus.send).toHaveBeenCalledOnce();
      const sent = (bus.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as A2AMessage;
      expect(sent.to).toBe("agent_user_001");
      expect((sent.intent as any).text).toContain("initialized");
    });

    it("replies with error message when gateway fails", async () => {
      vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))));
      agent.start();
      const handler = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const message = makeMessage({ intent: { type: "setup_detect" } as any });

      await handler(message);

      const sent = (bus.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as A2AMessage;
      expect((sent.intent as any).text).toContain("Failed to detect config");
    });
  });

  describe("handleSetupConfigure", () => {
    it("calls POST /api/setup/generate-config and replies", async () => {
      agent.start();
      const handler = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const message = makeMessage({
        intent: {
          type: "setup_configure",
          body: { devices: [{ name: "My Printer", type: "machine", adapterType: "octoprint" }] },
        } as any,
      });

      await handler(message);

      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/generate-config");
      const sent = (bus.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as A2AMessage;
      expect((sent.intent as any).text).toContain("kernel_test");
    });
  });

  describe("handleSetupValidate", () => {
    it("calls POST /api/setup/validate and replies", async () => {
      agent.start();
      const handler = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const message = makeMessage({ intent: { type: "setup_validate" } as any });

      await handler(message);

      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/validate");
      const sent = (bus.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as A2AMessage;
      expect((sent.intent as any).text).toContain("valid");
    });
  });

  // ── Text message NLP routing ────────────────────────────────────

  describe("handleTextMessage", () => {
    async function sendText(text: string): Promise<A2AMessage> {
      agent.start();
      const handler = (bus.subscribe as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const message = makeMessage({ intent: { type: "text_message", text } as any });
      await handler(message);
      return (bus.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as A2AMessage;
    }

    it('routes "check status" to detect', async () => {
      const sent = await sendText("check what's configured");
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/detect");
      expect(sent.to).toBe("agent_user_001");
    });

    it('routes "add printer" to configure guidance', async () => {
      const sent = await sendText("add printer");
      // Should NOT call fetch for configure (returns guidance text without HTTP call)
      const detectCalls = fetchMock.mock.calls.filter((c) =>
        String(c[0]).includes("/api/setup/detect"),
      );
      expect(detectCalls).toHaveLength(0);
      expect((sent.intent as any).text).toContain("adapterType");
    });

    it('routes "validate setup" to validate', async () => {
      await sendText("validate setup");
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/validate");
    });

    it('routes "run a test job" to test-job', async () => {
      await sendText("run a test job");
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/test-job");
    });

    it('routes "status" to setup status', async () => {
      await sendText("status overview");
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/status");
    });

    it("returns help text for unrecognized input", async () => {
      const sent = await sendText("how is the weather today");
      expect((sent.intent as any).text).toContain("detect config");
      // No fetch calls for unrecognized input
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ── LLM tool definitions ────────────────────────────────────────

  describe("getTools()", () => {
    it("returns exactly 11 tools", () => {
      expect(agent.getTools()).toHaveLength(11);
    });

    it("includes all expected tool names", () => {
      const names = agent.getTools().map((t) => t.name);
      expect(names).toContain("detect_config");
      expect(names).toContain("configure_adapter");
      expect(names).toContain("register_device");
      expect(names).toContain("validate_setup");
      expect(names).toContain("run_test_job");
      expect(names).toContain("get_setup_status");
      expect(names).toContain("identify_machine_from_photo");
      expect(names).toContain("scan_network_for_devices");
      expect(names).toContain("auto_detect_connection");
      expect(names).toContain("generate_kernel_config");
      expect(names).toContain("register_and_test");
    });

    it("each tool has a name, description, parameters, and execute function", () => {
      for (const tool of agent.getTools()) {
        expect(tool.name).toBeTruthy();
        expect(tool.description).toBeTruthy();
        expect(typeof tool.parameters).toBe("object");
        expect(typeof tool.execute).toBe("function");
      }
    });
  });

  describe("getToolDefinitions()", () => {
    it("returns definitions in Anthropic/OpenAI function-calling format", () => {
      const defs = agent.getToolDefinitions();
      expect(defs).toHaveLength(11);
      for (const def of defs) {
        expect(def.type).toBe("function");
        expect(def.function.name).toBeTruthy();
        expect(def.function.description).toBeTruthy();
        expect(def.function.parameters).toBeDefined();
        expect((def.function.parameters as any).type).toBe("object");
        expect((def.function.parameters as any).properties).toBeDefined();
      }
    });

    it("detect_config has no required parameters", () => {
      const defs = agent.getToolDefinitions();
      const detect = defs.find((d) => d.function.name === "detect_config")!;
      expect((detect.function.parameters as any).required).toHaveLength(0);
    });

    it("register_device has required parameters", () => {
      const defs = agent.getToolDefinitions();
      const reg = defs.find((d) => d.function.name === "register_device")!;
      const required = (reg.function.parameters as any).required as string[];
      expect(required).toContain("kernelId");
      expect(required).toContain("deviceId");
      expect(required).toContain("type");
      expect(required).toContain("adapterType");
    });
  });

  // ── executeTool ─────────────────────────────────────────────────

  describe("executeTool()", () => {
    it('executes "detect_config" and calls gateway', async () => {
      const result = await agent.executeTool("detect_config", {});
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/detect");
      expect(result).toEqual(DETECT_PAYLOAD);
    });

    it('executes "get_setup_status" and calls gateway', async () => {
      const result = await agent.executeTool("get_setup_status", {});
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/status");
      expect(result).toEqual(STATUS_PAYLOAD);
    });

    it('executes "validate_setup" and calls gateway', async () => {
      const result = await agent.executeTool("validate_setup", {});
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/validate");
      expect(result).toEqual(VALIDATE_PAYLOAD);
    });

    it('executes "run_test_job" and calls gateway', async () => {
      const result = await agent.executeTool("run_test_job", {});
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/test-job");
      expect(result).toEqual(TEST_JOB_PAYLOAD);
    });

    it('executes "configure_adapter" and calls gateway', async () => {
      await agent.executeTool("configure_adapter", { devices: [], mockMode: true });
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/generate-config");
    });

    it('executes "register_device" and calls gateway', async () => {
      await agent.executeTool("register_device", {
        kernelId: "k1",
        deviceId: "d1",
        type: "machine",
        adapterType: "mock",
      });
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/register-device");
    });

    it("keeps a manual-entry path for the agent's structured answer without a PCC API key", async () => {
      const result = await agent.executeTool("identify_machine_from_photo", MACHINE_IDENTIFICATION);
      expect(result).toStrictEqual(UNCHECKED_IDENTIFICATION);
      expect(fetchMock).not.toHaveBeenCalled();
      expectNoIdentificationSideEffects(fetchMock);
    });

    it('rejects the old "identify_machine_from_photo" photo parameter locally', async () => {
      const result = await agent.executeTool("identify_machine_from_photo", {
        imageBase64: "data:image/png;base64,iVBORw0KGgo=",
      });
      expect(result).toStrictEqual({ identified: false, manualEntry: true, reason: LOCAL_IDENTIFICATION_FAILED });
      expect(fetchMock).not.toHaveBeenCalled();
      expectNoIdentificationSideEffects(fetchMock);
    });

    it("requires the agent's identification facts, allows unknown firmware and describes confirmation", () => {
      const tool = agent.getTools().find((t) => t.name === "identify_machine_from_photo")!;
      expect(Object.keys(tool.parameters).sort()).toEqual([
        "confidence", "firmware", "mappedAdapterType", "model", "vendor",
      ]);
      for (const name of ["vendor", "model", "mappedAdapterType", "confidence"]) {
        expect(tool.parameters[name].required).not.toBe(false);
      }
      expect(tool.parameters.firmware.required).toBe(false);
      expect(tool.parameters.firmware.type).toEqual(["string", "null"]);
      expect(tool.parameters.confidence.type).toBe("number");
      for (const name of ["vendor", "model", "mappedAdapterType"]) {
        expect(tool.parameters[name].type).toBe("string");
      }
      expect(tool.description).toMatch(/own model/i);
      expect(tool.description).toMatch(/confirm/i);
      expect(tool.description).toMatch(/manual/i);
      expect(tool.description).toMatch(/no model/i);
      expect(tool.description).toMatch(/PCC API key/i);
      expect(tool.description).toMatch(/gateway/i);
      expect(tool.description).toMatch(/registers nothing/i);
      const definition = agent.getToolDefinitions().find((d) => d.function.name === tool.name)!;
      expect((definition.function.parameters as any).required.sort()).toEqual([
        "confidence", "mappedAdapterType", "model", "vendor",
      ]);
    });

    it("offers exactly the live intake adapters accepted by setup registration", () => {
      const setupSource = readFileSync(new URL("../../../gateway/src/routes/setup.ts", import.meta.url), "utf8");
      const registrationList = setupSource.match(/const VALID_ADAPTER_TYPES: AdapterType\[\] = \[([\s\S]*?)\];/)![1];
      const registrationTypes = new Set([...registrationList.matchAll(/"([^"]+)"/g)].map((match) => match[1]));
      const expected = new Set([...registrationTypes].filter((kind) => kind !== "mock" && DEVICE_ADAPTER_TYPE_VALUES.some((value) => value === kind)));
      const tool = agent.getTools().find((t) => t.name === "identify_machine_from_photo")!;
      const offered = tool.parameters.mappedAdapterType.description.match(/registration: ([^.]+)\./)![1].split(" | ");

      expect(new Set(offered)).toEqual(expected);
      const instructions = readFileSync(new URL("../../../../apps/dashboard/public/llms.txt", import.meta.url), "utf8");
      for (const list of [
        instructions.match(/Bound by a real adapter \(([^)]+)\)/)![1],
        instructions.match(/The adapter must be one of\s+([\s\S]*?);/)![1],
      ]) {
        expect(new Set([...list.matchAll(/`([^`]+)`/g)].map((match) => match[1]))).toEqual(expected);
      }
      for (const parameter of ["d.adapterType", "device.adapterType", "adapterType as AdapterType"]) {
        expect(setupSource).toContain(`VALID_ADAPTER_TYPES.includes(${parameter})`);
      }
    });

    it('still throws the gateway\'s error for "run_test_job"', async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        text: () => Promise.resolve("boom"),
      }));
      await expect(agent.executeTool("run_test_job", {})).rejects.toThrow(
        "POST /api/setup/test-job failed: 500 boom",
      );
    });

    it('executes "scan_network_for_devices" and returns devices', async () => {
      const result = await agent.executeTool("scan_network_for_devices", {}) as any;
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/scan-network");
      expect(result.count).toBe(1);
      expect(result.devices[0].address).toBe("192.168.1.50");
    });

    it('executes "auto_detect_connection" and probes target', async () => {
      const result = await agent.executeTool("auto_detect_connection", { target: "192.168.1.50" }) as any;
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/detect-connection");
      expect(result.adapterType).toBe("octoprint");
      expect(result.url).toBe("http://192.168.1.50:5000");
    });

    it('executes "generate_kernel_config" and calls generate-config', async () => {
      const result = await agent.executeTool("generate_kernel_config", {
        deviceName: "My Printer",
        deviceType: "machine",
        adapterType: "octoprint",
        url: "http://192.168.1.50:5000",
      }) as any;
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/generate-config");
      expect(result.config.kernelId).toBe("kernel_test");
    });

    it('executes "register_and_test" and calls register-device then test-job', async () => {
      const result = await agent.executeTool("register_and_test", {
        kernelId: "k1",
        deviceId: "d1",
        type: "machine",
        adapterType: "octoprint",
      }) as any;
      expect(result.registered).toBe(true);
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes("/api/setup/register-device"))).toBe(true);
      expect(urls.some((u) => u.includes("/api/setup/test-job"))).toBe(true);
    });

    it("throws for unknown tool name", async () => {
      await expect(agent.executeTool("unknown_tool", {})).rejects.toThrow("Unknown tool: unknown_tool");
    });
  });

  // ── routeTextMessage ────────────────────────────────────────────

  describe("routeTextMessage()", () => {
    it('returns "detect" intent for "detect" keyword', async () => {
      const { intent } = await agent.routeTextMessage("detect");
      expect(intent).toBe("detect");
    });

    it('returns "configure" intent for "set up" keyword', async () => {
      const { intent } = await agent.routeTextMessage("set up a CNC machine");
      expect(intent).toBe("configure");
    });

    it('returns "validate" intent for "verify" keyword', async () => {
      const { intent } = await agent.routeTextMessage("verify the setup");
      expect(intent).toBe("validate");
    });

    it('returns "test-job" intent for "test" keyword', async () => {
      const { intent } = await agent.routeTextMessage("test the pipeline");
      expect(intent).toBe("test-job");
    });

    it('returns "status" intent for "status" keyword', async () => {
      const { intent } = await agent.routeTextMessage("give me a status overview");
      expect(intent).toBe("status");
    });

    it('returns "unknown" intent for unrecognized input', async () => {
      const { intent, response } = await agent.routeTextMessage("what is the meaning of life");
      expect(intent).toBe("unknown");
      expect(response).toContain("detect config");
    });
  });

  // ── Conversation state machine ──────────────────────────────────

  describe("conversation state", () => {
    it("initializes state with 'greeting' phase for a new conversation", () => {
      const state = agent.getConversationState("conv_new_001");
      expect(state.phase).toBe("greeting");
      expect(state.detectedMachine).toBeUndefined();
    });

    it("updates state and reflects changes on next get", () => {
      agent.updateConversationState("conv_upd_001", {
        phase: "identify",
        detectedMachine: { make: "Prusa", model: "MK4", type: "FDM Printer" },
      });
      const state = agent.getConversationState("conv_upd_001");
      expect(state.phase).toBe("identify");
      expect(state.detectedMachine?.make).toBe("Prusa");
    });

    it("clears conversation state", () => {
      agent.updateConversationState("conv_clr_001", { phase: "complete", registered: true });
      agent.clearConversationState("conv_clr_001");
      const state = agent.getConversationState("conv_clr_001");
      expect(state.phase).toBe("greeting");
      expect(state.registered).toBeUndefined();
    });

    it("tracks multiple conversations independently", () => {
      agent.updateConversationState("conv_a", { phase: "connect" });
      agent.updateConversationState("conv_b", { phase: "test" });
      expect(agent.getConversationState("conv_a").phase).toBe("connect");
      expect(agent.getConversationState("conv_b").phase).toBe("test");
    });
  });

  // ── identifyMachineFromPhoto ────────────────────────────────────

  describe("identifyMachineFromPhoto()", () => {
    afterEach(() => {
      expect(fetchMock).not.toHaveBeenCalled();
      expectNoIdentificationSideEffects(fetchMock);
    });

    it("keeps locally checked facts available for manual entry and leaves conversation state unchanged", async () => {
      const state = {
        phase: "identify" as const,
        detectedMachine: { make: "Existing", model: "Machine", type: "machine" },
        connectionConfig: { adapterType: "modbus", url: "http://existing" },
        kernelConfig: { kernelId: "existing", devices: [] },
        registered: false,
        tested: false,
      };
      agent.updateConversationState("conv_identify", state);
      const result = await agent.identifyMachineFromPhoto({
        ...MACHINE_IDENTIFICATION,
        reasoning: "The nameplate identifies a Prusa MK4.",
        apiDocsUrl: "https://example.com/docs",
        raw: "MODEL TEXT",
      });
      expect(result).toStrictEqual(UNCHECKED_IDENTIFICATION);
      expect(agent.getConversationState("conv_identify")).toStrictEqual(state);
      expect(agent.getConversationState("conv_new_identify")).toStrictEqual({ phase: "greeting" });
      expect(bus.send).not.toHaveBeenCalled();
    });

    it.each(["octoprint", "modbus", "opcua", "sila", "generic-http"])(
      "accepts the known live adapter %s", async (mappedAdapterType) => {
        const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, mappedAdapterType });
        expect(result).toStrictEqual({
          ...UNCHECKED_IDENTIFICATION,
          unchecked: { ...UNCHECKED_MACHINE, adapterType: mappedAdapterType },
        });
      },
    );

    it.each([0, 1])("accepts confidence %s at the end of the range", async (confidence) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, confidence });
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, confidence },
      });
    });

    it.each(["unknown", "made-up-adapter", "hamilton", "mock"])("rejects adapter %s and offers manual entry", async (mappedAdapterType) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, mappedAdapterType });
      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason: UNSUPPORTED_ADAPTER_REASON,
      });
    });

    it("explains that registration does not accept opentrons yet", async () => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, mappedAdapterType: "opentrons" });
      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason: "PCC registration does not accept this adapter yet. " + UNSUPPORTED_ADAPTER_REASON,
      });
    });

    it.each([null, undefined])("reports firmware %s as null without inventing a version", async (firmware) => {
      const input: Record<string, unknown> = { ...MACHINE_IDENTIFICATION };
      if (firmware === undefined) delete input.firmware;
      else input.firmware = firmware;
      const result = await agent.executeTool("identify_machine_from_photo", input);
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, firmware: null },
      });
    });

    it.each([
      { label: "null", input: null },
      { label: "undefined", input: undefined },
      { label: "an array", input: [MACHINE_IDENTIFICATION] },
      { label: "a raw base64 photo", input: "/9j/4AAQ==" },
      { label: "a photo data URI", input: "data:image/png;base64,iVBORw0KGgo=" },
      { label: "the old photo object", input: { imageBase64: "/9j/4AAQ==" } },
      { label: "the old route response", input: { candidates: [MACHINE_IDENTIFICATION] } },
      { label: "an empty object", input: {} },
      { label: "a missing vendor", input: { ...MACHINE_IDENTIFICATION, vendor: undefined } },
      { label: "a missing model", input: { ...MACHINE_IDENTIFICATION, model: undefined } },
      { label: "a missing adapter kind", input: { ...MACHINE_IDENTIFICATION, mappedAdapterType: undefined }, reason: UNSUPPORTED_ADAPTER_REASON },
      { label: "missing confidence", input: { ...MACHINE_IDENTIFICATION, confidence: undefined } },
      { label: "a numeric vendor", input: { ...MACHINE_IDENTIFICATION, vendor: 42 } },
      { label: "an object model", input: { ...MACHINE_IDENTIFICATION, model: {} } },
      { label: "numeric firmware", input: { ...MACHINE_IDENTIFICATION, firmware: 6.1 } },
      { label: "an array adapter kind", input: { ...MACHINE_IDENTIFICATION, mappedAdapterType: ["octoprint"] }, reason: UNSUPPORTED_ADAPTER_REASON },
      { label: "a string confidence", input: { ...MACHINE_IDENTIFICATION, confidence: "0.92" } },
      { label: "an empty vendor", input: { ...MACHINE_IDENTIFICATION, vendor: "" } },
      { label: "a blank vendor", input: { ...MACHINE_IDENTIFICATION, vendor: "  " } },
      { label: "a blank model", input: { ...MACHINE_IDENTIFICATION, model: "  " } },
      { label: "blank firmware", input: { ...MACHINE_IDENTIFICATION, firmware: "  " } },
      { label: "a control-only vendor", input: { ...MACHINE_IDENTIFICATION, vendor: "\n\u200B\t" } },
      { label: "a control-only model", input: { ...MACHINE_IDENTIFICATION, model: "\u2028\u00AD\r" } },
      { label: "a lone-surrogate model", input: { ...MACHINE_IDENTIFICATION, model: "\uD800" } },
      { label: "control-only firmware", input: { ...MACHINE_IDENTIFICATION, firmware: "\n\u200B\t" } },
      { label: "negative confidence", input: { ...MACHINE_IDENTIFICATION, confidence: -0.1 } },
      { label: "confidence above 1", input: { ...MACHINE_IDENTIFICATION, confidence: 1.5 } },
      { label: "NaN confidence", input: { ...MACHINE_IDENTIFICATION, confidence: NaN } },
      { label: "infinite confidence", input: { ...MACHINE_IDENTIFICATION, confidence: Infinity } },
      { label: "negative infinite confidence", input: { ...MACHINE_IDENTIFICATION, confidence: -Infinity } },
    ])("rejects $label locally with guidance and no HTTP status", async ({ input, reason = LOCAL_IDENTIFICATION_FAILED }) => {
      const result = await agent.identifyMachineFromPhoto(input);
      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason,
      });
    });

    it.each([
      { label: "a line feed between words", vendor: "Prusa\nResearch", make: "Prusa Research" },
      { label: "a trailing carriage return and line feed", vendor: "Prusa\r\n", make: "Prusa" },
      { label: "a format character, a line feed and an escape at the ends", vendor: "\u200B\nPrusa\u001B", make: "Prusa" },
    ])("cleans a vendor with $label", async ({ vendor, make }) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, vendor });
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, make },
      });
    });

    it.each([
      { label: "a carriage return and line feed", value: "MK\r\n4", expected: "MK 4" },
      { label: "a tab", value: "MK\t4", expected: "MK 4" },
      { label: "a NUL", value: "MK\u00004", expected: "MK 4" },
      { label: "an escape", value: "MK\u001B4", expected: "MK 4" },
      { label: "a delete", value: "MK\u007F4", expected: "MK 4" },
      { label: "a next line", value: "MK\u00854", expected: "MK 4" },
      { label: "a C1 control", value: "MK\u009B4", expected: "MK 4" },
      { label: "a line separator", value: "MK\u20284", expected: "MK 4" },
      { label: "a paragraph separator", value: "MK\u20294", expected: "MK 4" },
      { label: "a mixed run", value: "MK\r\n\u2028\t\u001B4", expected: "MK 4" },
      { label: "a run with a format character inside", value: "MK\n\u200B\n4", expected: "MK 4" },
      { label: "a leading tab and a trailing line feed", value: "\tMK4\n", expected: "MK4" },
      { label: "two runs", value: "MK\n4\tS", expected: "MK 4 S" },
    ])("cleans model and firmware with $label", async ({ value, expected }) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, model: value, firmware: value });
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, model: expected, firmware: expected },
      });
    });

    it.each([
      { label: "a zero-width space", vendor: "Pr\u200Busa" },
      { label: "a right-to-left override and its pop", vendor: "Pr\u202Eus\u202Ca" },
      { label: "a left-to-right isolate and its pop", vendor: "Pr\u2066us\u2069a" },
      { label: "a byte order mark", vendor: "Pru\uFEFFsa" },
      { label: "a soft hyphen", vendor: "Pru\u00ADsa" },
      { label: "a lone high surrogate", vendor: "Prusa\uD83D" },
      { label: "a lone low surrogate", vendor: "Pru\uDE00sa" },
    ])("removes $label from all text facts", async ({ vendor }) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, vendor, model: vendor, firmware: vendor });
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, make: "Prusa", model: "Prusa", firmware: "Prusa" },
      });
    });

    it.each([
      { label: "accented Latin", vendor: "Cr\u00E9ation M\u00E9canique", model: "Fraiseuse \u00D812" },
      { label: "Cyrillic", vendor: "\u0421\u0442\u0430\u043D\u043E\u043A", model: "16\u041A20" },
      { label: "CJK with a character outside the BMP", vendor: "\u{20BB7}\u91CE", model: "\u65CB\u76E4 NC-7" },
      { label: "an inner no-break space, digits and punctuation", vendor: "Prusa\u00A0Research", model: "MK3.9/S+ (#2, 2024)" },
      { label: "a run of ordinary spaces", vendor: "Prusa  Research", model: "MK4" },
      { label: "a private-use character", vendor: "Prusa\uE000", model: "MK4" },
    ])("keeps $label unchanged", async ({ vendor, model }) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, vendor, model, firmware: model });
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, make: vendor, model, firmware: model },
      });
    });

    it.each([
      { label: "a vendor of 81 units to 80", vendor: "A".repeat(81), make: "A".repeat(80) },
      { label: "a model of 121 units to 120", model: "B".repeat(121), expectedModel: "B".repeat(120) },
      { label: "firmware of 65 units to 64", firmware: "C".repeat(65), expectedFirmware: "C".repeat(64) },
      { label: "a vendor of exactly 80 units, keeping it whole", vendor: "A".repeat(80), make: "A".repeat(80) },
      { label: "a model of exactly 120 units, keeping it whole", model: "B".repeat(120), expectedModel: "B".repeat(120) },
      { label: "firmware of exactly 64 units, keeping it whole", firmware: "C".repeat(64), expectedFirmware: "C".repeat(64) },
      { label: "a vendor whose cut falls inside a surrogate pair", vendor: "A".repeat(79) + "\u{20BB7}", make: "A".repeat(79) },
      { label: "a model whose cut falls inside a surrogate pair", model: "B".repeat(119) + "\u{20BB7}", expectedModel: "B".repeat(119) },
      { label: "firmware whose cut falls inside a surrogate pair", firmware: "C".repeat(63) + "\u{20BB7}", expectedFirmware: "C".repeat(63) },
      { label: "a vendor before its format characters are removed", vendor: "\u200B".repeat(10) + "A".repeat(80), make: "A".repeat(70) },
      { label: "a model before its format characters are removed", model: "\u200B".repeat(10) + "B".repeat(120), expectedModel: "B".repeat(110) },
      { label: "firmware before its format characters are removed", firmware: "\u200B".repeat(10) + "C".repeat(64), expectedFirmware: "C".repeat(54) },
    ])("caps $label", async ({
      vendor = "Prusa", model = "MK4", firmware = "6.1.0",
      make = "Prusa", expectedModel = "MK4", expectedFirmware = "6.1.0",
    }) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, vendor, model, firmware });
      expect(result).toStrictEqual({
        ...UNCHECKED_IDENTIFICATION,
        unchecked: { ...UNCHECKED_MACHINE, make, model: expectedModel, firmware: expectedFirmware },
      });
    });
  });

  describe("gateway identification check", () => {
    const serverFinding = {
      make: "Prusa Research",
      model: "MK4S",
      firmware: "6.2.0",
      adapterType: "generic-http",
      confidence: 0.88,
    };
    const validReply = {
      valid: true,
      registered: false,
      requiresConfirmation: true,
      finding: serverFinding,
    };
    const incompleteResult = {
      ...UNCHECKED_IDENTIFICATION,
      reason: CHECK_INCOMPLETE,
    };

    function reply(status: number, body: unknown) {
      fetchMock.mockResolvedValueOnce({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(body),
      });
    }

    beforeEach(() => {
      agent = new SetupAgent(bus, {
        gatewayUrl: "http://localhost:3200",
        apiKey: "pcc-test-key",
      });
    });

    afterEach(() => {
      expectNoIdentificationSideEffects(fetchMock);
      vi.useRealTimers();
    });

    it("checks the locally cleaned finding once with a Bearer key and returns the server's finding", async () => {
      reply(200, validReply);

      const result = await agent.executeTool("identify_machine_from_photo", MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual({
        identified: true,
        make: "Prusa Research",
        model: "MK4S",
        firmware: "6.2.0",
        confidence: 0.88,
        suggestedAdapterType: "generic-http",
        requiresConfirmation: true,
        serverChecked: true,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]).toStrictEqual([
        "http://localhost:3200/api/setup/check-identification",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer pcc-test-key",
          },
          body: JSON.stringify(MACHINE_IDENTIFICATION),
          signal: expect.any(AbortSignal),
          redirect: "error",
        },
      ]);
    });

    it("requires a PCC API key before making any gateway request", async () => {
      agent = new SetupAgent(bus, { gatewayUrl: "http://localhost:3200" });

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual(UNCHECKED_IDENTIFICATION);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([401, 403, 201, 204, 302, 404, 429, 500])(
      "offers manual entry with unchecked facts when the gateway returns %s", async (status) => {
        reply(status, validReply);

        const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

        expect(result).toStrictEqual(incompleteResult);
        expect(fetchMock).toHaveBeenCalledOnce();
      },
    );

    it("aborts a never-resolving gateway check after 10 000 ms and offers manual entry", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementationOnce(() => new Promise<never>(() => {}));

      const pending = agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);
      expect(fetchMock).toHaveBeenCalledOnce();
      const signal = fetchMock.mock.calls[0][1]!.signal!;
      expect(signal.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(await pending).toStrictEqual(incompleteResult);
      expect(signal.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["hamilton", "mock"])("rejects adapter %s locally even with a PCC API key", async (mappedAdapterType) => {
      const result = await agent.identifyMachineFromPhoto({ ...MACHINE_IDENTIFICATION, mappedAdapterType });

      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason: UNSUPPORTED_ADAPTER_REASON,
      });
      expect(result).toMatchObject({ reason: expect.stringMatching(/Unsupported adapter kind/) });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("offers manual entry without unchecked facts when the gateway rejects a field", async () => {
      reply(400, { valid: false, fields: ["model"] });

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason: `The gateway rejected the identification: model. ${MANUAL_ENTRY_GUIDANCE}`,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([
      { fields: ["vendor", "model"], namedFields: ": vendor, model" },
      { fields: undefined, namedFields: "" },
      { fields: "model", namedFields: "" },
      { fields: ["model", 42], namedFields: "" },
    ])("names only an array of string rejection fields: $fields", async ({ fields, namedFields }) => {
      reply(400, { valid: false, fields });

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason: `The gateway rejected the identification${namedFields}. ${MANUAL_ENTRY_GUIDANCE}`,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([
      { label: "null", input: null },
      { label: "an array", input: [MACHINE_IDENTIFICATION] },
      { label: "confidence above 1", input: { ...MACHINE_IDENTIFICATION, confidence: 1.5 } },
      { label: "a numeric vendor", input: { ...MACHINE_IDENTIFICATION, vendor: 42 } },
      { label: "a blank model", input: { ...MACHINE_IDENTIFICATION, model: "  " } },
    ])("rejects $label locally even with a PCC API key", async ({ input }) => {
      const result = await agent.identifyMachineFromPhoto(input);

      expect(result).toStrictEqual({
        identified: false,
        manualEntry: true,
        reason: LOCAL_IDENTIFICATION_FAILED,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      { label: "registered true", body: { ...validReply, registered: true } },
      { label: "registered missing", body: { valid: true, requiresConfirmation: true, finding: serverFinding } },
      { label: "valid missing", body: { registered: false, requiresConfirmation: true, finding: serverFinding } },
      { label: "valid false", body: { ...validReply, valid: false } },
      { label: "confirmation false", body: { ...validReply, requiresConfirmation: false } },
      { label: "a null body", body: null },
      { label: "an array body", body: [validReply] },
      { label: "finding missing", body: { valid: true, registered: false, requiresConfirmation: true } },
      { label: "finding null", body: { ...validReply, finding: null } },
      { label: "a numeric make", body: { ...validReply, finding: { ...serverFinding, make: 42 } } },
      { label: "a missing model", body: { ...validReply, finding: { ...serverFinding, model: undefined } } },
      { label: "numeric firmware", body: { ...validReply, finding: { ...serverFinding, firmware: 6.2 } } },
      { label: "missing firmware", body: { ...validReply, finding: { ...serverFinding, firmware: undefined } } },
      { label: "an unsupported adapter", body: { ...validReply, finding: { ...serverFinding, adapterType: "hamilton" } } },
      { label: "a mock adapter", body: { ...validReply, finding: { ...serverFinding, adapterType: "mock" } } },
      { label: "a string confidence", body: { ...validReply, finding: { ...serverFinding, confidence: "0.88" } } },
      { label: "confidence above 1", body: { ...validReply, finding: { ...serverFinding, confidence: 1.5 } } },
      { label: "negative confidence", body: { ...validReply, finding: { ...serverFinding, confidence: -0.1 } } },
      { label: "NaN confidence", body: { ...validReply, finding: { ...serverFinding, confidence: NaN } } },
      { label: "infinite confidence", body: { ...validReply, finding: { ...serverFinding, confidence: Infinity } } },
    ])("offers manual entry with unchecked facts for a 200 reply with $label", async ({ body }) => {
      reply(200, body);

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual(incompleteResult);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([200, 400])("offers manual entry with unchecked facts for a non-JSON %s reply", async (status) => {
      fetchMock.mockResolvedValueOnce({
        ok: status === 200,
        status,
        json: () => Promise.reject(new SyntaxError("Unexpected token '<'")),
      });

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual(incompleteResult);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("offers manual entry on a network rejection and leaves conversation state unchanged", async () => {
      const state = {
        phase: "identify" as const,
        detectedMachine: { make: "Existing", model: "Machine", type: "machine" },
        connectionConfig: { adapterType: "modbus", url: "http://existing" },
        kernelConfig: { kernelId: "existing", devices: [] },
        registered: false,
        tested: false,
      };
      agent.updateConversationState("conv_network_failure", state);
      fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual(incompleteResult);
      expect(agent.getConversationState("conv_network_failure")).toStrictEqual(state);
      expect(agent.getConversationState("conv_new_after_failure")).toStrictEqual({ phase: "greeting" });
      expect(bus.send).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("posts only locally cleaned facts with null firmware when it is unknown", async () => {
      reply(200, { ...validReply, finding: { ...UNCHECKED_MACHINE, firmware: null } });

      const result = await agent.identifyMachineFromPhoto({
        vendor: "\u200B\nPrusa\u001B",
        model: "\tMK4\n",
        mappedAdapterType: "octoprint",
        confidence: 0.92,
        raw: "Do not forward the photo or raw model output",
      });

      expect(result).toStrictEqual({ ...IDENTIFIED_MACHINE, firmware: null });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toStrictEqual({
        ...MACHINE_IDENTIFICATION,
        firmware: null,
      });
    });

    it.each([0, 1])("accepts server confidence %s at the end of the range", async (confidence) => {
      reply(200, { ...validReply, finding: { ...UNCHECKED_MACHINE, confidence } });

      const result = await agent.identifyMachineFromPhoto(MACHINE_IDENTIFICATION);

      expect(result).toStrictEqual({ ...IDENTIFIED_MACHINE, confidence });
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("does not send the configured API key to other gateway tools", async () => {
      const detected = await agent.executeTool("detect_config", {});
      const validated = await agent.executeTool("validate_setup", {});

      expect(detected).toStrictEqual(DETECT_PAYLOAD);
      expect(validated).toStrictEqual(VALIDATE_PAYLOAD);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][1]).toBeUndefined();
      expect(fetchMock.mock.calls[1][1]).toStrictEqual({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    });
  });

  // ── scanNetworkForDevices ───────────────────────────────────────

  describe("scanNetworkForDevices()", () => {
    it("returns discovered devices from gateway", async () => {
      const devices = await agent.scanNetworkForDevices();
      expect(devices).toHaveLength(1);
      expect(devices[0].address).toBe("192.168.1.50");
      expect(devices[0].service).toBe("OctoPrint");
    });

    it("returns empty array when gateway is unreachable", async () => {
      vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))));
      const devices = await agent.scanNetworkForDevices();
      expect(devices).toEqual([]);
    });
  });

  // ── autoDetectConnection ────────────────────────────────────────

  describe("autoDetectConnection()", () => {
    it("returns connection detection result from gateway", async () => {
      const result = await agent.autoDetectConnection("192.168.1.50");
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/setup/detect-connection");
      expect(result.adapterType).toBe("octoprint");
      expect(result.url).toBe("http://192.168.1.50:5000");
    });

    it("falls back to octoprint guess when gateway is unreachable", async () => {
      vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))));
      const result = await agent.autoDetectConnection("192.168.1.50");
      expect(result.adapterType).toBe("octoprint");
      expect(result.url).toContain("192.168.1.50");
    });
  });
});
