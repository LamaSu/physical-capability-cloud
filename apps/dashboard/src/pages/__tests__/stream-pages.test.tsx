// @vitest-environment jsdom
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_EventSource } from "../../lib/__tests__/stand-in-event-source.js";

const { authorizedFetch } = vi.hoisted(() => ({ authorizedFetch: vi.fn() }));
vi.mock("../../lib/authorized-fetch.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/authorized-fetch.js")>(),
  authorizedFetch,
}));
vi.mock("@pcc/ui", () => ({
  GlassPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  GlowBadge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  motion: new Proxy({}, { get: (_t, tag: string) => ({ children, initial: _i, animate: _a, exit: _e, transition: _tr, ...rest }: Record<string, unknown>) => React.createElement(tag, rest, children as ReactNode) }),
}));

import { ProcessLogsPage } from "../ProcessLogsPage.js";
import { TracesPage } from "../TracesPage.js";
import { TelemetryPage } from "../TelemetryPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEN_MINUTES = 10 * 60_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const work = (kernels: Array<{ kernelId: string; name: string | null }>) => ({
  schemaId: "pcc.operator-work/v1", items: [], kernels, sources: {}, truncated: false,
});
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.useFakeTimers();
  authorizedFetch.mockReset();
  STAND_IN_EventSource.reset("refuse");
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function render(page: ReactNode) {
  await act(async () => root.render(
    <QueryClientProvider client={client}><MemoryRouter>{page}</MemoryRouter></QueryClientProvider>,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const leave = () => act(() => root.render(<div />));

describe("process logs page", () => {
  it("opens the stream of the caller's own machine and says which one it shows", async () => {
    authorizedFetch.mockImplementation(async () => json(work([{ kernelId: "TEST_kernel_a", name: "TEST lathe" }])));
    STAND_IN_EventSource.reset("deliver", "process_log", JSON.stringify({
      id: "TEST_log_1", timestamp: "2026-01-01T00:00:00Z", kernelId: "TEST_kernel_a", jobId: "TEST_job", level: "info",
      phase: "heating", phaseProgress: 10, message: "TEST heated", sequence: 1,
    }));
    await render(<ProcessLogsPage />);
    expect(authorizedFetch).toHaveBeenCalledWith("/api/operator/work?limit=200", expect.anything());
    expect(STAND_IN_EventSource.all.map((es) => es.url)).toEqual(["/sse/stream/kernel/TEST_kernel_a"]);
    expect(container.textContent).toContain("Connecting to the logs of TEST lathe (TEST_kernel_a)...");
    await advance(10_000);
    expect(container.textContent).toContain("TEST heated");
    expect(container.textContent).not.toContain("Layer completed successfully"); // no invented history
  });

  it("opens no stream for somebody who operates no machine, and says so", async () => {
    authorizedFetch.mockImplementation(async () => json(work([])));
    await render(<ProcessLogsPage />);
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all).toEqual([]);
    expect(container.textContent).toContain("You operate no machine yet, so there is no log to show.");
  });

  it("shows the server's refusal of the machine list and opens no stream", async () => {
    authorizedFetch.mockImplementation(async () => json({ error: "TEST_refused", message: "TEST sign in with your wallet" }, 403));
    await render(<ProcessLogsPage />);
    expect(STAND_IN_EventSource.all).toEqual([]);
    expect(container.textContent).toContain("TEST sign in with your wallet");
  });

  it("lets the caller choose among several machines", async () => {
    authorizedFetch.mockImplementation(async () => json(work([{ kernelId: "TEST_kernel_a", name: null }, { kernelId: "TEST_kernel_b", name: "TEST mill" }])));
    STAND_IN_EventSource.reset("deliver");
    await render(<ProcessLogsPage />);
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "TEST mill")!;
    await act(async () => button.click());
    expect(STAND_IN_EventSource.all.map((es) => es.url)).toEqual(["/sse/stream/kernel/TEST_kernel_a", "/sse/stream/kernel/TEST_kernel_b"]);
    expect(STAND_IN_EventSource.open().map((es) => es.url)).toEqual(["/sse/stream/kernel/TEST_kernel_b"]);
    expect(container.textContent).toContain("Connecting to the logs of TEST mill (TEST_kernel_b)...");
  });

  it("a stream that doesn't open: says so, tries once a minute, shows it as soon as it opens, and asks nothing after the page is left", async () => {
    authorizedFetch.mockImplementation(async () => json(work([{ kernelId: "TEST_kernel_a", name: null }])));
    await render(<ProcessLogsPage />);
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(11);
    expect(container.textContent).toContain("The log stream of TEST_kernel_a doesn't open right now; it is tried again each minute.");
    STAND_IN_EventSource.reset("deliver");
    await advance(60_000);
    expect(STAND_IN_EventSource.all.length).toBe(1);
    expect(container.textContent).toContain("Live: the logs of TEST_kernel_a.");
    await leave();
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(1);
  });

  it("a stream that opens and breaks costs 13 connections in ten minutes and none after the page is left", async () => {
    authorizedFetch.mockImplementation(async () => json(work([{ kernelId: "TEST_kernel_a", name: null }])));
    STAND_IN_EventSource.reset("open_break");
    await render(<ProcessLogsPage />);
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(13);
    await leave();
    expect(STAND_IN_EventSource.open()).toEqual([]);
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(13);
  });
});

describe("traces page", () => {
  it("not signed in: says so, invents no trace, and stops asking", async () => {
    authorizedFetch.mockImplementation(async () => json({ error: "unauthorized" }, 401));
    await render(<TracesPage />);
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(2);
    expect(container.textContent).toContain("Sign in to see your traces.");
    expect(container.textContent).not.toMatch(/trace-abc123|mock data|job\.lifecycle/);
    expect(container.textContent).not.toMatch(/\d+ traces/); // no count stands for a stream that didn't answer
  });

  it("no server: says it can't be reached", async () => {
    authorizedFetch.mockImplementation(async () => { throw new TypeError("TEST network down"); });
    await render(<TracesPage />);
    await advance(10_000);
    expect(container.textContent).toContain("The server can't be reached.");
    expect(container.textContent).not.toMatch(/trace-abc123|mock data/);
  });

  it("another refusal shows the server's message", async () => {
    authorizedFetch.mockImplementation(async () => json({ error: "TEST_busy", message: "TEST too many streams" }, 429));
    await render(<TracesPage />);
    await advance(10_000);
    expect(container.textContent).toContain("TEST too many streams");
  });

  it("a refusal with a reason that needs no person shows it and keeps trying once a minute", async () => {
    authorizedFetch.mockImplementation(async () => json({ error: "TEST_busy", message: "TEST too many streams" }, 429));
    await render(<TracesPage />);
    await advance(TEN_MINUTES);
    expect(container.textContent).toContain("TEST too many streams The server is busy; try again later. The trace stream is tried again each minute.");
    expect(STAND_IN_EventSource.all.length).toBe(11);
    expect(authorizedFetch.mock.calls.filter(([url]) => String(url).startsWith("/api/traces")).length).toBeLessThanOrEqual(2);
  });

  it("a missing right stops the tries and shows the server's sentence", async () => {
    authorizedFetch.mockImplementation(async () => json({ error: "TEST_forbidden", message: "TEST this needs the right to read traces" }, 403));
    await render(<TracesPage />);
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(2);
    expect(container.textContent).toContain("TEST this needs the right to read traces");
  });

  it("signed in and empty: says traces without a job are the administrator's", async () => {
    STAND_IN_EventSource.reset("deliver", "connected");
    await render(<TracesPage />);
    await advance(10_000);
    expect(container.textContent).toContain("No traces yet. Traces that belong to no job are shown to the administrator only.");
    expect(authorizedFetch).not.toHaveBeenCalled();
    await leave();
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.length).toBe(1);
  });
});

describe("telemetry page", () => {
  it("shows no invented timeline or logs, answered or not", async () => {
    const invented = ["Job submitted to kernel queue", "mock", "job-demo"];
    authorizedFetch.mockImplementation(async () => json({}));
    await render(<TelemetryPage />);
    await advance(10_000);
    expect(invented.filter((t) => container.textContent?.includes(t))).toEqual([]);
    await leave();
    client.clear();
    authorizedFetch.mockImplementation(async () => { throw new TypeError("TEST no server"); });
    await render(<TelemetryPage />);
    await advance(10_000);
    expect(container.textContent).toContain("The server can't be reached.");
    expect(invented.filter((t) => container.textContent?.includes(t))).toEqual([]);
  });

  it("shows the server's sentence for each refused read, and no number or empty list nobody gave", async () => {
    const SENTENCE = "TEST sign in with a wallet to read jobs";
    authorizedFetch.mockImplementation(async () => json({ error: "identity_unverified", message: SENTENCE }, 403));
    await render(<TelemetryPage />);
    await advance(10_000);
    const text = container.textContent ?? "";
    expect(text.split(SENTENCE).length - 1).toBe(3); // totals, active jobs, logs
    expect(text).not.toMatch(/total jobs|No active jobs|No log entries|\d+ entries|Total Events/);
    expect(text).not.toContain("The server can't be reached.");
  });

  it("says whose jobs the totals count", async () => {
    authorizedFetch.mockImplementation(async (url: string) => url === "/api/telemetry/stats"
      ? json({ stats: { totalEvents: 4, eventsPerMinute: 0, activeJobs: 1, totalJobs: 2, avgDuration_ms: 0, successRate: 0 } })
      : json({}));
    await render(<TelemetryPage />);
    await advance(10_000);
    expect(container.textContent).toContain("2 total jobs");
    expect(container.textContent).toContain("The totals count only the jobs your sign-in may read; the administrator's count every job.");
  });

  it("a server error is not a refusal: with both reads failing, the server can't be reached", async () => {
    authorizedFetch.mockImplementation(async () => json({ error: "TEST_bad_gateway" }, 502));
    await render(<TelemetryPage />);
    await advance(10_000);
    const text = container.textContent ?? "";
    expect(text).toContain("The server can't be reached.");
    expect(text).not.toContain("The server refused");
    expect(text).not.toContain("TEST_bad_gateway");
  });

  it("shows the refusal of a job's timeline in place of its phases and events", async () => {
    const SENTENCE = "TEST this job's records need a proven identity";
    authorizedFetch.mockImplementation(async (url: string) => url.startsWith("/api/telemetry/pipeline/")
      ? json({ error: "identity_unverified", message: SENTENCE }, 403)
      : url === "/api/telemetry/active"
        ? json({ active: [{ jobId: "TEST_job_1", currentPhase: "queued", startedAt: "2026-01-01T00:00:00Z", eventCount: 1, lastUpdated: "2026-01-01T00:00:00Z" }], count: 1 })
        : json({}));
    await render(<TelemetryPage />);
    await advance(10_000);
    expect(authorizedFetch).toHaveBeenCalledWith("/api/telemetry/pipeline/TEST_job_1");
    const text = container.textContent ?? "";
    expect(text.split(SENTENCE).length - 1).toBe(2); // phases panel and event list
    expect(text).not.toContain("No events yet");
  });

  it("closes its stream when the page is left, and tries a stream that doesn't open once a minute", async () => {
    authorizedFetch.mockImplementation(async () => json({}));
    await render(<TelemetryPage />);
    await advance(TEN_MINUTES);
    const streams = STAND_IN_EventSource.all.filter((es) => es.url === "/api/telemetry/logs/stream");
    expect(streams.length).toBe(11);
    await leave();
    await advance(TEN_MINUTES);
    expect(STAND_IN_EventSource.all.filter((es) => es.url === "/api/telemetry/logs/stream").length).toBe(11);
    expect(STAND_IN_EventSource.open()).toEqual([]);
  });

  it("says so on the page while its stream doesn't open, and not while it is open", async () => {
    authorizedFetch.mockImplementation(async () => json({}));
    await render(<TelemetryPage />);
    await advance(TEN_MINUTES);
    expect(container.textContent).toContain("The live log stream doesn't open right now; it is tried again each minute.");
    await leave();
    STAND_IN_EventSource.reset("deliver", "connected");
    await render(<TelemetryPage />);
    await advance(10_000);
    expect(container.textContent).not.toContain("doesn't open right now");
  });
});
