import { testGate, testGrant } from "./helpers/run-gate.js";
/**
 * The ADK HTTP example adapter under a real JobRunner: a job that ends between two polls
 * (never seen busy) must give the runner the adapter's outcome. The device reads ready/100
 * (the previous job's snapshot) before any busy reading, so the runner must never return
 * on that stale progress: a record-failed, record-cancelled or not-observed run fails,
 * and only a record-completed or a normally observed run succeeds.
 */

import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compileTierLadder,
  type CSD, type EvidenceBundle, type EvidenceEvent, type SHA256, type TierLadderV1,
} from "@pcc/spec";

import type { MachineAdapter } from "../adapters/types.js";
import { EvidenceEmitter } from "../evidence-emitter.js";
import { JobRunner, type JobResult } from "../job-runner.js";
import {
  GenericHttpAdapter,
  type GenericHttpAdapterConfig,
} from "../../../adk/src/templates/generic-http-adapter.js";

// Plain functions, not vi.fn(), so vi.restoreAllMocks() cannot strip them.
vi.mock("@sentry/node", () => ({
  startSpan: (_opts: unknown, fn: () => unknown) => fn(),
  addBreadcrumb: () => {},
  captureException: () => {},
}));

type Emitted = Omit<EvidenceEvent, "id" | "hash">;

const KERNEL_ID = "kernel-http-runner-test";
const STEP = "step-1";
const INPUT = "liquid protocol";
const INPUT_HASH = `sha256:${createHash("sha256").update(INPUT).digest("hex")}` as SHA256;

let ladder: TierLadderV1;
const csd = {
  url: "pcc://capabilities/test-liquid-transfer/v1",
  evidence: Object.fromEntries([
    ["method_loaded", "execution_completed"],
    ["method_loaded", "execution_completed", "instrument_result"],
  ].map((required, tier) => [`tier${tier}`, {
    description: `Liquid transfer tier ${tier}`, required,
    primitives: [{ id: "receipt.kernel_signed", bind: "execution_completed" }],
  }])),
} as unknown as CSD;

beforeAll(async () => {
  ladder = await compileTierLadder(csd);
});

beforeEach(() => {
  // The tier warning and the test signer warn; keep the output readable.
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const respond = (body: unknown) => ({
  ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
}) as Response;

/**
 * A simulated device: each adapter poll reads progress, then status. The progress read takes
 * the next reading (the last one repeats) and the status read returns that same reading.
 */
function device(options: { readings?: Array<{ state: string; percent: number }>; record?: string }) {
  const readings = options.readings ?? [{ state: "ready", percent: 100 }];
  let polls = 0;
  let current = readings[0];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/load") return respond({ deviceJobId: "device-1" });
    if (path === "/start" || path === "/stop") return respond({});
    if (path === "/record") {
      expect(JSON.parse(String(init?.body))).toEqual({ deviceJobId: "device-1" });
      return respond({ deviceJobId: "device-1", outcome: options.record });
    }
    if (path === "/progress") current = readings[Math.min(polls++, readings.length - 1)];
    return respond(current);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

let serial = 0;
async function runJob(options: { record?: string; withRecord?: boolean; readings?: Array<{ state: string; percent: number }> }) {
  device(options);
  const config: GenericHttpAdapterConfig = {
    baseUrl: "http://device.test",
    kernelId: KERNEL_ID,
    machineType: "liquid-handler",
    endpoints: {
      status: { method: "GET", path: "/status" },
      progress: { method: "GET", path: "/progress" },
      loadProgram: { method: "POST", path: "/load" },
      start: { method: "POST", path: "/start" },
      stop: { method: "POST", path: "/stop" },
      ...(options.withRecord === false ? {} : { jobRecord: { method: "POST" as const, path: "/record" } }),
    },
    statusMapping: { statusField: "state", map: { ready: "idle", running: "busy", error: "error" }, default: "offline" },
    progressMapping: { progressField: "percent" },
    pollIntervalMs: 20,
    requestTimeoutMs: 1_000,
    unobservedMs: 150,
  };
  const http = new GenericHttpAdapter(`http-runner-${++serial}`, config);
  const machine = http as unknown as MachineAdapter;
  const events: Emitted[] = [];
  http.onEvidence((event) => events.push(event));
  const emitter = new EvidenceEmitter(KERNEL_ID);
  const bundles: EvidenceBundle[] = [];
  emitter.onBundle((bundle) => bundles.push(bundle));
  const jobId = `job-http-${serial}`;
  const runner = new JobRunner(machine, [], null, emitter, { gate: testGate() });
  const result: JobResult = await runner.run({
    jobId, stepId: STEP, inputHash: INPUT_HASH, inputData: INPUT, assuranceTier: 1, tierLadder: ladder,
    grant: testGrant(machine, jobId, INPUT_HASH),
  });
  await http.dispose();
  const types = events.map((event) => event.type);
  return { result, events, types, bundles };
}

describe("HTTP example job never seen busy: the JobRunner agrees with the adapter", () => {
  it("a device record of failure fails the run", async () => {
    const { result, events, types } = await runJob({ record: "failed" });
    expect(result.success).toBe(false);
    expect(types).toContain("execution_failed");
    expect(types).not.toContain("execution_completed");
    expect(events.find((event) => event.type === "execution_failed")?.payload)
      .toMatchObject({ error: "Device record reports failure", origin: "device", record: { outcome: "failed" } });
  });

  it("a device record of cancellation fails the run", async () => {
    const { result, events, types } = await runJob({ record: "cancelled" });
    expect(result.success).toBe(false);
    expect(types).not.toContain("execution_completed");
    expect(events.find((event) => event.type === "execution_failed")?.payload)
      .toMatchObject({ cancelled: true, origin: "device", record: { outcome: "cancelled" } });
  });

  it("with no record endpoint, the run ends as not observed and fails", async () => {
    const { result, events, types } = await runJob({ withRecord: false });
    expect(result.success).toBe(false);
    expect(types).not.toContain("execution_completed");
    expect(events.find((event) => event.type === "execution_failed")?.payload)
      .toMatchObject({ reason: "not-observed" });
  });

  it("a device record of completion completes the run, and the bundle holds execution_completed", async () => {
    const { result, types, bundles } = await runJob({ record: "completed" });
    expect(result.success).toBe(true);
    expect(types).toContain("execution_completed");
    expect(types).not.toContain("execution_failed");
    expect(bundles).toHaveLength(1);
    expect(bundles[0].bundleHash).toBe(result.bundleHash);
    const completed = bundles[0].events.filter((event) => event.type === "execution_completed");
    expect(completed).toHaveLength(1);
    expect(completed[0].payload).toMatchObject({ progress: 100, deviceJobId: "device-1", record: { outcome: "completed" } });
  });

  it("a run seen busy and then ready/100 completes normally", async () => {
    const { result, types, bundles } = await runJob({
      withRecord: false,
      readings: [
        { state: "ready", percent: 100 }, { state: "ready", percent: 100 },
        { state: "running", percent: 30 }, { state: "running", percent: 60 },
        { state: "ready", percent: 100 },
      ],
    });
    expect(result.success).toBe(true);
    expect(types).toContain("execution_completed");
    expect(types).not.toContain("execution_failed");
    expect(bundles[0].events.some((event) => event.type === "execution_completed")).toBe(true);
  });
});
