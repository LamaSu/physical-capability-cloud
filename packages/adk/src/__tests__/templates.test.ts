/** Ported from onboard-kit's quiescence suite; fetch is always stubbed. */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EvidenceEvent } from "@pcc/spec";
import {
  GenericCameraAdapter,
  GenericHttpAdapter,
  GenericSensorAdapter,
  type GenericHttpAdapterConfig,
  type GenericSensorConfig,
} from "../templates/index.js";

type Event = Omit<EvidenceEvent, "id" | "hash">;
interface Hooked {
  onEvidence(callback: (event: Event) => void): void;
  quiesceEvidence(): Promise<void>;
}

function record(adapter: Hooked): Event[] {
  const events: Event[] = [];
  adapter.onEvidence(event => events.push(event));
  return events;
}

function ask(adapter: Hooked, events: Event[]) {
  const state: { resolved: boolean; at?: number; seen?: string[] } = { resolved: false };
  void adapter.quiesceEvidence().then(() => {
    state.resolved = true;
    state.at = Date.now();
    state.seen = events.map(event => event.type);
  });
  return state;
}

async function expectIdle(adapter: Hooked): Promise<void> {
  const state = ask(adapter, []);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.resolved).toBe(true);
}

async function expectSilenceAfter(events: Event[]): Promise<void> {
  const emitted = events.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(events.length, "events emitted after the hook resolved").toBe(emitted);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(answer => { resolve = answer; });
  return { promise, resolve };
}

const respond = (body: unknown) => ({
  ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
}) as Response;
const inputData = new Uint8Array([0xef, 0xbb, 0xbf, 0, 0xff, 13, 10, 65]);
const inputHash = `sha256:${createHash("sha256").update(inputData).digest("hex")}`;
const payload = (jobId = "job-q") => ({ jobId, inputHash, inputData: inputData.slice() });
const httpConfig = (mockMode: boolean): GenericHttpAdapterConfig => ({
  baseUrl: "http://device.test",
  kernelId: "kernel-q",
  machineType: "liquid-handler",
  endpoints: {
    status: { method: "GET", path: "/status" },
    progress: { method: "GET", path: "/progress" },
    loadProgram: { method: "POST", path: "/load" },
    start: { method: "POST", path: "/start" },
    stop: { method: "POST", path: "/stop" },
  },
  statusMapping: { statusField: "state", map: { ready: "idle", running: "busy", error: "error" }, default: "idle" },
  progressMapping: { progressField: "percent" },
  pollIntervalMs: 1_000,
  mockMode,
});

async function prepare(http: GenericHttpAdapter) {
  const ack = await http.execute({ type: "prepare", payload: payload() });
  expect(ack).toEqual({ success: true, data: { jobId: "job-q", inputHash, deviceJobId: expect.any(String) } });
  expect(ack.data!.deviceJobId).not.toBe("");
  return ack.data!.deviceJobId;
}

async function start(http: GenericHttpAdapter) {
  const deviceJobId = await prepare(http);
  expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(true);
  return deviceJobId;
}

const sensorConfig: GenericSensorConfig = {
  readingUrl: "http://device.test/reading", kernelId: "kernel-q", channel: "power", unit: "W",
  sensorType: "power_monitor", valueField: "watts", sampleIntervalMs: 1_000,
};
const cameraConfig = {
  captureUrl: "http://device.test/capture", kernelId: "kernel-q", imageHashField: "hash", storageRefField: "url",
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(0);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected device request"); }));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("HTTP prepare/start contract", () => {
  it("stages verified binary bytes without execution and starts only the acknowledged tuple", async () => {
    let stopped = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-staged-1" });
      if (url.endsWith("/start")) {
        expect(JSON.parse(init!.body as string)).toEqual({ deviceJobId: "device-staged-1" });
      }
      if (url.endsWith("/stop")) stopped = true;
      if (url.endsWith("/status")) return respond({ state: stopped ? "ready" : "running" });
      if (url.endsWith("/progress")) return respond({ percent: stopped ? 100 : 0 });
      return respond({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-stage", httpConfig(false));
    const events = record(http);
    expect(http.accepts).toEqual(["prepare", "start", "stop", "status"]);
    expect((await http.execute({ type: "start", payload: payload() })).success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const command = payload();
    const staging = http.execute({ type: "prepare", payload: command });
    command.inputData.fill(88); // caller mutation during hashing cannot alter staged bytes
    expect(await staging).toEqual({ success: true, data: { jobId: "job-q", inputHash, deviceJobId: "device-staged-1" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://device.test/load");
    expect(Array.from(init!.body as Uint8Array)).toEqual(Array.from(inputData));
    expect(events).toEqual([]);
    expect((await http.execute({ type: "start", payload: { jobId: "other", inputHash } })).success).toBe(false);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash: `sha256:${"0".repeat(64)}` } })).success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(true);
    expect(events[0]).toMatchObject({ type: "execution_started", payload: { deviceJobId: "device-staged-1" } });
    await http.execute({ type: "stop" });
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(false);
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    await expectIdle(http);
    expect(events.every(event => event.payload.deviceJobId === "device-staged-1")).toBe(true);
    expect(events.some(event => event.type === "method_loaded")).toBe(false);
    await expectSilenceAfter(events);
  });

  it("rejects missing bytes and bad hashes without requests, and forgets a prior prepare after refusal", async () => {
    const http = new GenericHttpAdapter("http-invalid", httpConfig(true));
    await prepare(http);
    expect((await http.execute({ type: "prepare", payload: { jobId: "bad", inputHash } })).success).toBe(false);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
    for (const badHash of ["", "sha256:abc", `sha256:${"0".repeat(64)}`]) {
      expect((await http.execute({ type: "prepare", payload: { ...payload(), inputHash: badHash } })).success).toBe(false);
    }
    expect((await http.execute({ type: "pause" })).success).toBe(false);
    expect((await http.execute({ type: "load_gcode" } as never)).success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(http);
  });

  it.each([undefined, "", 17])("refuses a staging reply without a non-empty device job id (%s)", async deviceJobId => {
    const fetchMock = vi.fn(async () => respond({ deviceJobId }));
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-bad-ack", httpConfig(false));
    expect((await http.execute({ type: "prepare", payload: payload() })).success).toBe(false);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expectIdle(http);
  });

  it("refuses real preparation without a staging endpoint", async () => {
    const config = httpConfig(false);
    delete config.endpoints.loadProgram;
    const http = new GenericHttpAdapter("http-no-stage", config);
    expect((await http.execute({ type: "prepare", payload: payload() })).success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("HTTP evidence quiescence", () => {
  it("waits for mock completion; all events are mock and bound to the staged job, with no requests", async () => {
    const http = new GenericHttpAdapter("http-mock", httpConfig(true));
    const events = record(http);
    await expectIdle(http);
    const deviceJobId = await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toMatchObject({ resolved: true, at: 10_000 });
    expect(hook.seen?.at(-1)).toBe("execution_completed");
    expect(events.every(event => event.payload.mock === true && event.payload.deviceJobId === deviceJobId)).toBe(true);
    expect(events.some(event => event.type === "method_loaded")).toBe(false);
    expect(await http.getStatus()).toBe("idle");
    expect(await http.getProgress()).toBe(100);
    await http.execute({ type: "status" });
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(http); // second call with nothing new
    await expectSilenceAfter(events);
  });

  it.each([
    ["completes", { percent: 100, state: "ready" }, "execution_completed"],
    ["fails", { percent: 40, state: "error" }, "execution_failed"],
  ] as const)("waits until a real device %s, then stops requests", async (_how, finalState, terminal) => {
    const fetchMock = vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" }
      : Date.now() >= 2_500 ? finalState : { percent: 30, state: "running" }));
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", httpConfig(false));
    const events = record(http);
    const deviceJobId = await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toMatchObject({ resolved: true, at: 3_000 });
    expect(hook.seen?.at(-1)).toBe(terminal);
    expect(events.every(event => event.payload.deviceJobId === deviceJobId)).toBe(true);
    const requests = fetchMock.mock.calls.length;
    await expectIdle(http);
    await expectSilenceAfter(events);
    expect(fetchMock).toHaveBeenCalledTimes(requests);
  });

  it("marks mock cancellation and stops its run without a later completion", async () => {
    const http = new GenericHttpAdapter("http-mock-cancel", httpConfig(true));
    const events = record(http);
    const deviceJobId = await start(http);
    await vi.advanceTimersByTimeAsync(1_000);
    const hook = ask(http, events);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "execution_failed", payload: { deviceJobId, cancelled: true, mock: true },
    });
    expect(events.every(event => event.payload.mock === true)).toBe(true);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(http);
    await expectSilenceAfter(events);
  });

  it("stops polling if an execution-start subscriber throws and start reports failure", async () => {
    const http = new GenericHttpAdapter("http-listener-failure", httpConfig(true));
    const events = record(http);
    http.onEvidence(event => {
      if (event.type === "execution_started") throw new Error("subscriber failed");
    });
    const deviceJobId = await prepare(http);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started", "execution_failed"]);
    expect(events.every(event => event.payload.mock === true && event.payload.deviceJobId === deviceJobId)).toBe(true);
    await expectIdle(http);
    await expectSilenceAfter(events);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("waits for a poll in flight after cancel and suppresses its stale result", async () => {
    const held = deferred<Response>();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return held.promise;
      return respond({ state: "running" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-held-poll", { ...httpConfig(false), cancelConfirmMs: 2_000 });
    const events = record(http);
    await start(http);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/progress"))).toBe(true);
    await http.execute({ type: "stop" });
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(hook.resolved).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook.resolved).toBe(false); // the terminal deadline cannot discard a read in flight
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { deviceJobId: "device-1" } });
    const beforeRelease = [...events];
    held.resolve(respond({ percent: 100, state: "running" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(true);
    expect(events).toEqual(beforeRelease);
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { deviceJobId: "device-1" } });
    const requests = fetchMock.mock.calls.length;
    await expectIdle(http);
    await expectSilenceAfter(events);
    expect(fetchMock).toHaveBeenCalledTimes(requests);
  });

  it("waits for a start command in flight and the execution it starts", async () => {
    const held = deferred<Response>();
    let stopped = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/start")) return held.promise;
      if (url.endsWith("/stop")) stopped = true;
      if (url.endsWith("/status")) return respond({ state: stopped ? "ready" : "running" });
      if (url.endsWith("/progress")) return respond({ percent: stopped ? 100 : 0 });
      return respond({ deviceJobId: "device-1" });
    }));
    const http = new GenericHttpAdapter("http-held-command", httpConfig(false));
    const events = record(http);
    await prepare(http);
    const starting = http.execute({ type: "start", payload: { jobId: "job-q", inputHash } });
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    expect(events).toEqual([]);
    held.resolve(respond({}));
    expect((await starting).success).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(false);
    await http.execute({ type: "stop" });
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(hook.seen).toEqual(["execution_started", "execution_failed"]);
    await expectIdle(http);
    await expectSilenceAfter(events);
  });
});

describe("sensor evidence quiescence", () => {
  it("waits for recording to stop and the last read in flight to emit", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async () => Date.now() >= 2_000 ? held.promise : respond({ watts: 120 })));
    const sensor = new GenericSensorAdapter("sensor-q", sensorConfig);
    const events = record(sensor);
    await expectIdle(sensor);
    await sensor.startRecording("job-q");
    await vi.advanceTimersByTimeAsync(2_000);
    const hook = ask(sensor, events);
    await sensor.stopRecording();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    held.resolve(respond({ watts: 121 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(hook).toMatchObject({ resolved: true, seen: ["power_profile_sample", "power_profile_sample"] });
    await expectIdle(sensor);
    await expectSilenceAfter(events);
  });

  it("drops a replaced recording's held reading instead of contaminating the new job", async () => {
    const held = deferred<Response>();
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async () => ++reads === 1 ? held.promise : respond({ watts: 222 })));
    const sensor = new GenericSensorAdapter("sensor-replace", sensorConfig);
    const events = record(sensor);
    await sensor.startRecording("job-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await sensor.startRecording("job-2");
    held.resolve(respond({ watts: 111 }));
    await vi.advanceTimersByTimeAsync(1_000);
    const summary = await sensor.stopRecording();
    expect((summary.payload.samples as Array<{ value: number }>).map(sample => sample.value)).toEqual([222]);
    expect(events.map(event => event.payload.jobId)).toEqual(["job-2"]);
    await expectIdle(sensor);
    await expectSilenceAfter(events);
  });

  it("marks mock samples and summary, without fetching", async () => {
    const sensor = new GenericSensorAdapter("sensor-mock", { ...sensorConfig, mockMode: true });
    const events = record(sensor);
    await sensor.getCurrentReading();
    await sensor.startRecording("job-mock");
    await vi.advanceTimersByTimeAsync(2_000);
    const summary = await sensor.stopRecording();
    expect(events).toHaveLength(2);
    expect([...events, summary].every(event => event.payload.mock === true)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(sensor);
    await expectIdle(sensor);
    await expectSilenceAfter(events);
  });
});

describe("camera evidence quiescence", () => {
  it("waits for a capture in flight to emit", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => held.promise));
    const camera = new GenericCameraAdapter("camera-q", cameraConfig);
    const events = record(camera);
    await expectIdle(camera);
    const capturing = camera.captureSnapshot();
    const hook = ask(camera, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    held.resolve(respond({ hash: "sha256:abc", url: "https://images.test/abc.png" }));
    await capturing;
    await vi.advanceTimersByTimeAsync(0);
    expect(hook).toMatchObject({ resolved: true, seen: ["camera_snapshot"] });
    await expectIdle(camera);
    await expectSilenceAfter(events);
  });

  it("waits for the inspection command after the capture request completes", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => url.endsWith("/inspect")
      ? held.promise : Promise.resolve(respond({ hash: "sha256:abc", url: "https://images.test/abc.png" }))));
    const camera = new GenericCameraAdapter("camera-inspect", { ...cameraConfig, inspectUrl: "http://device.test/inspect" });
    const events = record(camera);
    const inspecting = camera.runInspection("sha256:reference");
    const hook = ask(camera, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events.map(event => event.type)).toEqual(["camera_snapshot"]);
    expect(hook.resolved).toBe(false);
    held.resolve(respond({ passed: true, confidence: 0.99, findings: [] }));
    await inspecting;
    await vi.advanceTimersByTimeAsync(0);
    expect(hook).toMatchObject({ resolved: true, seen: ["camera_snapshot", "cv_inspection_result"] });
    await expectIdle(camera);
    await expectSilenceAfter(events);
  });

  it("marks every mock capture and inspection event without fetching", async () => {
    const camera = new GenericCameraAdapter("camera-mock", { ...cameraConfig, mockMode: true, mockPassRate: 1 });
    const events = record(camera);
    await camera.captureSnapshot();
    expect((await camera.runInspection()).passed).toBe(true);
    expect(events.map(event => event.type)).toEqual(["camera_snapshot", "camera_snapshot", "cv_inspection_result"]);
    expect(events.every(event => event.payload.mock === true)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(camera);
    await expectIdle(camera);
    await expectSilenceAfter(events);
  });
});

const terminals = (events: Event[]) => events.filter(event =>
  event.type === "execution_completed" || event.type === "execution_failed");
const refused = () => ({ ...respond({}), ok: false, status: 409 }) as Response;

// Short cancel confirmation makes accidental read-triggered deadlines observable.
const boundedHttpConfig = (): GenericHttpAdapterConfig => ({
  ...httpConfig(false), requestTimeoutMs: 500, cancelConfirmMs: 2_000,
});

const unreadableProgressCases = ["404", "204", "null", "absent", "blank", "nonnumeric", "failed", "timed-out"] as const;
type UnreadableProgress = typeof unreadableProgressCases[number];

function unreadableProgress(problem: UnreadableProgress): Response | Promise<Response> {
  if (problem === "404") return { ...respond({}), ok: false, status: 404 } as Response;
  if (problem === "204") return { ...respond({}), status: 204, text: async () => "" } as Response;
  if (problem === "failed") throw new Error("connection lost");
  if (problem === "timed-out") return new Promise<Response>(() => {});
  return respond(problem === "absent" ? {} : {
    percent: problem === "null" ? null : problem === "blank" ? "  " : "unknown",
  });
}

describe("HTTP terminal states need a fresh attempt", () => {
  it("does not count a failed status read as live before stale idle full progress", async () => {
    let observation = { state: "ready", percent: 100 };
    let failedStatus = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/status") && !failedStatus) {
        failedStatus = true;
        throw new Error("connection lost");
      }
      return respond(observation);
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-failed-status-before-idle", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(failedStatus).toBe(true);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/status"))).toHaveLength(10);

    observation = { state: "running", percent: 40 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("does not count an unmapped status with idle default as live", async () => {
    let observation = { state: "unknown", percent: 100 };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : observation)));
    const config = boundedHttpConfig();
    config.statusMapping.default = "idle";
    const http = new GenericHttpAdapter("http-unmapped-before-idle", config);
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);

    observation = { state: "running", percent: 40 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("requires its own mapped live observation for a second job after stale idle and a failed read", async () => {
    let observation = { state: "running", percent: 40 };
    let failStatus = false;
    let jobs = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: `device-${++jobs}` });
      if (url.endsWith("/status") && failStatus) {
        failStatus = false;
        throw new Error("connection lost");
      }
      return respond(observation);
    }));
    const http = new GenericHttpAdapter("http-second-job-stale-progress", boundedHttpConfig());
    const firstEvents = record(http);
    await start(http);
    await vi.advanceTimersByTimeAsync(1_000);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(firstEvents)).toMatchObject([{
      type: "execution_completed", payload: { deviceJobId: "device-1", progress: 100 },
    }]);
    await expectIdle(http);

    const events = record(http);
    expect(await http.execute({ type: "prepare", payload: payload("job-two") })).toMatchObject({
      success: true, data: { jobId: "job-two", deviceJobId: "device-2" },
    });
    expect((await http.execute({ type: "start", payload: { jobId: "job-two", inputHash } })).success).toBe(true);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);

    failStatus = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failStatus).toBe(false);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    observation = { state: "running", percent: 40 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{
      type: "execution_completed", payload: { deviceJobId: "device-2", progress: 100 },
    }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("confirms an accepted stop after a failed status read with unreadable progress", async () => {
    let failedStatus = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return unreadableProgress("404");
      if (url.endsWith("/status") && !failedStatus) {
        failedStatus = true;
        throw new Error("connection lost");
      }
      return respond({ state: "ready" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-stop-after-failed-status", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(failedStatus).toBe(true);
    expect(terminals(events)).toEqual([]);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/stop"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { cancelled: true, origin: "device" },
    }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("ignores stale full progress until this run is observed live", async () => {
    let observation = { state: "ready", percent: 100 };
    const fetchMock = vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : observation));
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-stale-full-progress", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/status"))).toHaveLength(10);

    observation = { state: "running", percent: 40 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "execution_progress", payload: { progress: 40 } });
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  const maintenanceHttpConfig = (): GenericHttpAdapterConfig => {
    const config = boundedHttpConfig();
    return {
      ...config,
      statusMapping: {
        ...config.statusMapping,
        map: { ready: "idle", running: "busy", error: "error", down: "maintenance", away: "offline" },
      },
    };
  };

  it.each([["down", "maintenance"], ["away", "offline"]])(
    "does not count a mapped %s (%s) status as live before stale idle full progress",
    async (state) => {
      let observation = { state, percent: 100 };
      vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
        ? { deviceJobId: "device-1" } : observation)));
      const http = new GenericHttpAdapter(`http-${state}-before-idle`, maintenanceHttpConfig());
      const events = record(http);
      await start(http);
      const hook = ask(http, events);

      await vi.advanceTimersByTimeAsync(2_000);
      observation = { state: "ready", percent: 100 };
      await vi.advanceTimersByTimeAsync(8_000);
      expect(terminals(events)).toEqual([]);
      expect(events.map(event => event.type)).toEqual(["execution_started"]);
      expect(hook.resolved).toBe(false);
      expect(events.some(event => event.type === "execution_completed")).toBe(false);

      observation = { state: "running", percent: 40 };
      await vi.advanceTimersByTimeAsync(1_000);
      observation = { state: "ready", percent: 100 };
      await vi.advanceTimersByTimeAsync(1_000);
      const completed = events.filter(event => event.type === "execution_completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ payload: { progress: 100 } });
      expect(hook.resolved).toBe(true);
      await expectSilenceAfter(events);
    },
  );

  it("does not end the run on a maintenance status after a live observation", async () => {
    let observation = { state: "running", percent: 40 };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : observation)));
    const http = new GenericHttpAdapter("http-maintenance-after-live", maintenanceHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    observation = { state: "down", percent: 100 };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "execution_progress", payload: { progress: 100 } });

    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("accepts new work once the device reports itself idle after completing", async () => {
    let observation = { state: "running", percent: 40 };
    let jobs = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: `device-${++jobs}` } : observation)));
    const http = new GenericHttpAdapter("http-idle-available-again", maintenanceHttpConfig());
    const events = record(http);
    await start(http);

    await vi.advanceTimersByTimeAsync(1_000);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    await expectIdle(http);

    const ack = await http.execute({ type: "prepare", payload: payload("job-next") });
    expect(ack.success).toBe(true);
    expect(ack.busy).toBeUndefined();
  });

  it("confirms an accepted stop despite stale full progress before any live observation", async () => {
    const fetchMock = vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : { state: "ready", percent: 100 }));
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-stale-full-progress-stop", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/stop"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { cancelled: true, origin: "device" },
    }]);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("fails a mapped error on the first poll even without progress", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return unreadableProgress("404");
      return respond({ state: "error" });
    }));
    const http = new GenericHttpAdapter("http-first-poll-error", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { error: "Device reported error status", origin: "device" },
    }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("completes after a fresh running observation followed by idle full progress", async () => {
    let observation = { state: "running", percent: 40 };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : observation)));
    const http = new GenericHttpAdapter("http-fresh-success", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it("does not borrow stale full progress when later idle polls have no progress", async () => {
    let stale = true;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return stale ? respond({ percent: 100 }) : unreadableProgress("404");
      return respond({ state: "ready" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-stale-then-no-progress", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    stale = false;
    await vi.advanceTimersByTimeAsync(9_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/status"))).toHaveLength(10);
  });
});

describe("HTTP uncertain observations and commands", () => {
  it("fails a mapped device error even at full progress", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : { state: "error", percent: 100 })));
    const http = new GenericHttpAdapter("http-error-at-full-progress", boundedHttpConfig());
    const events = record(http);
    const deviceJobId = await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { deviceJobId, progress: 100, origin: "device" },
    }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it.each(unreadableProgressCases)("observes a device error despite %s progress and settles failed evidence", async problem => {
    let error = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return error ? unreadableProgress(problem) : respond({ percent: 40 });
      return respond({ state: error ? "error" : "running" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-error-without-progress", boundedHttpConfig());
    const events = record(http);
    const deviceJobId = await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    error = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/status"))).toHaveLength(2);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { deviceJobId, progress: 40, origin: "device", error: "Device reported error status" },
    }]);
    expect(hook.resolved).toBe(true);
    expect(hook.seen?.at(-1)).toBe("execution_failed");
    expect(events.every(event => event.payload.deviceJobId === deviceJobId)).toBe(true);
    await prepare(http);
    await expectSilenceAfter(events);
  });

  it.each(unreadableProgressCases)("reads running status on every poll despite continuous %s progress, preserving the last report", async problem => {
    let unreadable = false;
    let state = "running";
    let progress = 40;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return unreadable ? unreadableProgress(problem) : respond({ percent: progress });
      return respond({ state });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-running-without-progress", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    unreadable = true;
    await vi.advanceTimersByTimeAsync(5_500);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/progress"))).toHaveLength(6);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/status"))).toHaveLength(6);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(await http.execute({ type: "prepare", payload: payload() })).toMatchObject({ success: false, busy: true });
    unreadable = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(events.filter(event => event.type === "execution_progress").map(event => event.payload.progress)).toEqual([40]);
    progress = 100;
    state = "ready";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it.each([
    [0, false, "execution_failed"],
    [40, false, "execution_failed"], [100, false, "execution_completed"],
    [0, true, "execution_failed"],
    [40, true, "execution_failed"], [100, true, "execution_completed"],
  ] as const)("uses last progress %s when idle has no progress, including after failed status (%s)", async (progress, failedStatus, terminal) => {
    let idle = false;
    let failStatus = failedStatus;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return idle || progress === 0 ? unreadableProgress("404") : respond({ percent: progress });
      if (url.endsWith("/status") && failStatus) {
        failStatus = false;
        throw new Error("connection lost");
      }
      return respond({ state: idle ? "ready" : "running" });
    }));
    const http = new GenericHttpAdapter("http-idle-without-progress", boundedHttpConfig());
    const events = record(http);
    const deviceJobId = await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    if (failedStatus) {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(terminals(events)).toEqual([]);
      expect(hook.resolved).toBe(false);
    }
    idle = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: terminal, payload: { deviceJobId, progress } }]);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it.each([
    "failed status", "failed progress", "timed-out status", "timed-out progress",
    "null progress", "absent progress", "blank progress", "nonnumeric progress",
  ])("keeps polling after one %s, beyond cancel confirmation, until the device ends", async problem => {
    const held = deferred<Response>();
    let progress = 40;
    let state = "running";
    let troubled = false;
    let reads = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      const reading = url.endsWith("/status") || url.endsWith("/progress");
      if (!reading) return respond({});
      reads++;
      const target = problem.endsWith("status") ? "/status" : "/progress";
      if (!troubled && url.endsWith(target)) {
        troubled = true;
        if (problem.startsWith("failed")) throw new Error("connection lost");
        if (problem.startsWith("timed-out")) return held.promise;
        return respond(problem === "absent progress" ? {} : {
          percent: problem === "null progress" ? null : problem === "blank progress" ? "  " : "unknown",
        });
      }
      return respond({ percent: progress, state });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(troubled).toBe(true);
    expect(reads).toBeGreaterThan(4);
    expect(hook.resolved).toBe(false);
    expect(terminals(events)).toEqual([]);
    expect(await http.execute({ type: "prepare", payload: payload() })).toMatchObject({ success: false, busy: true });
    expect(events.some(event => event.type === "execution_progress")).toBe(true); // recovered
    progress = 100;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminals(events)).toEqual([]); // full progress on a busy machine is not terminal
    held.resolve(respond({ percent: 100, state: "ready" })); // stale timeout cannot end it either
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(false);
    state = "ready";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { deviceJobId: "device-1" } }]);
    await expectIdle(http);
    await expectSilenceAfter(events);
  });

  it.each(["idle", "busy", "offline", "error"] as const)("uses unmapped status default %s without treating it as a device end", async fallback => {
    let state = "unknown";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : { state, percent: 100 })));
    const config = boundedHttpConfig();
    config.statusMapping.default = fallback;
    const http = new GenericHttpAdapter("http-real", config);
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    for (const unknown of ["unknown", "toString", "__proto__"]) {
      state = unknown;
      // An active run reads busy publicly, whatever the device's status reads.
      expect(await http.getStatus()).toBe("busy");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(terminals(events)).toEqual([]);
      expect(hook.resolved).toBe(false);
    }
    state = "running";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    state = "ready";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toHaveLength(1);
    expect(hook.resolved).toBe(true);
  });

  it.each(["pause", "resume"] as const)("keeps the run after a refused %s and a failed read-only status command", async type => {
    let state = "running";
    let failedReads = false;
    const config = boundedHttpConfig();
    config.endpoints.pause = { method: "POST", path: "/pause" };
    config.endpoints.resume = { method: "POST", path: "/resume" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/pause") || url.endsWith("/resume")) return refused();
      if (failedReads && (url.endsWith("/status") || url.endsWith("/progress"))) throw new Error("connection lost");
      return respond({ state, percent: 40 });
    }));
    const http = new GenericHttpAdapter("http-real", config);
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    expect((await http.execute({ type })).success).toBe(false);
    failedReads = true;
    expect(await http.execute({ type: "status" })).toEqual({ success: true, data: { status: "busy", progress: 0 } });
    failedReads = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    expect(terminals(events)).toEqual([]);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    state = "ready";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { cancelled: true, origin: "device" } }]);
  });

  it.each(["connection lost", "timeout"])("keeps a start uncertain after %s, without a deadline, and still delivers stop", async problem => {
    const held = deferred<Response>();
    let state = "running";
    let stops = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/start")) {
        if (problem === "timeout") return held.promise;
        throw new Error("connection lost");
      }
      if (url.endsWith("/stop")) stops++;
      return respond({ percent: 40, state });
    }));
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await prepare(http);
    const starting = http.execute({ type: "start", payload: { jobId: "job-q", inputHash } });
    await vi.advanceTimersByTimeAsync(500);
    expect((await starting).success).toBe(false);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    expect(terminals(events)).toEqual([]);
    expect(events.some(event => event.type === "execution_started")).toBe(false);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    expect(stops).toBe(1);
    held.resolve(respond({}));
    state = "ready";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(terminals(events)).toHaveLength(1);
  });

  it("returns public read fallbacks on failed and timed-out requests without rejecting", async () => {
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection lost"); }));
    await expect(http.getStatus()).resolves.toBe("offline");
    await expect(http.getProgress()).resolves.toBe(0);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const status = expect(http.getStatus()).resolves.toBe("offline");
    const progress = expect(http.getProgress()).resolves.toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([status, progress]);
    for (const percent of [null, undefined, " ", "unknown", false]) {
      vi.stubGlobal("fetch", vi.fn(async () => respond({ percent })));
      await expect(http.getProgress()).resolves.toBe(0);
    }
    await expectIdle(http);
  });
});

describe("HTTP stop delivery", () => {
  it.each(["404", "204", "null", "absent"] as const)("confirms accepted cancellation when idle has %s progress and permits later prepare", async problem => {
    let stopped = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/stop")) stopped = true;
      if (url.endsWith("/progress")) return stopped ? unreadableProgress(problem) : respond({ percent: 40 });
      return respond({ state: stopped ? "ready" : "running" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-stop-without-progress", boundedHttpConfig());
    const events = record(http);
    const deviceJobId = await start(http);
    await vi.advanceTimersByTimeAsync(1_000);
    const hook = ask(http, events);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(hook.resolved).toBe(false);
    expect(terminals(events)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toMatchObject({ resolved: true, at: 2_000 });
    expect(hook.seen?.at(-1)).toBe("execution_failed");
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { deviceJobId, cancelled: true, progress: 40, origin: "device" },
    }]);
    expect(events.every(event => event.payload.deviceJobId === deviceJobId)).toBe(true);
    await prepare(http);
    const requests = fetchMock.mock.calls.length;
    await expectSilenceAfter(events);
    expect(fetchMock).toHaveBeenCalledTimes(requests);
    expect(terminals(events)).toHaveLength(1);
    expect(terminals(events)[0].payload.reason).not.toBe("cancel-unconfirmed");
  });

  it("keeps a failed stop visible, keeps polling without a deadline, and sends a successful retry", async () => {
    let stops = 0;
    let state = "running";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/stop")) {
        expect(JSON.parse(init!.body as string)).toEqual({ deviceJobId: "device-1" });
        if (++stops === 1) return refused();
      }
      return respond({ state, percent: 40 });
    }));
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    expect((await http.execute({ type: "stop" })).success).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    expect(terminals(events)).toEqual([]);
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    expect(stops).toBe(2);
    expect(hook.resolved).toBe(false);
    state = "ready";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(terminals(events)).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it("keeps the accepted-stop deadline through healthy busy reads and sends stops again after it expires", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : { state: "running", percent: 40 }));
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await http.execute({ type: "stop" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    await http.execute({ type: "stop" }); // retries cannot postpone confirmation
    await vi.advanceTimersByTimeAsync(999);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { reason: "cancel-unconfirmed", origin: "device" } }]);
    expect(hook.resolved).toBe(true);
    expect(await http.execute({ type: "prepare", payload: payload() })).toMatchObject({ success: false, busy: true });
    expect(await http.execute({ type: "stop" })).toEqual({ success: true, message: "Stopped" });
    const calls = fetchMock.mock.calls.filter(([url]) => url.endsWith("/stop"));
    expect(calls).toHaveLength(3);
    for (const [, init] of calls) expect(JSON.parse(init!.body as string)).toEqual({ deviceJobId: "device-1" });
    await expectSilenceAfter(events);
    expect(terminals(events)).toHaveLength(1);
  });

  it.each(["accepted", "connection lost", "timeout"])("sends stop after a slow start settles (%s), matching its acknowledgement", async outcome => {
    const held = deferred<Response>();
    const calls: string[] = [];
    let state = "running";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/start")) {
        const response = await held.promise;
        if (outcome === "connection lost") throw new Error("connection lost");
        return response;
      }
      return respond({ state, percent: 40 });
    }));
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await prepare(http);
    const starting = http.execute({ type: "start", payload: { jobId: "job-q", inputHash } });
    const stopping = http.execute({ type: "stop" });
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toEqual(["/load", "/start"]);
    expect(events).toEqual([]);
    if (outcome === "timeout") await vi.advanceTimersByTimeAsync(1);
    else held.resolve(respond({}));
    expect((await starting).success).toBe(outcome === "accepted");
    expect(await stopping).toEqual({ success: true, message: "Stopped" });
    expect(calls.slice(0, 3)).toEqual(["/load", "/start", "/stop"]);
    expect(events.map(event => event.type)).toEqual(outcome === "accepted" ? ["execution_started"] : []);
    expect(hook.resolved).toBe(false);
    state = "ready";
    held.resolve(respond({}));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(terminals(events)).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it("delivers stop after a slow prepare and with no local run", async () => {
    const held = deferred<Response>();
    const staged = deferred<void>();
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/load")) { staged.resolve(); return held.promise; }
      return respond({});
    }));
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    await http.execute({ type: "stop" });
    expect(calls).toEqual(["/stop"]);
    const preparing = http.execute({ type: "prepare", payload: payload() });
    await staged.promise;
    const stopping = http.execute({ type: "stop" });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["/stop", "/load"]);
    held.resolve(respond({ deviceJobId: "device-1" }));
    expect((await preparing).success).toBe(true);
    expect((await stopping).success).toBe(true);
    expect(calls).toEqual(["/stop", "/load", "/stop"]);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
    await expectIdle(http);
  });
});

describe("HTTP mock compatibility and disposal", () => {
  it("answers Already stopped after mock prepare before start, without an event", async () => {
    const http = new GenericHttpAdapter("http-mock", httpConfig(true));
    const events = record(http);
    await prepare(http);
    expect(await http.execute({ type: "stop" })).toEqual({ success: true, message: "Already stopped" });
    expect(events).toEqual([]);
    await prepare(http); // remains reusable
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(http);
  });

  it("answers busy for stop during mock preparation", async () => {
    const held = deferred<ArrayBuffer>();
    vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementationOnce(() => held.promise);
    const http = new GenericHttpAdapter("http-mock", httpConfig(true));
    const events = record(http);
    const preparing = http.execute({ type: "prepare", payload: payload() });
    expect(await http.execute({ type: "stop" })).toMatchObject({ success: false, busy: true });
    held.resolve(Uint8Array.from(Buffer.from(inputHash.slice(7), "hex")).buffer);
    expect((await preparing).success).toBe(true);
    expect(events).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    await expectIdle(http);
    vi.restoreAllMocks();
  });

  it("preserves an accepted stop's terminal deadline while disposing", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => respond(url.endsWith("/load")
      ? { deviceJobId: "device-1" } : { state: "running", percent: 40 })));
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await start(http);
    await http.execute({ type: "stop" });
    const hook = ask(http, events);
    let disposed = false;
    const disposing = http.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    expect(terminals(events)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await disposing;
    expect(hook.resolved).toBe(true);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { reason: "cancel-unconfirmed" } }]);
    await expectIdle(http);
    await expectSilenceAfter(events);
  });

  it.each(["fetch", "body"])("bounds HTTP disposal during a stalled %s without inventing a device end", async stage => {
    const held = deferred<Response>();
    const body = deferred<string>();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) {
        signal = init?.signal as AbortSignal;
        return stage === "fetch" ? held.promise : { ...respond({}), text: () => body.promise } as Response;
      }
      return respond({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", boundedHttpConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    let disposed = false;
    void http.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(500);
    expect(disposed).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(hook.resolved).toBe(false); // disposal is no terminal physical observation
    expect(terminals(events)).toEqual([]);
    held.resolve(respond({ percent: 100, state: "ready" }));
    body.resolve(JSON.stringify({ percent: 100, state: "ready" }));
    await expectSilenceAfter(events);
    expect(hook.resolved).toBe(false);
    expect((await http.execute({ type: "stop" })).success).toBe(false);
  });
});

// A job can start and end between two polls; the device's own record must resolve it.
interface ShortJobDevice {
  observation: { state: string; percent?: number };
  record?: unknown | (() => unknown);
}

function shortJobFetch(device: ShortJobDevice) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
    if (url.endsWith("/record")) {
      expect(JSON.parse(String(init?.body))).toEqual({ deviceJobId: "device-1" });
      const answer = typeof device.record === "function" ? (device.record as () => unknown)() : device.record;
      if (answer === undefined) throw new Error("record unavailable");
      return respond(answer);
    }
    if (url.endsWith("/start") || url.endsWith("/stop")) return respond({});
    return respond(device.observation);
  });
}

const shortJobConfig = (jobRecord = true): GenericHttpAdapterConfig => {
  const config = boundedHttpConfig();
  return {
    ...config,
    unobservedMs: 5_000,
    endpoints: { ...config.endpoints, ...(jobRecord ? { jobRecord: { method: "POST" as const, path: "/record" } } : {}) },
    statusMapping: {
      ...config.statusMapping,
      map: { ready: "idle", running: "busy", error: "error", down: "maintenance", away: "offline" },
    },
  };
};

describe("HTTP short jobs resolve from the device record or end not observed", () => {
  it("completes from this job's completed record after idle full progress, carrying the record", async () => {
    const device: ShortJobDevice = {
      observation: { state: "ready", percent: 100 },
      record: { deviceJobId: "device-1", outcome: "completed" },
    };
    const fetchMock = shortJobFetch(device);
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-short-completed", shortJobConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    expect(await http.getProgress()).toBe(0);

    await vi.advanceTimersByTimeAsync(1_000);
    const completed = events.filter(event => event.type === "execution_completed");
    expect(completed).toHaveLength(1);
    expect(terminals(events)).toMatchObject([{
      type: "execution_completed",
      payload: { deviceJobId: "device-1", progress: 100, record: { deviceJobId: "device-1", outcome: "completed" } },
    }]);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/record"))).toHaveLength(1);
    expect(hook.resolved).toBe(true);
    expect(await http.getProgress()).toBe(100);
    await expectSilenceAfter(events);
  });

  it.each([
    ["failed", { origin: "device" }],
    ["cancelled", { cancelled: true, origin: "device" }],
  ] as const)("fails from this job's %s record", async (outcome, marks) => {
    vi.stubGlobal("fetch", shortJobFetch({
      observation: { state: "ready", percent: 100 }, record: { deviceJobId: "device-1", outcome },
    }));
    const http = new GenericHttpAdapter(`http-short-${outcome}`, shortJobConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { ...marks, record: { deviceJobId: "device-1", outcome } },
    }]);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
    expect(hook.resolved).toBe(true);
    expect(await http.getProgress()).toBeLessThanOrEqual(99);
    await expectSilenceAfter(events);
  });

  it.each([
    ["another job's record", { deviceJobId: "device-0", outcome: "completed" }],
    ["an unknown outcome", { deviceJobId: "device-1", outcome: "done" }],
    ["a failing record endpoint", undefined],
    ["a non-object record", ["completed"]],
  ] as const)("treats %s as no record, then ends not observed after unobservedMs", async (_name, answer) => {
    const fetchMock = shortJobFetch({ observation: { state: "ready", percent: 100 }, record: answer });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-short-no-record", shortJobConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    // The clock starts at the first idle reading (t=1s): nothing ends before t=6s.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/record")).length).toBeGreaterThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { reason: "not-observed" } }]);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
    expect(hook.resolved).toBe(true);
    expect(await http.getProgress()).toBeLessThanOrEqual(99);
    // Not a confirmed device end: the binding stays, so stop still names the device job.
    const stop = await http.execute({ type: "stop" });
    expect(stop.success).toBe(true);
    const stopCall = fetchMock.mock.calls.find(([url]) => url.endsWith("/stop"))!;
    expect(JSON.parse(String(stopCall[1]?.body))).toEqual({ deviceJobId: "device-1" });
    await expectSilenceAfter(events);
  });

  it("ends not observed after unobservedMs with no jobRecord endpoint", async () => {
    const fetchMock = shortJobFetch({ observation: { state: "ready", percent: 100 } });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-short-no-endpoint", shortJobConfig(false));
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(terminals(events)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { reason: "not-observed" } }]);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/record"))).toBe(false);
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
  });

  it.each(["down", "away"])("never starts the clock on a %s (maintenance/offline) reading", async state => {
    const fetchMock = shortJobFetch({ observation: { state, percent: 100 } });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter(`http-short-${state}`, shortJobConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/record"))).toBe(false);
  });

  it("clears the clock on a busy reading, so a later idle resolves from progress", async () => {
    const device: ShortJobDevice = { observation: { state: "ready", percent: 100 } };
    const fetchMock = shortJobFetch(device);
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-short-busy-clears", shortJobConfig());
    const events = record(http);
    await start(http);

    await vi.advanceTimersByTimeAsync(4_000);
    device.observation = { state: "running", percent: 30 };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminals(events)).toEqual([]);
    device.observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(terminals(events)[0].payload.record).toBeUndefined();
  });

  it("caps public progress below 100 while running, then reads 100 only after completion", async () => {
    const device: ShortJobDevice = { observation: { state: "running", percent: 30 } };
    vi.stubGlobal("fetch", shortJobFetch(device));
    const http = new GenericHttpAdapter("http-capped-progress", shortJobConfig());
    const events = record(http);
    await start(http);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await http.getStatus()).toBe("busy");
    expect(await http.getProgress()).toBe(30);
    device.observation = { state: "running", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toEqual([]);
    expect(await http.getStatus()).toBe("busy");
    expect(await http.getProgress()).toBeLessThanOrEqual(99);
    expect(await http.execute({ type: "status" })).toMatchObject({ data: { status: "busy", progress: 99 } });

    device.observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(await http.getProgress()).toBe(100);
    expect(await http.getStatus()).toBe("idle");
  });

  it("keeps public progress below 100 after a mapped error that followed full progress", async () => {
    const device: ShortJobDevice = { observation: { state: "running", percent: 100 } };
    vi.stubGlobal("fetch", shortJobFetch(device));
    const http = new GenericHttpAdapter("http-capped-after-error", shortJobConfig());
    const events = record(http);
    await start(http);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await http.getProgress()).toBeLessThanOrEqual(99);
    device.observation = { state: "error", percent: 100 };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminals(events)).toMatchObject([{ type: "execution_failed", payload: { origin: "device" } }]);
    expect(await http.getProgress()).toBeLessThanOrEqual(99);
    expect(await http.getStatus()).toBe("error");
  });
});

// The not-observed deadline is a timer armed by the first idle reading, not a later reading.
const fastShortJobConfig = (jobRecord = true): GenericHttpAdapterConfig => ({
  ...shortJobConfig(jobRecord), unobservedMs: 200, pollIntervalMs: 20,
});

describe("HTTP not-observed deadline fires on its own timer", () => {
  it.each([
    ["a failed status read", "failed"],
    ["an unmapped status value", "warming"],
    ["a mapped offline reading", "away"],
    ["a mapped maintenance reading", "down"],
  ] as const)("ends not observed after one idle reading followed by %s held", async (_name, second) => {
    const device: ShortJobDevice = { observation: { state: "ready", percent: 100 } };
    let failStatus = false;
    const answer = shortJobFetch(device);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (failStatus && url.endsWith("/status")) throw new Error("connection lost");
      return answer(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    // A failing jobRecord endpoint: no record ever resolves the run.
    const http = new GenericHttpAdapter(`http-unobserved-${second}`, fastShortJobConfig());
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    // The first poll (t=20) reads mapped idle and arms the deadline; then the second reading holds.
    await vi.advanceTimersByTimeAsync(20);
    if (second === "failed") failStatus = true;
    else device.observation = { state: second, percent: 100 };
    await vi.advanceTimersByTimeAsync(180);
    expect(terminals(events)).toEqual([]);
    expect(hook.resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(40);
    expect(terminals(events)).toMatchObject([{
      type: "execution_failed", payload: { deviceJobId: "device-1", reason: "not-observed", origin: "kernel" },
    }]);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
    expect(hook.resolved).toBe(true);
    expect(hook.at).toBeGreaterThanOrEqual(200);
    expect(hook.at).toBeLessThanOrEqual(240);
    await http.quiesceEvidence();
    // Only the idle reading asked for the record; the held readings never did.
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/record"))).toHaveLength(1);

    // Not a confirmed device end: stop still reaches the retained device job.
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    const stopCalls = fetchMock.mock.calls.filter(([url]) => url.endsWith("/stop"));
    expect(stopCalls).toHaveLength(1);
    expect(JSON.parse(String(stopCalls[0][1]?.body))).toEqual({ deviceJobId: "device-1" });
    await expectSilenceAfter(events);
    expect(terminals(events)).toHaveLength(1);
  });

  it("idle, then running, then ready at 100 completes once and never ends not observed", async () => {
    const device: ShortJobDevice = { observation: { state: "ready", percent: 100 } };
    const fetchMock = shortJobFetch(device);
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-unobserved-then-busy", fastShortJobConfig(false));
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(20);
    device.observation = { state: "running", percent: 40 };
    await vi.advanceTimersByTimeAsync(60);
    expect(terminals(events)).toEqual([]);
    device.observation = { state: "ready", percent: 100 };
    await vi.advanceTimersByTimeAsync(20);
    expect(terminals(events)).toMatchObject([{ type: "execution_completed", payload: { progress: 100 } }]);
    expect(hook.resolved).toBe(true);

    // Well past unobservedMs: the disarmed deadline never fires.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.filter(event => event.type === "execution_completed")).toHaveLength(1);
    expect(events.some(event => event.payload.reason === "not-observed")).toBe(false);
    expect(terminals(events)).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it.each([
    ["the device's idle report", "ready"],
    ["the cancel-confirm deadline", "down"],
  ] as const)("idle, then an accepted stop, ends only through %s", async (_name, after) => {
    const device: ShortJobDevice = { observation: { state: "ready", percent: 100 } };
    const fetchMock = shortJobFetch(device);
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter(`http-unobserved-stop-${after}`, fastShortJobConfig(false));
    const events = record(http);
    await start(http);
    const hook = ask(http, events);

    await vi.advanceTimersByTimeAsync(30);
    device.observation = { state: after, percent: 100 };
    expect((await http.execute({ type: "stop" })).success).toBe(true);
    const stopCall = fetchMock.mock.calls.find(([url]) => url.endsWith("/stop"))!;
    expect(JSON.parse(String(stopCall[1]?.body))).toEqual({ deviceJobId: "device-1" });

    if (after === "ready") {
      await vi.advanceTimersByTimeAsync(20);
      expect(terminals(events)).toMatchObject([{
        type: "execution_failed", payload: { cancelled: true, origin: "device" },
      }]);
      expect(terminals(events)[0].payload.reason).toBeUndefined();
    } else {
      // Past unobservedMs, well before cancelConfirmMs (2000 ms): still pending.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(terminals(events)).toEqual([]);
      expect(hook.resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(terminals(events)).toMatchObject([{
        type: "execution_failed", payload: { cancelled: true, reason: "cancel-unconfirmed" },
      }]);
    }
    expect(hook.resolved).toBe(true);
    await expectSilenceAfter(events);
    expect(terminals(events)).toHaveLength(1);
    expect(events.some(event => event.payload.reason === "not-observed")).toBe(false);
    expect(events.some(event => event.type === "execution_completed")).toBe(false);
  });
});

describe("sensor and camera request deadlines", () => {
  it.each(["fetch", "body"] as const)("bounds sensor disposal when the %s stalls, without late evidence", async stage => {
    const heldResponse = deferred<Response>();
    const heldBody = deferred<unknown>();
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => stage === "fetch"
      ? heldResponse.promise
      : Promise.resolve({ ...respond({}), json: () => heldBody.promise } as Response));
    vi.stubGlobal("fetch", fetchMock);
    const sensor = new GenericSensorAdapter("sensor-deadline", { ...sensorConfig, requestTimeoutMs: 500 });
    const events = record(sensor);
    await sensor.startRecording("job-q");
    await vi.advanceTimersByTimeAsync(1_000);
    const hook = ask(sensor, events);
    let disposed = false;
    const disposing = sensor.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(499);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await disposing;
    expect(hook.resolved).toBe(true);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(events).toEqual([]);
    heldResponse.resolve(respond({ watts: 120 }));
    heldBody.resolve({ watts: 120 });
    await vi.advanceTimersByTimeAsync(0);
    await expectIdle(sensor);
    await expectSilenceAfter(events);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["fetch", "body"] as const)("times out a direct sensor reading when the %s stalls", async stage => {
    const heldResponse = deferred<Response>();
    const heldBody = deferred<unknown>();
    vi.stubGlobal("fetch", vi.fn(() => stage === "fetch"
      ? heldResponse.promise
      : Promise.resolve({ ...respond({}), json: () => heldBody.promise } as Response)));
    const sensor = new GenericSensorAdapter("sensor-direct-deadline", { ...sensorConfig, requestTimeoutMs: 500 });
    const events = record(sensor);
    const rejected = expect(sensor.getCurrentReading()).rejects.toThrow("Sensor read timed out");
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    await sensor.dispose();
    heldResponse.resolve(respond({ watts: 120 }));
    heldBody.resolve({ watts: 120 });
    await vi.advanceTimersByTimeAsync(0);
    await expectIdle(sensor);
    expect(events).toEqual([]);
    await expectSilenceAfter(events);
  });

  it.each(["fetch", "body"] as const)("bounds camera disposal when capture %s stalls, without late evidence", async stage => {
    const heldResponse = deferred<Response>();
    const heldBody = deferred<unknown>();
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => stage === "fetch"
      ? heldResponse.promise
      : Promise.resolve({ ...respond({}), json: () => heldBody.promise } as Response));
    vi.stubGlobal("fetch", fetchMock);
    const camera = new GenericCameraAdapter("camera-deadline", { ...cameraConfig, requestTimeoutMs: 500 });
    const events = record(camera);
    const rejected = expect(camera.captureSnapshot()).rejects.toThrow("Camera capture timed out");
    const hook = ask(camera, events);
    let disposed = false;
    const disposing = camera.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(499);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    await disposing;
    expect(hook.resolved).toBe(true);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(events).toEqual([]);
    heldResponse.resolve(respond({ hash: "sha256:abc", url: "https://images.test/abc.png" }));
    heldBody.resolve({ hash: "sha256:abc", url: "https://images.test/abc.png" });
    await vi.advanceTimersByTimeAsync(0);
    await expectIdle(camera);
    await expectSilenceAfter(events);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["fetch", "body"] as const)("bounds camera disposal when inspection %s stalls, without late results", async stage => {
    const heldResponse = deferred<Response>();
    const heldBody = deferred<unknown>();
    const fetchMock = vi.fn((url: string, _init?: RequestInit) => {
      if (!url.endsWith("/inspect")) return Promise.resolve(respond({ hash: "sha256:abc", url: "https://images.test/abc.png" }));
      return stage === "fetch"
        ? heldResponse.promise
        : Promise.resolve({ ...respond({}), json: () => heldBody.promise } as Response);
    });
    vi.stubGlobal("fetch", fetchMock);
    const camera = new GenericCameraAdapter("camera-inspect-deadline", {
      ...cameraConfig, inspectUrl: "http://device.test/inspect", requestTimeoutMs: 500,
    });
    const events = record(camera);
    const rejected = expect(camera.runInspection()).rejects.toThrow("Camera inspect timed out");
    await vi.advanceTimersByTimeAsync(0);
    expect(events.map(event => event.type)).toEqual(["camera_snapshot"]);
    const hook = ask(camera, events);
    let disposed = false;
    const disposing = camera.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(499);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    await disposing;
    expect(hook.resolved).toBe(true);
    expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(events.map(event => event.type)).toEqual(["camera_snapshot"]);
    heldResponse.resolve(respond({ passed: true, confidence: 1, findings: [] }));
    heldBody.resolve({ passed: true, confidence: 1, findings: [] });
    await vi.advanceTimersByTimeAsync(0);
    await expectIdle(camera);
    await expectSilenceAfter(events);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
