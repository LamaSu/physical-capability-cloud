// @vitest-environment jsdom
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("wagmi", () => ({
  useAccount: () => ({ isConnected: false }),
  useSignMessage: () => ({ signMessageAsync: vi.fn() }),
  useConnect: () => ({ connectors: [], connect: vi.fn() }),
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useConnectionEffect: () => {},
}));
vi.mock("../providers/WalletProvider.js", () => ({ WalletProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("../lib/telemetry.js", () => ({
  Sentry: { ErrorBoundary: ({ children }: { children: ReactNode }) => children },
  trackPageView: vi.fn(),
}));
vi.mock("../components/PageTransition.js", () => ({ PageTransition: ({ children }: { children: ReactNode }) => children }));
vi.mock("../SpatialApp.js", () => ({ SpatialApp: () => <div data-testid="spatial-app" /> }));
vi.mock("../pages/AgentChatPage.js", () => ({ AgentChatPage: () => <div data-testid="agent-chat" /> }));
vi.mock("../pages/LoginPage.js", () => ({ LoginPage: () => <div data-testid="login-page" /> }));
vi.mock("@pcc/ui", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pcc/ui")>(),
  ParticleBackground: () => null,
}));

import { App } from "../App.js";
import { adoptApiKey, useAuthStore } from "../stores/auth-store.js";
import { useUIStore, type InterfaceMode } from "../stores/ui-store.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let originalPath: string;
let originalAuth: ReturnType<typeof useAuthStore.getState>;
let originalUI: ReturnType<typeof useUIStore.getState>;
let originalStorage: [string, string][];

beforeAll(async () => {
  await import("../pages/VisionPage.js");
}, 60_000);

beforeEach(() => {
  originalPath = window.location.pathname + window.location.search + window.location.hash;
  originalAuth = useAuthStore.getState();
  originalUI = useUIStore.getState();
  originalStorage = Array.from({ length: localStorage.length }, (_, index) => {
    const key = localStorage.key(index)!;
    return [key, localStorage.getItem(key)!];
  });
  adoptApiKey(null);
  localStorage.clear();
  useAuthStore.setState({ isAuthenticated: false, sessionToken: null });
  useUIStore.setState(useUIStore.getInitialState());
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin);
    const method = init.method ?? request?.method ?? "GET";
    if (method === "GET" && url.pathname === "/api/auth/me") {
      return new Response(JSON.stringify({ error: "session_required" }), { status: 401 });
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState({}, "", originalPath);
  adoptApiKey(null);
  useAuthStore.setState(originalAuth);
  useUIStore.setState(originalUI);
  localStorage.clear();
  for (const [key, value] of originalStorage) localStorage.setItem(key, value);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderAt(path: string, mode: InterfaceMode, signedIn = false) {
  useAuthStore.setState({ isAuthenticated: signedIn, sessionToken: null });
  useUIStore.getState().setMode(mode);
  window.history.replaceState({}, "", path);
  await act(async () => root.render(<App />));
}

describe("public Vision route", () => {
  it.each([false, true])("C6: /vision shows the approved title with signedIn=%s", async (signedIn) => {
    await renderAt("/vision", "spatial", signedIn);
    await vi.waitFor(() => {
      expect(container.querySelectorAll("h1")).toHaveLength(1);
      expect(container.querySelector("h1")?.textContent).toBe("Vision");
    });
    expect(container.querySelector('[data-testid="login-page"]')).toBeNull();
    expect(container.querySelector('[data-testid="spatial-app"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-chat"]')).toBeNull();
  });
});
