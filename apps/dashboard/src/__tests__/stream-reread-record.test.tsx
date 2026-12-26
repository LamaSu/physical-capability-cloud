// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_EventSource } from "../lib/__tests__/stand-in-event-source.js";

const { STAND_IN_authorizedFetch } = vi.hoisted(() => ({ STAND_IN_authorizedFetch: vi.fn() }));
vi.mock("../lib/authorized-fetch.js", async (original) => ({
  ...(await original<typeof import("../lib/authorized-fetch.js")>()),
  authorizedFetch: (...a: unknown[]) => STAND_IN_authorizedFetch(...a),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TracesPage } from "../pages/TracesPage.js";
import { TelemetryPage } from "../pages/TelemetryPage.js";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { SensorDashboardPage } from "../pages/SensorDashboardPage.js";

// The chart isn't under test; jsdom can't measure it.
vi.mock("recharts", () => {
  const STAND_IN_Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  const STAND_IN_None = () => null;
  return { LineChart: STAND_IN_Box, ResponsiveContainer: STAND_IN_Box, Line: STAND_IN_None, XAxis: STAND_IN_None, YAxis: STAND_IN_None, CartesianGrid: STAND_IN_None, Tooltip: STAND_IN_None };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.parse("2026-01-01T10:00:00Z");
type Status = "ok" | "in_progress";
function span(id: string, op: string, status: Status, start: number) {
  return { traceId: "TEST_trace", spanId: id, parentSpanId: "TEST_root", operation: op, service: "kernel", status, startTime: start, attributes: {} };
}
/** A run of up to three steps; `done` steps are finished, the next one runs. */
function run(steps: Array<[string, Status]>) {
  const children = steps.map(([op, st], i) => span(`TEST_s${i + 1}`, op, st, T0 + i * 1_000));
  const status: Status = steps.length === 3 && steps.every(([, st]) => st === "ok") ? "ok" : "in_progress";
  const root = { traceId: "TEST_trace", spanId: "TEST_root", operation: "TEST_run", service: "gateway", status, startTime: T0, attributes: {}, children };
  return { traceId: "TEST_trace", rootSpan: root, spans: [root, ...children], startTime: T0, status };
}

let root: Root | null = null;
let host: HTMLDivElement;
const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  // A behavior the stand-in doesn't know: each connection waits for the test to drive it.
  STAND_IN_EventSource.reset("hold" as never);
  STAND_IN_authorizedFetch.mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("after a break the traces page reads the stored record again", () => {
  it("a run of three steps that loses its connection during the second: all three stand there once, in order, with the time of the reading", async () => {
    const reads: string[] = [];
    STAND_IN_authorizedFetch.mockImplementation(async (path: string) => {
      reads.push(path);
      return new Response(JSON.stringify({ traces: [run([["TEST_step_one", "ok"], ["TEST_step_two", "ok"], ["TEST_step_three", "ok"]])], total: 1 }), { status: 200 });
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<TracesPage />); });

    const first = STAND_IN_EventSource.all[0]!;
    await act(async () => { first.onopen?.(new Event("open")); first.emit("connected", "{}"); });
    await act(async () => { first.emit("trace_update", JSON.stringify(run([["TEST_step_one", "ok"], ["TEST_step_two", "in_progress"]]))); });
    expect(host.textContent).toContain("TEST_step_two");
    expect(host.textContent).not.toContain("TEST_step_three");

    await act(async () => { first.onerror?.(new Event("error")); }); // the break, during the second step
    await step(3_000);
    const second = STAND_IN_EventSource.all[1]!;
    await act(async () => { second.onopen?.(new Event("open")); });
    await step(1);
    // The stream sends its recent traces again on connect: still one of each.
    await act(async () => { second.emit("trace_update", JSON.stringify(run([["TEST_step_one", "ok"], ["TEST_step_two", "ok"], ["TEST_step_three", "ok"]]))); });

    expect(reads.filter((p) => p.startsWith("/api/traces?limit=50"))).toHaveLength(1);
    const text = host.textContent ?? "";
    for (const name of ["TEST_step_one", "TEST_step_two", "TEST_step_three"]) {
      expect(text.split(name)).toHaveLength(2);
    }
    expect(text.indexOf("TEST_step_one")).toBeLessThan(text.indexOf("TEST_step_two"));
    expect(text.indexOf("TEST_step_two")).toBeLessThan(text.indexOf("TEST_step_three"));
    expect(text).toContain("1 traces");
    expect(text).toContain(`the stored traces were read again at ${new Date(T0 + 3_000).toLocaleTimeString()}`);
    expect(text).not.toContain("The connection was away");
  });

  it("when the stored record can't be read, the gap is shown with its times", async () => {
    STAND_IN_authorizedFetch.mockImplementation(async () => new Response(JSON.stringify({ error: "TEST_proxy" }), { status: 502 }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<TracesPage />); });
    const first = STAND_IN_EventSource.all[0]!;
    await act(async () => { first.onopen?.(new Event("open")); });
    await step(1_000);
    await act(async () => { first.onerror?.(new Event("error")); });
    await step(3_000);
    await act(async () => { STAND_IN_EventSource.all[1]!.onopen?.(new Event("open")); });
    await step(1);
    expect(host.textContent).toContain(
      `The connection was away from ${new Date(T0 + 1_000).toLocaleTimeString()} to ${new Date(T0 + 4_000).toLocaleTimeString()}; traces from then are missing here.`,
    );
  });
});

describe("after a break the telemetry page reads the stored record again", () => {
  it("a log entry that came live and stands in the stored record shows once, and the time of the reading shows", async () => {
    const entry = (id: string, message: string) => ({ id, timestamp: new Date(T0).toISOString(), level: "info", message, source: "gateway" });
    let logReads = 0;
    STAND_IN_authorizedFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/telemetry/logs")) {
        logReads += 1;
        const entries = logReads === 1 ? [] : [entry("TEST_l1", "TEST_step_one"), entry("TEST_l2", "TEST_step_two"), entry("TEST_l3", "TEST_step_three")];
        return new Response(JSON.stringify({ entries, sources: ["gateway"] }), { status: 200 });
      }
      if (path.startsWith("/api/telemetry/stats")) return new Response(JSON.stringify({ stats: { totalJobs: 0, activeJobs: 0, avgDuration_ms: 0, successRate: 0, totalEvents: 0, eventsPerMinute: 0 } }), { status: 200 });
      return new Response(JSON.stringify({ active: [], count: 0 }), { status: 200 });
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root!.render(<QueryClientProvider client={client}><TelemetryPage /></QueryClientProvider>); });
    await step(1);
    const first = STAND_IN_EventSource.all[0]!;
    await act(async () => { first.onopen?.(new Event("open")); });
    await act(async () => { first.emit("log_entry", JSON.stringify(entry("TEST_l1", "TEST_step_one"))); });
    await act(async () => { first.onerror?.(new Event("error")); }); // the break, during the second step
    await step(3_000);
    await act(async () => { STAND_IN_EventSource.all[1]!.onopen?.(new Event("open")); });
    await step(1);
    const text = host.textContent ?? "";
    for (const name of ["TEST_step_one", "TEST_step_two", "TEST_step_three"]) expect(text.split(name)).toHaveLength(2);
    expect(text.indexOf("TEST_step_one")).toBeLessThan(text.indexOf("TEST_step_two"));
    expect(text.indexOf("TEST_step_two")).toBeLessThan(text.indexOf("TEST_step_three"));
    expect(text).toContain(`Read again at ${new Date(T0 + 3_000).toLocaleTimeString()}`);
  });

  it("when the stored record can't be read again, no reading is claimed and the gap is shown with its times", async () => {
    let logReads = 0;
    STAND_IN_authorizedFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/telemetry/logs")) {
        logReads += 1;
        if (logReads === 1) return new Response(JSON.stringify({ entries: [], sources: ["gateway"] }), { status: 200 });
        return new Response(JSON.stringify({ error: "TEST_proxy" }), { status: 502 });
      }
      if (path.startsWith("/api/telemetry/stats")) return new Response(JSON.stringify({ stats: { totalJobs: 0, activeJobs: 0, avgDuration_ms: 0, successRate: 0, totalEvents: 0, eventsPerMinute: 0 } }), { status: 200 });
      return new Response(JSON.stringify({ active: [], count: 0 }), { status: 200 });
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root!.render(<QueryClientProvider client={client}><TelemetryPage /></QueryClientProvider>); });
    await step(1);
    const first = STAND_IN_EventSource.all[0]!;
    await act(async () => { first.onopen?.(new Event("open")); });
    await step(1_000);
    await act(async () => { first.onerror?.(new Event("error")); });
    await step(3_000);
    await act(async () => { STAND_IN_EventSource.all[1]!.onopen?.(new Event("open")); });
    await step(1);
    const text = host.textContent ?? "";
    expect(text).not.toContain("Read again at");
    expect(text).toContain(
      `The connection was away from ${new Date(T0 + 1_001).toLocaleTimeString()} to ${new Date(T0 + 4_001).toLocaleTimeString()}; entries from then are missing here.`,
    );
  });
});

describe("after a break the sensor page, which has no stored record of readings, shows the gap", () => {
  it("open, break, open again: one line names the missing time", async () => {
    STAND_IN_authorizedFetch.mockImplementation(async () => new Response(JSON.stringify({
      channels: [{ channel: "TEST_temp", label: "TEST temperature", unit: "C", sampleRateHz: 1, retentionPolicy: "TEST_keep" }],
    }), { status: 200 }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/sensors/TEST_kernel"]}>
            <Routes><Route path="/sensors/:kernelId" element={<SensorDashboardPage />} /></Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await step(1);
    const first = STAND_IN_EventSource.all[0]!;
    expect(first.url).toBe("/sse/stream/kernel/TEST_kernel");
    await act(async () => { first.onopen?.(new Event("open")); });
    await step(1_000);
    await act(async () => { first.onerror?.(new Event("error")); });
    await step(3_000);
    expect(host.textContent).not.toContain("The connection was away");
    await act(async () => { STAND_IN_EventSource.all[1]!.onopen?.(new Event("open")); });
    expect(host.textContent).toContain(
      `The connection was away from ${new Date(T0 + 1_001).toLocaleTimeString()} to ${new Date(T0 + 4_001).toLocaleTimeString()}; readings from then are missing here.`,
    );
  });
});
