// @vitest-environment jsdom
/**
 * The page's query client tries a busy read again once, after exactly the time the server gave,
 * and every other failed read as before.
 */
import React, { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@pcc/ui", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Sidebar: () => null, TopBar: () => null, StatusBar: () => null, ParticleBackground: () => null,
}));
vi.mock("../components/nav-config.js", () => ({ navGroups: [] }));
vi.mock("../providers/WalletProvider.js", () => ({ WalletProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("../lib/telemetry.js", () => ({ Sentry: { ErrorBoundary: ({ children }: { children: ReactNode }) => children }, trackPageView: vi.fn() }));
vi.mock("../SpatialApp.js", () => ({ SpatialApp: () => null }));

import { queryClient } from "../App.js";
import { apiGet } from "../lib/api.js";

function STAND_IN_fetch(first: Response) {
  return vi.fn().mockResolvedValueOnce(first).mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
}

// A 429's wait holds every later call (lib/api.ts): each case starts an hour after the last.
let clock = Date.parse("2026-01-01T10:00:00Z");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime((clock += 3_600_000)); queryClient.clear(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); queryClient.clear(); });

describe("the page's query client and Retry-After", () => {
  it("a 429 with Retry-After: 5 is asked again after 5 s and not before", async () => {
    const fetch = STAND_IN_fetch(new Response('{"error":"rate_limited","message":"TEST_busy"}', { status: 429, headers: { "Retry-After": "5" } }));
    vi.stubGlobal("fetch", fetch);
    const read = queryClient.fetchQuery({ queryKey: ["TEST_busy"], queryFn: () => apiGet("/TEST_busy") });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(read).resolves.toEqual({ ok: true });
  });

  it("a 503 with Retry-After: 7 is asked again after 7 s and not before", async () => {
    const fetch = STAND_IN_fetch(new Response('{"error":"TEST_off"}', { status: 503, headers: { "Retry-After": "7" } }));
    vi.stubGlobal("fetch", fetch);
    const read = queryClient.fetchQuery({ queryKey: ["TEST_off"], queryFn: () => apiGet("/TEST_off") });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(read).resolves.toEqual({ ok: true });
  });

  it("a 500 is tried again once after the usual short delay, as before", async () => {
    const fetch = STAND_IN_fetch(new Response('{"error":"TEST_broken"}', { status: 500 }));
    vi.stubGlobal("fetch", fetch);
    const read = queryClient.fetchQuery({ queryKey: ["TEST_broken"], queryFn: () => apiGet("/TEST_broken") });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(read).resolves.toEqual({ ok: true });
  });

  it("the error carries the status and the Retry-After seconds", async () => {
    vi.stubGlobal("fetch", STAND_IN_fetch(new Response('{"error":"TEST_off"}', { status: 503, headers: { "Retry-After": "7" } })));
    await expect(apiGet("/TEST_off")).rejects.toMatchObject({ status: 503, retryAfterS: 7, message: "TEST_off" });
  });
});
