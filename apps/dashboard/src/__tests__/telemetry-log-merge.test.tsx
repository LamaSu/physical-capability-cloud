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
import { TelemetryPage } from "../pages/TelemetryPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.parse("2026-01-01T10:00:00Z");
const name = (n: number) => `TEST_line_${String(n).padStart(4, "0")}`;
const entry = (n: number) => ({ id: `TEST_id_${n}`, timestamp: new Date(T0 + n * 1_000).toISOString(), level: "info", message: name(n), source: "gateway" });

let root: Root | null = null;
let host: HTMLDivElement;
const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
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

describe("the log page joins the live lines and the stored lines", () => {
  it("351 live lines and the server's latest 150: the newest 200 show, in order, each once", async () => {
    let stored: ReturnType<typeof entry>[] = [];
    STAND_IN_authorizedFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/telemetry/logs")) return new Response(JSON.stringify({ entries: stored, sources: ["gateway"] }), { status: 200 });
      if (path.startsWith("/api/telemetry/stats")) return new Response(JSON.stringify({ stats: { totalJobs: 0, activeJobs: 0, avgDuration_ms: 0, successRate: 0, totalEvents: 0, eventsPerMinute: 0 } }), { status: 200 });
      return new Response(JSON.stringify({ active: [], count: 0 }), { status: 200 });
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root!.render(<QueryClientProvider client={client}><TelemetryPage /></QueryClientProvider>); });
    await step(1);
    const stream = STAND_IN_EventSource.all[0]!;
    await act(async () => { stream.onopen?.(new Event("open")); });
    await act(async () => { for (let n = 1; n <= 351; n++) stream.emit("log_entry", JSON.stringify(entry(n))); });
    // The server's next answer: its latest 150, which the live list holds too.
    stored = Array.from({ length: 150 }, (_, i) => entry(202 + i));
    await step(5_000);

    const text = host.textContent ?? "";
    expect(text).toContain("200 entries");
    let last = -1;
    for (let n = 152; n <= 351; n++) {
      expect(text.split(name(n))).toHaveLength(2);
      const at = text.indexOf(name(n));
      expect(at).toBeGreaterThan(last);
      last = at;
    }
    expect(text).not.toContain(name(151));
  });
});
