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
      return respond({ percent: 30 });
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
    await vi.advanceTimersByTimeAsync(1_000);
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
    ["completes", { percent: 100, state: "running" }, "execution_completed"],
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

  it("keeps a run when an execution-start subscriber throws until cancellation ends it", async () => {
    const http = new GenericHttpAdapter("http-listener-failure", httpConfig(true));
    const events = record(http);
    http.onEvidence(event => {
      if (event.type === "execution_started") throw new Error("subscriber failed");
    });
    const deviceJobId = await prepare(http);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(false);
    await http.execute({ type: "stop" });
    expect(events.map(event => event.type)).toEqual(["execution_started", "execution_failed"]);
    expect(events.every(event => event.payload.mock === true && event.payload.deviceJobId === deviceJobId)).toBe(true);
    await expectIdle(http);
    await expectSilenceAfter(events);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("waits for a poll in flight after cancel and emits its confirmed device state once", async () => {
    const held = deferred<Response>();
    let stopped = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) return held.promise;
      if (url.endsWith("/stop")) stopped = true;
      return respond({ state: stopped ? "ready" : "running" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-held-poll", { ...httpConfig(false), requestTimeoutMs: 30_000 });
    const events = record(http);
    await start(http);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/progress"))).toBe(true);
    await http.execute({ type: "stop" });
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hook.resolved).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    held.resolve(respond({ percent: 30 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { deviceJobId: "device-1", cancelled: true, origin: "device" } });
    expect(events.filter(event => event.type === "execution_failed")).toHaveLength(1);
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
      return respond({ deviceJobId: "device-1", state: stopped ? "ready" : "running" });
    }));
    const http = new GenericHttpAdapter("http-held-command", { ...httpConfig(false), requestTimeoutMs: 30_000 });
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
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(hook.seen).toEqual(["execution_started", "execution_failed"]);
    await expectIdle(http);
    await expectSilenceAfter(events);
  });

  it("keeps polling after a failed status read and completes when the device recovers", async () => {
    let statusReads = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/status") && ++statusReads === 1) throw new Error("Status unavailable");
      return respond({ state: "running", percent: Date.now() >= 3_000 ? 100 : 30 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", httpConfig(false));
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(false);
    expect(events.some(event => event.type === "execution_failed")).toBe(false);
    expect(await http.execute({ type: "prepare", payload: payload() })).toMatchObject({ success: false, busy: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hook).toMatchObject({ resolved: true, at: 3_000 });
    expect(hook.seen?.at(-1)).toBe("execution_completed");
    expect(events.filter(event => event.type === "execution_completed" || event.type === "execution_failed")).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it("does not end the run when pause or resume fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/pause") || url.endsWith("/resume")) throw new Error("Command unavailable");
      return respond({ state: "running", percent: Date.now() >= 2_000 ? 100 : 30 });
    }));
    const config = httpConfig(false);
    config.endpoints.pause = { method: "POST", path: "/pause" };
    config.endpoints.resume = { method: "POST", path: "/resume" };
    const http = new GenericHttpAdapter("http-real", config);
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    expect((await http.execute({ type: "pause" })).success).toBe(false);
    expect((await http.execute({ type: "resume" })).success).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(false);
    expect(events.some(event => event.type === "execution_failed")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook).toMatchObject({ resolved: true, at: 2_000 });
    expect(hook.seen?.at(-1)).toBe("execution_completed");
    await expectSilenceAfter(events);
  });

  it("retains a failed start until polling reports the device's completion", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/start")) throw new Error("Start response lost");
      return respond({ state: "running", percent: Date.now() >= 2_000 ? 100 : 30 });
    }));
    const http = new GenericHttpAdapter("http-real", httpConfig(false));
    const events = record(http);
    await prepare(http);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(false);
    expect(events.some(event => event.type === "execution_failed")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(events.filter(event => event.type === "execution_completed" || event.type === "execution_failed"))
      .toEqual([expect.objectContaining({ type: "execution_completed", payload: expect.objectContaining({ deviceJobId: "device-1" }) })]);
    await expectSilenceAfter(events);
  });

  it("forwards a retry after a failed stop and waits for device confirmation", async () => {
    let stopCalls = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/stop")) {
        expect(JSON.parse(init!.body as string)).toEqual({ deviceJobId: "device-1" });
        if (++stopCalls === 1) throw new Error("Stop response lost");
      }
      return respond({ state: stopCalls >= 2 ? "ready" : "running", percent: 30 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", httpConfig(false));
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    expect((await http.execute({ type: "stop" })).success).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(false);
    expect(events.some(event => event.type === "execution_failed")).toBe(false);
    expect(await http.execute({ type: "stop" })).toEqual({ success: true, message: "Stop requested" });
    expect(stopCalls).toBe(2);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.seen?.at(-1)).toBe("execution_failed");
    expect(hook.resolved).toBe(true);
    expect(events.filter(event => event.type === "execution_failed")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ deviceJobId: "device-1", cancelled: true, origin: "device" }) }),
    ]);
    await expectSilenceAfter(events);
  });

  it("forwards stop during a slow start and waits for that command before quiescing", async () => {
    const held = deferred<Response>();
    let stopped = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/start")) return held.promise;
      if (url.endsWith("/stop")) {
        stopped = true;
        expect(JSON.parse(init!.body as string)).toEqual({ deviceJobId: "device-1" });
      }
      return respond({ state: stopped ? "ready" : "running", percent: 30 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-held-command", httpConfig(false));
    const events = record(http);
    await prepare(http);
    const starting = http.execute({ type: "start", payload: { jobId: "job-q", inputHash } });
    const hook = ask(http, events);
    expect(await http.execute({ type: "stop" })).toEqual({ success: true, message: "Stop requested" });
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(false);
    held.resolve(respond({}));
    await starting;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(hook.seen?.at(-1)).toBe("execution_failed");
    expect(events.filter(event => event.type === "execution_completed" || event.type === "execution_failed")).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it("queues stop during preparation and forwards it as soon as the device job is known", async () => {
    const held = deferred<Response>();
    let stopped = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return held.promise;
      if (url.endsWith("/stop")) {
        stopped = true;
        expect(JSON.parse(init!.body as string)).toEqual({ deviceJobId: "device-1" });
      }
      return respond({ state: stopped ? "ready" : "running", percent: 0 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const http = new GenericHttpAdapter("http-real", httpConfig(false));
    const events = record(http);
    const preparing = http.execute({ type: "prepare", payload: payload() });
    const stopping = await http.execute({ type: "stop" });
    expect(stopping.busy).toBeUndefined();
    expect(stopping.message).not.toBe("Already stopped");
    expect(stopped).toBe(false);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.resolved).toBe(false);
    held.resolve(respond({ deviceJobId: "device-1" }));
    expect((await preparing).success).toBe(false);
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hook.resolved).toBe(true);
    expect(hook.seen?.at(-1)).toBe("execution_failed");
    expect(events.filter(event => event.type === "execution_failed")).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it("ends unconfirmed cancellation at its fixed deadline even after a failed retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/stop")) throw new Error("Stop unavailable");
      return respond({ state: "running", percent: 30 });
    }));
    const http = new GenericHttpAdapter("http-real", { ...httpConfig(false), cancelConfirmMs: 2_500 });
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await http.execute({ type: "stop" });
    await vi.advanceTimersByTimeAsync(1_000);
    await http.execute({ type: "stop" });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(hook.resolved).toBe(false);
    expect(events.some(event => event.type === "execution_failed")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toMatchObject({ resolved: true, at: 2_500 });
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { origin: "device", reason: "cancel-unconfirmed", deviceJobId: "device-1" } });
    expect(events.filter(event => event.type === "execution_failed")).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it("bounds an unobservable job from the first failed read without extending on later failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/status")) throw new Error("Status unavailable");
      return respond({ percent: 30 });
    }));
    const http = new GenericHttpAdapter("http-real", { ...httpConfig(false), cancelConfirmMs: 2_500 });
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(3_499);
    expect(hook.resolved).toBe(false);
    expect(events.some(event => event.type === "execution_failed")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toMatchObject({ resolved: true, at: 3_500 });
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { origin: "device", reason: "job-unobservable" } });
    expect(events.filter(event => event.type === "execution_failed")).toHaveLength(1);
    await expectSilenceAfter(events);
  });

  it.each([undefined, "unknown"])("does not use a fallback idle mapping to confirm stop (%s)", async state => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      return respond({ state, percent: 30 });
    }));
    const http = new GenericHttpAdapter("http-real", { ...httpConfig(false), cancelConfirmMs: 2_500 });
    const events = record(http);
    await start(http);
    const hook = ask(http, events);
    await http.execute({ type: "stop" });
    await vi.advanceTimersByTimeAsync(2_499);
    expect(hook.resolved).toBe(false);
    expect(events.map(event => event.type)).toEqual(["execution_started"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(hook).toMatchObject({ resolved: true, at: 2_500 });
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { origin: "device", reason: "cancel-unconfirmed" } });
    await expectSilenceAfter(events);
  });
});

describe("sensor evidence quiescence", () => {
  it("waits for recording to stop and the last read in flight to emit", async () => {
    const held = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async () => Date.now() >= 2_000 ? held.promise : respond({ watts: 120 })));
    const sensor = new GenericSensorAdapter("sensor-q", { ...sensorConfig, requestTimeoutMs: 30_000 });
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
    const camera = new GenericCameraAdapter("camera-q", { ...cameraConfig, requestTimeoutMs: 30_000 });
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
    const camera = new GenericCameraAdapter("camera-inspect", { ...cameraConfig, inspectUrl: "http://device.test/inspect", requestTimeoutMs: 30_000 });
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

describe("bounded device requests and disposal", () => {
  it("waits for dispose's stop command after polling has emitted a terminal state", async () => {
    const held = deferred<Response>();
    let stopping = false;
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/stop")) {
        stopping = true;
        signal = init!.signal as AbortSignal;
        return held.promise;
      }
      return respond({ state: stopping ? "ready" : "running", percent: 30 });
    }));
    const http = new GenericHttpAdapter("http-real", {
      ...httpConfig(false), requestTimeoutMs: 1_000, cancelConfirmMs: 2_000, pollIntervalMs: 10,
    });
    const events = record(http);
    await start(http);
    let disposed = false;
    const disposing = http.dispose().then(() => { disposed = true; });
    const hook = ask(http, events);
    await vi.advanceTimersByTimeAsync(10);
    expect(events.at(-1)).toMatchObject({ type: "execution_failed", payload: { cancelled: true, origin: "device" } });
    expect(hook.resolved).toBe(false);
    expect(disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(989);
    expect(hook.resolved).toBe(false);
    expect(disposed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await disposing;
    expect(hook).toMatchObject({ resolved: true, at: 1_000 });
    expect(signal?.aborted).toBe(true);
    expect(events.filter(event => event.type === "execution_failed")).toHaveLength(1);
    held.resolve(respond({}));
    await expectSilenceAfter(events);
  });

  it.each(["fetch", "body"] as const)("bounds HTTP dispose while a poll's %s ignores abort", async phase => {
    const response = deferred<Response>();
    const body = deferred<string>();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/load")) return respond({ deviceJobId: "device-1" });
      if (url.endsWith("/progress")) {
        signals.push(init!.signal as AbortSignal);
        return phase === "fetch" ? response.promise : { ...respond({}), text: () => body.promise };
      }
      return respond({ state: "running" });
    }));
    const http = new GenericHttpAdapter("http-held-poll", {
      ...httpConfig(false), requestTimeoutMs: 100, cancelConfirmMs: 250, pollIntervalMs: 10,
    });
    const events = record(http);
    await start(http);
    await vi.advanceTimersByTimeAsync(10);
    expect(signals).toHaveLength(1);
    const hook = ask(http, events);
    let disposed = false;
    const disposing = http.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(99);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(261);
    await disposing;
    expect(disposed).toBe(true);
    expect(hook.resolved).toBe(true);
    expect(hook.seen?.at(-1)).toBe("execution_failed");
    expect(events.filter(event => event.type === "execution_failed")).toHaveLength(1);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    response.resolve(respond({ percent: 100 }));
    body.resolve(JSON.stringify({ percent: 100 }));
    await expectSilenceAfter(events);
    expect((await http.execute({ type: "start", payload: { jobId: "job-q", inputHash } })).success).toBe(false);
  });

  it.each(["fetch", "body"] as const)("bounds camera dispose when a capture's %s ignores abort", async phase => {
    const response = deferred<Response>();
    const body = deferred<unknown>();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      signal = init!.signal as AbortSignal;
      return phase === "fetch" ? response.promise : { ...respond({}), json: () => body.promise };
    }));
    const camera = new GenericCameraAdapter("camera-q", { ...cameraConfig, requestTimeoutMs: 100 });
    const events = record(camera);
    const capturing = camera.captureSnapshot().then(() => "captured", error => String(error));
    const hook = ask(camera, events);
    let disposed = false;
    const disposing = camera.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(99);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await capturing).toContain("timed out");
    await disposing;
    expect(hook).toMatchObject({ resolved: true, at: 100 });
    expect(signal?.aborted).toBe(true);
    expect(events).toEqual([]);
    response.resolve(respond({ hash: "sha256:abc", url: "https://images.test/abc.png" }));
    body.resolve({ hash: "sha256:abc", url: "https://images.test/abc.png" });
    await expectSilenceAfter(events);
    await expect(camera.captureSnapshot()).rejects.toThrow("disposed");
    await expect(camera.runInspection()).rejects.toThrow("disposed");
  });

  it.each(["fetch", "body"] as const)("bounds sensor dispose when a reading's %s ignores abort", async phase => {
    const response = deferred<Response>();
    const body = deferred<unknown>();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      signal = init!.signal as AbortSignal;
      return phase === "fetch" ? response.promise : { ...respond({}), json: () => body.promise };
    }));
    const sensor = new GenericSensorAdapter("sensor-q", { ...sensorConfig, requestTimeoutMs: 100 });
    const events = record(sensor);
    const reading = sensor.getCurrentReading().then(() => "read", error => String(error));
    const hook = ask(sensor, events);
    let disposed = false;
    const disposing = sensor.dispose().then(() => { disposed = true; });
    await vi.advanceTimersByTimeAsync(99);
    expect(disposed).toBe(false);
    expect(hook.resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reading).toContain("timed out");
    await disposing;
    expect(hook).toMatchObject({ resolved: true, at: 100 });
    expect(signal?.aborted).toBe(true);
    expect(events).toEqual([]);
    response.resolve(respond({ watts: 121 }));
    body.resolve({ watts: 121 });
    await expectSilenceAfter(events);
    await expect(sensor.getCurrentReading()).rejects.toThrow("disposed");
    await expect(sensor.startRecording("job-q")).rejects.toThrow("disposed");
  });
});
