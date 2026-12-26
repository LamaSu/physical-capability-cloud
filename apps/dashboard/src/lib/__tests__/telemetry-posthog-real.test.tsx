// @vitest-environment jsdom
/**
 * The real PostHog client, as the app sets it up: what it hands to the network after the app's
 * last step holds no address of the address bar, only declared patterns. PostHog adds addresses
 * by itself (the previous page, the session's first page and referrer); each is covered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/react", () => ({ init: vi.fn(), browserTracingIntegration: vi.fn(), replayIntegration: vi.fn() }));

const STAND_IN_fetch = vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));

beforeEach(() => {
  vi.stubEnv("VITE_POSTHOG_KEY", "TEST_key");
  vi.stubEnv("VITE_POSTHOG_HOST", "http://127.0.0.1:9");
  vi.stubEnv("VITE_GA_MEASUREMENT_ID", "");
  vi.stubEnv("VITE_SENTRY_DSN", "");
  vi.stubGlobal("fetch", STAND_IN_fetch);
  vi.resetModules();
  localStorage.clear();
  document.cookie.split(";").forEach((c) => { document.cookie = c.split("=")[0] + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/"; });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("the real PostHog client sends patterns only", () => {
  it("a session that starts on /discover?note=… and goes to a job page, then elsewhere: no id, no query leaves", async () => {
    window.history.replaceState(null, "", "/discover?note=TEST_typed_words&utm_source=TEST_campaign");
    const { default: posthog } = await import("posthog-js");
    const { initTelemetry, trackPageView, trackEvent } = await import("../telemetry.js");
    initTelemetry();
    const sent: Array<{ event: string; properties?: Record<string, unknown>; $set?: unknown; $set_once?: unknown }> = [];
    posthog.on("eventCaptured", (e) => { sent.push(e as (typeof sent)[number]); });

    trackPageView("/discover?note=TEST_typed_words&utm_source=TEST_campaign");
    window.history.pushState(null, "", "/jobs/TEST_job_1?tab=TEST_tab");
    trackPageView("/jobs/TEST_job_1?tab=TEST_tab");
    window.history.pushState(null, "", "/discover");
    trackPageView("/discover");
    trackEvent("TEST_event", { count: 3 });

    expect(sent.map((e) => e.event)).toEqual(["$pageview", "$pageview", "$pageview", "TEST_event"]);
    const third = sent[2]!.properties!;
    expect(third.$prev_pageview_pathname).toBe("/jobs/:jobId");
    expect(third.$session_entry_url).toBe(window.location.origin + "/discover");
    expect(JSON.stringify(sent)).not.toContain("TEST_job_1");
    expect(JSON.stringify(sent)).not.toContain("TEST_typed_words");
    expect(JSON.stringify(sent)).not.toContain("TEST_tab");
    expect(JSON.stringify(sent)).not.toContain("TEST_campaign");
  });
});
