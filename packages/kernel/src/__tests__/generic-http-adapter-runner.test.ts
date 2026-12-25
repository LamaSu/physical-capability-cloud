import { testGate, testGrant } from "./helpers/run-gate.js";
/**
 * The ADK HTTP example under the real JobRunner: the runner's own completion check reads
 * getProgress()/getStatus(), so those public reads must never report a run complete
 * before the adapter itself records completion. fetch is stubbed with a scripted device.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTierLadder, type CSD, type EvidenceEvent, type TierLadderV1 } from "@pcc/spec";
import {
  GenericHttpAdapter,
  type GenericHttpAdapterConfig,
} from "../../../adk/src/templates/generic-http-adapter.js";
import type { MachineAdapter } from "../adapters/types.js";
import { EvidenceEmitter } from "../evidence-emitter.js";
import { JobRunner, type JobConfig, type JobResult } from "../job-runner.js";
import { makeKernelEd25519Signer } from "../printer-job.js";

vi.mock("@sentry/node", () => ({
  startSpan: vi.fn().mockImplementation((_opts: unknown, fn: () => unknown) => fn()),
  addBreadcrumb: vi.fn(),
  captureException: vi.fn(),
}));

type RawEvent = Omit<EvidenceEvent, "id" | "hash">;
type Reading = { state: string; percent: number };

const csd = {
  url: "pcc://capabilities/test-liquid-transfer/v1",
  evidence: {
    tier0: {
      description: "Kernel-signed input and completion",
      required: ["method_loaded", "execution_completed"],
      primitives: [{ id: "receipt.kernel_signed", bind: "execution_completed" }],
    },
  },
} as unknown as CSD;

let ladder: TierLadderV1;
beforeAll(async () => {
  vi.useRealTimers();
  ladder = await compileTierLadder(csd);
});

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
  vi.unstubAllGlobals();
});

const respond = (body: unknown) => ({
  ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
}) as Response;

/**
 * A device whose readings advance one step per status read (the adapter's polls),
 * holding the last one. A stop request makes it report idle from then on.
 */
function scriptedDevice(script: Reading[], record?: unknown) {
  const device = { statusReads: 0, stops: 0, stopped: false };
  const current = (): Reading => device.stopped
    ? { state: "ready", percent: script[Math.min(device.statusReads, script.length - 1)].percent }
    : script[Math.min(device.statusReads, script.length - 1)];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
    if (url.endsWith("/start")) return respond({});
    if (url.endsWith("/stop")) {
      device.stops++;
      device.stopped = true;
      return respond({});
    }
    if (url.endsWith("/record")) {
      if (record === undefined) throw new Error("no record");
      return respond(record);
    }
    if (url.endsWith("/progress")) return respond({ percent: current().percent });
    if (url.endsWith("/status")) {
      const reading = current();
      device.statusReads++;
      return respond({ state: reading.state });
    }
    throw new Error(`unexpected device request ${url}`);
  }));
  return device;
}

let serial = 0;
function adapter(overrides: Partial<GenericHttpAdapterConfig> = {}) {
  const http = new GenericHttpAdapter(`http-runner-${++serial}`, {
    baseUrl: "http://device.test",
    kernelId: "kernel-http-runner",
    machineType: "liquid-handler",
    endpoints: {
      status: { method: "GET", path: "/status" },
      progress: { method: "GET", path: "/progress" },
      loadProgram: { method: "POST", path: "/load" },
      start: { method: "POST", path: "/start" },
      stop: { method: "POST", path: "/stop" },
      jobRecord: { method: "POST", path: "/record" },
    },
    statusMapping: { statusField: "state", map: { ready: "idle", running: "busy", error: "error" }, default: "offline" },
    progressMapping: { progressField: "percent" },
    pollIntervalMs: 20,
    requestTimeoutMs: 1_000,
    cancelConfirmMs: 2_000,
    unobservedMs: 200,
    ...overrides,
  });
  disposals.push(() => http.dispose());
  const events: RawEvent[] = [];
  http.onEvidence((event) => events.push(event));
  return { http, events };
}

let jobs = 0;
function run(http: GenericHttpAdapter): Promise<JobResult> {
  const machine = http as unknown as MachineAdapter;
  const inputData = new TextEncoder().encode("liquid protocol");
  const inputHash = `sha256:${createHash("sha256").update(inputData).digest("hex")}` as JobConfig["inputHash"];
  const jobId = `job-http-runner-${++jobs}`;
  const emitter = new EvidenceEmitter("kernel-http-runner", makeKernelEd25519Signer(new Uint8Array(32).fill(7)).signFn);
  const config = { jobId, stepId: "step", inputHash, inputData, tierLadder: ladder, assuranceTier: 0 } as JobConfig;
  return new JobRunner(machine, [], null, emitter, { gate: testGate(), evidenceQuiesceTimeoutMs: 5_000 })
    .run({ ...config, grant: testGrant(machine, jobId, inputHash!) });
}

const terminals = (events: RawEvent[]) => events.filter((event) =>
  event.type === "execution_completed" || event.type === "execution_failed");

describe("GenericHttpAdapter under the real JobRunner", () => {
  it("succeeds only after the device is seen running and then idle, despite stale idle full progress first", async () => {
    const device = scriptedDevice([
      { state: "ready", percent: 100 },
      { state: "running", percent: 30 },
      { state: "running", percent: 100 },
      { state: "ready", percent: 100 },
    ], { deviceJobId: "device-0", outcome: "completed" });
    const { http, events } = adapter({ unobservedMs: 60_000 });
    const result = await run(http);
    expect(result.success, result.error).toBe(true);
    expect(device.statusReads).toBeGreaterThanOrEqual(4);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(terminals(events)[0].payload.record).toBeUndefined();
  });

  it("fails when the device reports error after running at full progress", async () => {
    scriptedDevice([
      { state: "running", percent: 30 },
      { state: "running", percent: 100 },
      { state: "error", percent: 100 },
    ]);
    const { http, events } = adapter();
    const result = await run(http);
    expect(result.success).toBe(false);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { origin: "device" } }]);
    expect(events.some((event) => event.type === "execution_completed")).toBe(false);
  });

  it("fails as cancelled when stop is accepted at full progress and the device then reports idle", async () => {
    const device = scriptedDevice([
      { state: "running", percent: 30 },
      { state: "running", percent: 100 },
    ]);
    const { http, events } = adapter();
    const running = run(http);
    await vi.waitFor(() => expect(device.statusReads).toBeGreaterThanOrEqual(3), { timeout: 5_000, interval: 10 });
    expect(terminals(events)).toEqual([]);
    expect(await http.getProgress()).toBeLessThanOrEqual(99);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    const result = await running;
    expect(result.success).toBe(false);
    expect(device.stops).toBe(1);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { cancelled: true, origin: "device" } }]);
    expect(events.some((event) => event.type === "execution_completed")).toBe(false);
  });

  it.each([
    ["failed", { deviceJobId: "device-1", outcome: "failed" }, false, { origin: "device" }],
    ["cancelled", { deviceJobId: "device-1", outcome: "cancelled" }, false, { cancelled: true }],
    ["no record (not observed)", undefined, false, { reason: "not-observed" }],
    ["completed", { deviceJobId: "device-1", outcome: "completed" }, true, { progress: 100 }],
  ] as const)("resolves a job never seen running from its record: %s", async (_name, record, success, payload) => {
    scriptedDevice([{ state: "ready", percent: 100 }], record);
    const { http, events } = adapter();
    const result = await run(http);
    expect(result.success, result.error).toBe(success);
    expect(terminals(events)).toMatchObject([{
      type: success ? "execution_completed" : "execution_failed", payload,
    }]);
    if (!success) expect(events.some((event) => event.type === "execution_completed")).toBe(false);
  });
});
