// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOutcome } from "../lib/refusal-text.js";
import { STAND_IN_EventSource } from "../lib/__tests__/stand-in-event-source.js";

const { STAND_IN_authorizedFetch } = vi.hoisted(() => ({ STAND_IN_authorizedFetch: vi.fn() }));
vi.mock("../lib/authorized-fetch.js", async (original) => ({
  ...(await original<typeof import("../lib/authorized-fetch.js")>()),
  authorizedFetch: (...a: unknown[]) => STAND_IN_authorizedFetch(...a),
}));

import { TelemetryPage } from "../pages/TelemetryPage.js";
import { TracesPage } from "../pages/TracesPage.js";
import { ActivityFeed } from "../components/onboard/ActivityFeed.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

let root: Root | null = null;
let host: HTMLDivElement;
async function mount(node: React.ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root!.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>); });
}
async function settle(ms = 50) {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, ms / 5)); });
}

// A 429's wait holds every later call of the pages (lib/api.ts): those cases start an hour apart.
let clock = Date.now();
function ownHour() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime((clock += 3_600_000));
  });
}
beforeEach(() => {
  STAND_IN_authorizedFetch.mockReset();
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  STAND_IN_EventSource.reset("refuse");
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("one reading of an answer", () => {
  const now = Date.parse("2026-01-01T10:00:00Z");
  it.each([
    ["429 with a reason", "busy", () => json(429, { error: "TEST_too_many" })],
    ["503 with Retry-After and a reason", "busy", () => json(503, { message: "TEST_restarting" }, { "retry-after": "30" })],
    ["503 without Retry-After and a reason", "off", () => json(503, { error: "TEST_feature_off" })],
    ["403 with a reason", "refused", () => json(403, { error: "TEST_no_right" })],
    ["502 from a proxy", "unreachable", () => json(502, { error: "TEST_bad_gateway" })],
    ["522 from a proxy", "unreachable", () => json(522, { error: "TEST_timeout" })],
    ["500 with a body without a reason", "unreachable", () => json(500, { ok: false })],
    ["200 with an empty list", "answered", () => json(200, { events: [] })],
  ])("%s reads as %s", async (_name, kind, res) => {
    expect((await readOutcome(res(), now)).kind).toBe(kind);
  });

  it("no answer at all reads as unreachable", async () => {
    expect(await readOutcome(null)).toEqual({ kind: "unreachable", status: null });
  });

  it("busy carries the time to try again from Retry-After", async () => {
    const o = await readOutcome(json(429, { error: "TEST_slow_down" }, { "retry-after": "30" }), now);
    expect(o).toEqual({ kind: "busy", text: "TEST_slow_down", retryAt: new Date(now + 30_000) });
  });
});

describe("the telemetry page", () => {
  ownHour();
  it("a 429 with the server's words shows those words and when to try again, no total and no 'can't be reached'", async () => {
    STAND_IN_authorizedFetch.mockImplementation(async () => json(429, { error: "TEST_telemetry_busy" }, { "retry-after": "20" }));
    await mount(<TelemetryPage />);
    await settle();
    const text = host.textContent ?? "";
    expect(text).toContain("TEST_telemetry_busy");
    expect(text).toContain("try again after");
    expect(text).not.toContain("The server can't be reached.");
    expect(text).not.toContain("Total Events");
    expect(text).not.toContain("No active jobs");
  });

  it("a 503 without Retry-After reads as a part that is switched off, in the server's words", async () => {
    STAND_IN_authorizedFetch.mockImplementation(async () => json(503, { error: "TEST_telemetry_off" }));
    await mount(<TelemetryPage />);
    await settle();
    const text = host.textContent ?? "";
    expect(text).toContain("TEST_telemetry_off");
    expect(text).toContain("switched off or not ready");
    expect(text).not.toContain("The server can't be reached.");
  });

  it("a 502 from a proxy reads as unreachable", async () => {
    STAND_IN_authorizedFetch.mockImplementation(async () => json(502, { error: "TEST_proxy" }));
    await mount(<TelemetryPage />);
    await settle();
    expect(host.textContent).toContain("The server can't be reached.");
    expect(host.textContent).not.toContain("TEST_proxy");
  });
});

describe("the activity feed", () => {
  ownHour();
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it("a 503 with Retry-After shows the server's words and no 'waiting for events'", async () => {
    globalThis.fetch = vi.fn(async function STAND_IN_fetch() { return json(503, { message: "TEST_feed_busy" }, { "retry-after": "60" }); }) as typeof fetch;
    await mount(<ActivityFeed pollIntervalMs={60_000} />);
    await settle();
    const text = host.textContent ?? "";
    expect(text).toContain("TEST_feed_busy");
    expect(text).toContain("busy");
    expect(text).not.toContain("can't be reached");
    expect(text).not.toContain("Waiting for events");
  });

  it("no answer at all says the feed can't be reached, not 'waiting for events'", async () => {
    globalThis.fetch = vi.fn(async function STAND_IN_fetch() { throw new TypeError("TEST_network_down"); }) as typeof fetch;
    await mount(<ActivityFeed pollIntervalMs={60_000} />);
    await settle();
    expect(host.textContent).toContain("can't be reached");
    expect(host.textContent).not.toContain("Waiting for events");
  });
});

describe("the traces page", () => {
  it("a stream that doesn't open and a 429 with words: the words show, and no count of 0", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    STAND_IN_authorizedFetch.mockImplementation(async () => json(429, { error: "TEST_traces_busy" }));
    await mount(<TracesPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    vi.useRealTimers();
    await settle();
    const text = host.textContent ?? "";
    expect(text).toContain("TEST_traces_busy");
    expect(text).not.toContain("can't be reached");
    expect(text).not.toContain("0 traces");
    expect(text).not.toContain("Completed");
  });
});
