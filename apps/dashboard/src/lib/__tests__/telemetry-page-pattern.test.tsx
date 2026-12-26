// @vitest-environment jsdom
/**
 * With statistics on, a page view leaves only as its route's declared pattern: no query, no id,
 * and the addresses the libraries add by themselves are replaced or removed the same way.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useNavigate } from "react-router-dom";

const mocks = vi.hoisted(() => ({ posthogInit: vi.fn(), capture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: { init: mocks.posthogInit, capture: mocks.capture, identify: vi.fn() } }));
vi.mock("@sentry/react", () => ({ init: vi.fn(), browserTracingIntegration: vi.fn(), replayIntegration: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubEnv("VITE_POSTHOG_KEY", "TEST_key");
  vi.stubEnv("VITE_GA_MEASUREMENT_ID", "G-TEST");
  vi.stubEnv("VITE_SENTRY_DSN", "");
  vi.resetModules();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  document.head.querySelectorAll("script").forEach((s) => s.remove());
});

describe("page views leave as the declared pattern of their route", () => {
  it("the page-tracking caller on /discover?note=… and on a job page sends only the patterns", async () => {
    const { usePageTracking } = await import("../../hooks/use-page-tracking.js");
    const gtag = vi.fn();
    window.gtag = gtag;
    let go: (to: string) => void = () => {};
    function Tracked() {
      usePageTracking();
      go = useNavigate();
      return null;
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<MemoryRouter initialEntries={["/discover?note=TEST_typed_words"]}><Tracked /></MemoryRouter>); });
    await act(async () => { go("/jobs/TEST_job_1?tab=TEST_tab#TEST_part"); });
    await act(async () => { go("/TEST_undeclared/TEST_secret"); });

    expect(mocks.capture.mock.calls).toEqual([
      ["$pageview", { $current_url: window.location.origin + "/discover" }],
      ["$pageview", { $current_url: window.location.origin + "/jobs/:jobId" }],
    ]);
    expect(gtag.mock.calls.filter(([kind]) => kind === "event").map(([, , p]) => p.page_path)).toEqual(["/discover", "/jobs/:jobId"]);
    expect(gtag.mock.calls.filter(([kind]) => kind === "set").map(([, p]) => p.page_location)).toEqual([
      window.location.origin + "/discover", window.location.origin + "/jobs/:jobId",
    ]);
    expect(JSON.stringify([mocks.capture.mock.calls, gtag.mock.calls])).not.toContain("TEST_");
  });

  it("the addresses PostHog adds to an outgoing event by itself are replaced by the pattern or removed", async () => {
    const { initTelemetry } = await import("../telemetry.js");
    initTelemetry();
    const beforeSend = (mocks.posthogInit.mock.calls[0]![1] as { before_send: (e: unknown) => unknown }).before_send;
    const origin = window.location.origin;
    const outgoing = beforeSend({
      event: "TEST_event",
      properties: {
        $current_url: `${origin}/jobs/TEST_job_1?note=TEST_typed_words`,
        $pathname: "/jobs/TEST_job_1",
        $referrer: "https://elsewhere.invalid/TEST_undeclared?q=TEST_q",
        count: 3,
      },
      $set_once: { $initial_current_url: `${origin}/discover?note=TEST_typed_words`, $initial_pathname: "/discover" },
    });
    expect(outgoing).toEqual({
      event: "TEST_event",
      properties: { $current_url: `${origin}/jobs/:jobId`, $pathname: "/jobs/:jobId", count: 3 },
      $set_once: { $initial_current_url: `${origin}/discover`, $initial_pathname: "/discover" },
    });
  });

  it("GA4's own address is the pattern from the start", async () => {
    window.history.replaceState(null, "", "/jobs/TEST_job_1?note=TEST_typed_words");
    const { initTelemetry } = await import("../telemetry.js");
    initTelemetry();
    const config = (window.dataLayer as unknown[]).map((a) => Array.from(a as ArrayLike<unknown>)).filter((a) => a[0] === "config").pop()!;
    expect(config[2]).toMatchObject({ send_page_view: false, page_location: window.location.origin + "/jobs/:jobId", page_referrer: "" });
    window.history.replaceState(null, "", "/");
  });
});
