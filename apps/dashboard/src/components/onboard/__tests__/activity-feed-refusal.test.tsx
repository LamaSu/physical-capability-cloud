// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@pcc/ui", () => ({ cn: (...parts: unknown[]) => parts.filter(Boolean).join(" ") }));

import { ActivityFeed } from "../ActivityFeed.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STAND_IN_fetch = vi.fn();
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  STAND_IN_fetch.mockReset();
  vi.stubGlobal("fetch", STAND_IN_fetch);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function show() {
  await act(async () => root.render(<ActivityFeed endpoint="/TEST/events" pollIntervalMs={1000} />));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

describe("the onboarding activity feed", () => {
  it("shows the server's sentence when the feed is refused, not a feed that is only quiet", async () => {
    STAND_IN_fetch.mockImplementation(async () => new Response(JSON.stringify({ error: "not_found", message: "TEST no such feed" }), { status: 404 }));
    await show();
    expect(container.textContent).toContain("TEST no such feed");
    expect(container.textContent).not.toContain("Waiting for events");
  });

  it("an answer without the server's reason reads as unreachable and names the status", async () => {
    STAND_IN_fetch.mockImplementation(async () => new Response("", { status: 403 }));
    await show();
    expect(container.textContent).toContain("The event feed can't be reached (403).");
  });

  it("a server error is not a refusal: it says the feed can't be reached", async () => {
    STAND_IN_fetch.mockImplementation(async () => new Response(JSON.stringify({ error: "TEST_bad_gateway" }), { status: 502 }));
    await show();
    expect(container.textContent).toContain("The event feed can't be reached (502).");
    expect(container.textContent).not.toContain("refused");
    expect(container.textContent).not.toContain("Waiting for events");
  });

  it("still waits quietly while the feed answers with nothing", async () => {
    STAND_IN_fetch.mockImplementation(async () => new Response(JSON.stringify({ events: [] }), { status: 200 }));
    await show();
    expect(container.textContent).toContain("Waiting for events");
  });
});
