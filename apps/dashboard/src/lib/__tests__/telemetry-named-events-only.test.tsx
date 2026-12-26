/**
 * The dashboard's analytics send named events with counted values only: no automatic capture,
 * no recording of sessions or console messages, and nothing a person typed.
 *
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

const { STAND_IN_posthogInit, STAND_IN_posthogCapture } = vi.hoisted(() => ({ STAND_IN_posthogInit: vi.fn(), STAND_IN_posthogCapture: vi.fn() }));
vi.mock("posthog-js", () => ({ default: { init: STAND_IN_posthogInit, capture: STAND_IN_posthogCapture, identify: vi.fn() } }));
vi.mock("@sentry/react", () => ({ init: vi.fn(), browserTracingIntegration: vi.fn(), replayIntegration: vi.fn(), setUser: vi.fn() }));
// The spatial view's own parts are not under test here.
vi.mock("@pcc/ui", () => ({ ParticleBackground: () => null }));
vi.mock("../../features/spatial/PanelManager.js", () => ({ PanelManager: () => null }));
vi.mock("../../features/chat/ChatBar.js", () => ({ ChatBar: () => null }));
vi.mock("../../features/chat/ChatSidebar.js", () => ({ ChatSidebar: () => null }));
vi.mock("../../features/gestures/HandTracker.js", () => ({ HandTracker: () => null }));
vi.mock("../../components/ConnectWallet.js", () => ({ ConnectWallet: () => null }));
vi.mock("../../components/ModeToggle.js", () => ({ ModeToggle: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("analytics send named events with counted values only", () => {
  it("PostHog starts with no automatic capture and no recording of sessions or console messages", async () => {
    vi.stubEnv("VITE_POSTHOG_KEY", "TEST_phc_key");
    vi.resetModules();
    const { initTelemetry } = await import("../telemetry.js");
    initTelemetry();
    const options = STAND_IN_posthogInit.mock.calls[0]![1] as Record<string, unknown>;
    expect(options.autocapture).toBe(false);
    expect(options.capture_pageleave).toBe(false);
    expect(options.disable_session_recording).toBe(true);
    expect(options.enable_recording_console_log).toBe(false);
    expect(options.enable_heatmaps).toBe(false);
    expect(options.capture_dead_clicks).toBe(false);
  });

  it("error reports record no session either, so the privacy statement's no-recording sentence holds for them too", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "TEST_dsn");
    vi.resetModules();
    const Sentry = await import("@sentry/react");
    const { initTelemetry } = await import("../telemetry.js");
    initTelemetry();
    expect(Sentry.init).toHaveBeenCalledTimes(1);
    const options = (Sentry.init as Mock).mock.calls[0]![0] as Record<string, unknown>;
    const statement = readFileSync(resolve(__dirname, "../../../public/privacy.md"), "utf8");
    const claim = statement.split(/(?<=\.)\s+/).find((s) => s.includes("no recording of sessions"));
    expect(claim).toBeDefined();
    expect(Sentry.replayIntegration).not.toHaveBeenCalled();
    expect(options).not.toHaveProperty("replaysSessionSampleRate");
    expect(options).not.toHaveProperty("replaysOnErrorSampleRate");
  });

  it("identifying a user gives error reports no identity", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "TEST_dsn");
    vi.resetModules();
    const Sentry = await import("@sentry/react");
    const { initTelemetry, identifyUser } = await import("../telemetry.js");
    initTelemetry();
    identifyUser("TEST_user", { wallet: "TEST_wallet" });
    expect(Sentry.setUser).not.toHaveBeenCalled();
  });

  it("without a key nothing starts and nothing is sent", async () => {
    vi.stubEnv("VITE_POSTHOG_KEY", "");
    vi.resetModules();
    const { initTelemetry, trackEvent } = await import("../telemetry.js");
    initTelemetry();
    trackEvent("TEST_event", { count: 1 });
    expect(STAND_IN_posthogInit).not.toHaveBeenCalled();
    expect(STAND_IN_posthogCapture).not.toHaveBeenCalled();
  });

  it("a chat command in the spatial view sends its length, never its words", async () => {
    vi.stubEnv("VITE_POSTHOG_KEY", "TEST_phc_key");
    vi.resetModules();
    const { useSpatialTelemetry } = await import("../../SpatialApp.js");
    let track: ((command: string) => void) | undefined;
    function Probe() { track = useSpatialTelemetry().trackChatCommand; return null; }
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(<Probe />); });
    track!("TEST_private words someone typed");
    act(() => root.unmount());
    const sent = STAND_IN_posthogCapture.mock.calls.find(([name]) => name === "spatial_chat_command");
    expect(sent?.[1]).toEqual({ length: "TEST_private words someone typed".length });
    expect(JSON.stringify(STAND_IN_posthogCapture.mock.calls)).not.toContain("TEST_private");
  });
});
