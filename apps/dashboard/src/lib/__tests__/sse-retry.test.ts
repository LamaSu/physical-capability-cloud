/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRetryingStream, type StreamState } from "../sse-retry.js";
import { createSSEClient } from "../../realtime/sse-client.js";
import { STAND_IN_EventSource } from "./stand-in-event-source.js";

const TEN_MINUTES = 10 * 60_000;

/** Start times (ms after the first) of every connection the stream made. */
function startTimes(): number[] {
  return stamps.map((t) => t - stamps[0]!);
}
let stamps: number[] = [];
const origPush = Array.prototype.push;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  stamps = [];
  STAND_IN_EventSource.reset("refuse");
  // Record when each connection starts.
  STAND_IN_EventSource.all = new Proxy([] as STAND_IN_EventSource[], {
    get(target, prop, receiver) {
      if (prop === "push") return (...items: STAND_IN_EventSource[]) => { stamps.push(Date.now()); return origPush.apply(target, items); };
      return Reflect.get(target, prop, receiver);
    },
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("a stream with bounded reconnects", () => {
  it("after the second connection in a row that never opened, says it doesn't open and tries again once a minute, no more often", async () => {
    const states: StreamState[] = [];
    openRetryingStream({ url: "/sse/x", onState: (s) => states.push(s) });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    const t = startTimes();
    expect(t.slice(0, 2)).toEqual([0, 3_000]);
    // From then on one try a minute (each try ends a millisecond after it starts).
    const gaps = t.slice(2).map((v, i) => v - t[i + 1]!);
    expect(gaps.every((g) => g >= 60_000 && g <= 60_001)).toBe(true);
    expect(STAND_IN_EventSource.all.length).toBe(11);
    expect(states.at(-1)).toBe("unopened");
    expect(states.filter((s) => s === "unopened")).toHaveLength(1);
  });

  it("a server that is away for three tries and comes back: the fourth try opens and the stream says so", async () => {
    const states: StreamState[] = [];
    const seen: string[] = [];
    openRetryingStream({ url: "/sse/x", onState: (s) => states.push(s), onMessage: (e) => seen.push(e.data) });
    await vi.advanceTimersByTimeAsync(63_002);
    expect(STAND_IN_EventSource.all.length).toBe(3);
    expect(states.at(-1)).toBe("unopened");
    STAND_IN_EventSource.reset("deliver", "message", "TEST_back");
    await vi.advanceTimersByTimeAsync(60_001);
    expect(STAND_IN_EventSource.all.length).toBe(1); // reset cleared the list: the fourth try
    expect(states.at(-1)).toBe("open");
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(1);
    expect(seen[0]).toBe("TEST_back");
  });

  it("waits 3, 6, 12, 30 and then 60 seconds after a connection that opened and broke", async () => {
    STAND_IN_EventSource.behavior = "open_break";
    openRetryingStream({ url: "/sse/x" });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    const t = startTimes();
    const gaps = t.slice(1).map((v, i) => v - t[i]! - 1_000);
    expect(gaps.slice(0, 7)).toEqual([3_000, 6_000, 12_000, 30_000, 60_000, 60_000, 60_000]);
    // ten minutes cost 13 connections, where a fixed 3-second retry cost 150
    expect(STAND_IN_EventSource.all.length).toBe(13);
  });

  it("starts the waits again after an event", async () => {
    STAND_IN_EventSource.behavior = "deliver_break";
    const seen: string[] = [];
    openRetryingStream({ url: "/sse/x", onMessage: (e) => seen.push(e.data) });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    const t = startTimes();
    const gaps = t.slice(1).map((v, i) => v - t[i]! - 1_000);
    expect(new Set(gaps)).toEqual(new Set([3_000]));
    expect(seen.length).toBeGreaterThanOrEqual(STAND_IN_EventSource.all.length - 1); // the last may not have delivered yet
  });

  it("keeps one connection while events arrive, and delivers them", async () => {
    STAND_IN_EventSource.reset("deliver", "process_log", JSON.stringify({ id: "TEST_log" }));
    const seen: string[] = [];
    openRetryingStream({ url: "/sse/x", events: { process_log: (e) => seen.push(JSON.parse(e.data).id) } });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(1);
    expect(seen.length).toBe(60);
    expect(seen[0]).toBe("TEST_log");
  });

  it("makes no connection after close, neither the one it held nor a pending retry", async () => {
    STAND_IN_EventSource.behavior = "open_break";
    const stream = openRetryingStream({ url: "/sse/x" });
    await vi.advanceTimersByTimeAsync(1_500); // broke, retry pending
    const before = STAND_IN_EventSource.all.length;
    stream.close();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(before);
    expect(STAND_IN_EventSource.open()).toEqual([]);
  });

  it("the stream client reports connected, disconnected and unopened, and disconnect ends it", async () => {
    STAND_IN_EventSource.behavior = "open_break";
    const events: string[] = [];
    const client = createSSEClient("/sse/x", (event) => events.push(event));
    client.connect();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(events).toEqual(["connected", "disconnected"]);
    STAND_IN_EventSource.behavior = "refuse";
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(events.at(-1)).toBe("unopened");
    const made = STAND_IN_EventSource.all.length;
    client.connect();
    client.disconnect();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(made + 1);
    expect(STAND_IN_EventSource.open()).toEqual([]);
  });
});
