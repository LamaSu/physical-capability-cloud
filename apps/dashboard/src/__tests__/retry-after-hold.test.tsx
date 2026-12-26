// @vitest-environment jsdom
/**
 * A 429 with Retry-After holds every call of the page until its time: the second client (useJobs),
 * the telemetry page and the activity feed, on the application's own query client.
 */
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_EventSource } from "../lib/__tests__/stand-in-event-source.js";

vi.mock("@pcc/ui", async (original) => ({
  ...(await original<typeof import("@pcc/ui")>()),
  AppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Sidebar: () => null, TopBar: () => null, StatusBar: () => null, ParticleBackground: () => null,
}));
vi.mock("../components/nav-config.js", () => ({ navGroups: [] }));
vi.mock("../providers/WalletProvider.js", () => ({ WalletProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("../lib/telemetry.js", () => ({ Sentry: { ErrorBoundary: ({ children }: { children: ReactNode }) => children }, trackPageView: vi.fn() }));
vi.mock("../SpatialApp.js", () => ({ SpatialApp: () => null }));

import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../App.js";
import { useJobs } from "../api/hooks/use-pcc-data.js";
import { TelemetryPage } from "../pages/TelemetryPage.js";
import { ActivityFeed } from "../components/onboard/ActivityFeed.js";
import { apiGet } from "../lib/api.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ok = (path: string) => {
  if (path.includes("/api/jobs")) return { jobs: [] };
  if (path.includes("/api/telemetry/logs")) return { entries: [], sources: [] };
  if (path.includes("/api/telemetry/stats")) return { stats: { totalJobs: 0, activeJobs: 0, avgDuration_ms: 0, successRate: 0, totalEvents: 0, eventsPerMinute: 0 } };
  if (path.includes("/api/onboard/events")) return { events: [] };
  return { active: [], count: 0 };
};
/** Answers 429 with `Retry-After: seconds` to the first call whose path holds `busyPath`, every other call normally. */
function STAND_IN_fetch(busyPath: string, seconds: number) {
  let refused = false;
  return vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input instanceof Request ? input.url : input);
    if (!refused && path.includes(busyPath)) {
      refused = true;
      return new Response('{"error":"rate_limited","message":"TEST_busy"}', { status: 429, headers: { "Retry-After": String(seconds) } });
    }
    return new Response(JSON.stringify(ok(path)), { status: 200 });
  });
}

function Jobs({ status }: { status?: string }) {
  const q = useJobs(status ? { status } : undefined);
  return <div>{q.data ? `TEST_jobs_${q.data.length}` : "TEST_jobs_none"}</div>;
}

let root: Root | null = null;
let host: HTMLDivElement;
// Each case starts an hour after the last, so one case's wait never reaches into the next.
let clock = Date.parse("2026-01-01T10:00:00Z");
const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const render = async (node: ReactNode) => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>); });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime((clock += 3_600_000));
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  STAND_IN_EventSource.reset("hold" as never);
  queryClient.clear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a 429 with Retry-After holds every call until its time", () => {
  it("useJobs is refused for 30 s: neither it, the telemetry page nor the feed asks before then", async () => {
    const fetch = STAND_IN_fetch("/api/jobs", 30);
    vi.stubGlobal("fetch", fetch);
    await render(<Jobs />);
    await step(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    // Pages opened during the wait don't ask either.
    act(() => root?.unmount());
    host.remove();
    // A new read of the second client (other filter, so not the query already waiting) is held too.
    await render(<><Jobs /><Jobs status="TEST_open" /><TelemetryPage /><ActivityFeed /></>);
    // The first client is held by the second client's refusal, with the seconds left.
    await act(async () => { await expect(apiGet("/TEST_other")).rejects.toMatchObject({ status: 429, retryAfterS: expect.closeTo(30, 0) }); });
    await step(29_998);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("The server asked to wait");
    await step(1_200);
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
    expect(fetch.mock.calls.some(([u]) => String(u).includes("/api/jobs"))).toBe(true);
  });

  it("the telemetry page is refused for 20 s: no telemetry call before then, and it reads again after", async () => {
    const fetch = STAND_IN_fetch("/api/telemetry/stats", 20);
    vi.stubGlobal("fetch", fetch);
    await render(<TelemetryPage />);
    await step(1);
    const firstRound = fetch.mock.calls.length; // the page's first reads, one of them refused
    await step(19_990);
    expect(fetch).toHaveBeenCalledTimes(firstRound);
    await step(1_000);
    expect(fetch.mock.calls.length).toBeGreaterThan(firstRound);
  });

  it("the activity feed is refused for 10 s: it shows the wait and doesn't poll before then", async () => {
    const fetch = STAND_IN_fetch("/api/onboard/events", 10);
    vi.stubGlobal("fetch", fetch);
    await render(<ActivityFeed />);
    await step(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("TEST_busy");
    await step(9_990);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("The server asked to wait");
    await step(1_500);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
