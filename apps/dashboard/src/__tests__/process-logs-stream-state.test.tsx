// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_EventSource } from "../lib/__tests__/stand-in-event-source.js";

const { STAND_IN_authorizedFetch } = vi.hoisted(() => ({ STAND_IN_authorizedFetch: vi.fn() }));
vi.mock("../lib/authorized-fetch.js", async (original) => ({
  ...(await original<typeof import("../lib/authorized-fetch.js")>()),
  authorizedFetch: (...a: unknown[]) => STAND_IN_authorizedFetch(...a),
}));

import { ProcessLogsPage } from "../pages/ProcessLogsPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.parse("2026-01-01T10:00:00Z");
function entry(id: string, at: number, message: string) {
  return JSON.stringify({
    id, timestamp: new Date(at).toISOString(), kernelId: "TEST_k1", deviceId: "TEST_d", jobId: "TEST_job",
    level: "info", phase: "TEST_phase", phaseProgress: 10, message, data: {}, sequence: 1, hash: "TEST_hash",
  });
}
const time = (ms: number) => new Date(ms).toLocaleTimeString();

let root: Root | null = null;
let host: HTMLDivElement;
const status = () => host.querySelector('[role="status"]')?.textContent ?? "";
const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  STAND_IN_authorizedFetch.mockReset();
  STAND_IN_authorizedFetch.mockImplementation(async () => new Response(JSON.stringify({
    kernels: [{ kernelId: "TEST_k1", name: "TEST_printer" }, { kernelId: "TEST_k2", name: "TEST_router" }],
  }), { status: 200 }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the live process log says what state it is in", () => {
  it("connecting, live, reconnecting with the last entry's time, a line for the gap after reopening, then another machine starts clean", async () => {
    // A behavior the stand-in doesn't know: each connection waits for the test to drive it.
    STAND_IN_EventSource.reset("hold" as never, "process_log");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root!.render(<QueryClientProvider client={client}><ProcessLogsPage /></QueryClientProvider>); });
    await step(1);
    expect(status()).toBe("Connecting to the logs of TEST_printer (TEST_k1)...");

    const first = STAND_IN_EventSource.all[0]!;
    await act(async () => { first.onopen?.(new Event("open")); });
    expect(status()).toBe("Live: the logs of TEST_printer (TEST_k1).");
    await step(500);
    await act(async () => { first.emit("process_log", entry("TEST_e1", T0 + 501, "TEST_first")); });
    expect(host.textContent).toContain("TEST_first");
    await step(500);
    await act(async () => { first.onerror?.(new Event("error")); }); // breaks at T0 + 1001
    expect(status()).toBe(`Reconnecting to TEST_printer (TEST_k1); the last entry is from ${time(T0 + 501)}.`);
    expect(host.textContent).toContain("TEST_first");

    await step(3_000); // the next try starts after three seconds
    const second = STAND_IN_EventSource.all[1]!;
    expect(status()).toMatch(/^Reconnecting to TEST_printer/);
    await act(async () => { second.onopen?.(new Event("open")); }); // opens at T0 + 4001
    expect(status()).toBe("Live: the logs of TEST_printer (TEST_k1).");
    await step(1_000);
    await act(async () => { second.emit("process_log", entry("TEST_e2", T0 + 5_001, "TEST_second")); });
    const text = host.textContent ?? "";
    const gapLine = `The connection was away from ${time(T0 + 1_001)} to ${time(T0 + 4_001)}; entries from then are missing here.`;
    expect(text).toContain(gapLine);
    expect(text.indexOf("TEST_first")).toBeLessThan(text.indexOf(gapLine));
    expect(text.indexOf(gapLine)).toBeLessThan(text.indexOf("TEST_second"));

    // Another machine: its own log, no line of the first one's gap.
    const other = [...host.querySelectorAll("button")].find((b) => b.textContent === "TEST_router")!;
    await act(async () => { other.click(); });
    expect(host.textContent).not.toContain("TEST_first");
    expect(host.textContent).not.toContain("The connection was away");
    expect(status()).toMatch(/TEST_router \(TEST_k2\)/);
  });
});
