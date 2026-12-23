// @vitest-environment jsdom

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  applyTheme,
  readStoredTheme,
  resolveTheme,
  storeTheme,
  systemPrefersDark,
  useTheme,
  THEME_STORAGE_KEY,
  type ThemeChoice,
} from "./theme.js";

const themeAtLoad = document.documentElement.getAttribute("data-theme");
const storedAtLoad = localStorage.getItem("pcc.theme");

const actGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previousActEnvironment = actGlobal.IS_REACT_ACT_ENVIRONMENT;
actGlobal.IS_REACT_ACT_ENVIRONMENT = true;
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const mounted = new Map<Root, HTMLElement>();

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  delete (window as unknown as { matchMedia?: unknown }).matchMedia;
});

afterEach(() => {
  for (const [root, host] of mounted) {
    act(() => root.unmount());
    host.remove();
  }
  mounted.clear();
  vi.restoreAllMocks();
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  if (originalMatchMedia) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  } else {
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  }
});

afterAll(() => {
  if (previousActEnvironment === undefined) {
    delete actGlobal.IS_REACT_ACT_ENVIRONMENT;
  } else {
    actGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

function stubMedia(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const media = {
    get matches() { return dark; },
    media: "(prefers-color-scheme: dark)",
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === "change") listeners.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === "change") listeners.delete(listener);
    },
  } as MediaQueryList;
  window.matchMedia = vi.fn((query: string) => query === "(prefers-color-scheme: dark)"
    ? media
    : { ...media, media: query, matches: false });
  return {
    listeners,
    change(nextDark: boolean) {
      dark = nextDark;
      const event = new Event("change");
      for (const listener of listeners) {
        if (typeof listener === "function") listener(event);
        else listener.handleEvent(event);
      }
    },
  };
}

function mountTheme() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.set(root, host);
  let current: ReturnType<typeof useTheme>;
  function Probe() {
    current = useTheme();
    return React.createElement("span", null, `${current.choice}:${current.theme}`);
  }
  act(() => root.render(React.createElement(Probe)));
  return {
    host,
    setChoice(choice: ThemeChoice) { current.setChoice(choice); },
    unmount() {
      act(() => root.unmount());
      mounted.delete(root);
      host.remove();
    },
  };
}

describe("themes", () => {
  it("leaves the theme alone on import", () => {
    expect(themeAtLoad).toBeNull();
    expect(storedAtLoad).toBeNull();
  });

  it("names the theme key", () => {
    expect(THEME_STORAGE_KEY).toBe("pcc.theme");
  });

  it("reads only exact theme choices", () => {
    expect(readStoredTheme()).toBe("system");
    for (const choice of ["light", "dark"] as const) {
      localStorage.setItem("pcc.theme", choice);
      expect(readStoredTheme()).toBe(choice);
    }
    for (const value of ["system", "blue", "Dark", " dark", ""]) {
      localStorage.setItem("pcc.theme", value);
      expect(readStoredTheme()).toBe("system");
    }
    const getItem = vi.fn(() => { throw new Error("unavailable"); });
    expect(readStoredTheme({ getItem })).toBe("system");
    expect(readStoredTheme(null)).toBe("system");
    localStorage.setItem("pcc.theme", "dark");
    expect(readStoredTheme({ getItem: () => "light" })).toBe("light");
    const getter = vi.spyOn(globalThis, "localStorage", "get")
      .mockImplementation(() => { throw new Error("unavailable"); });
    try {
      expect(readStoredTheme()).toBe("system");
    } finally {
      getter.mockRestore();
    }
  });

  it("stores and removes theme choices safely", () => {
    for (const choice of ["light", "dark"] as const) {
      storeTheme(choice);
      expect(localStorage.getItem("pcc.theme")).toBe(choice);
    }
    storeTheme("system");
    expect(localStorage.getItem("pcc.theme")).toBeNull();
    const unavailable = {
      setItem() { throw new Error("unavailable"); },
      removeItem() { throw new Error("unavailable"); },
    };
    for (const choice of ["light", "dark", "system"] as const) {
      expect(() => storeTheme(choice, unavailable)).not.toThrow();
      expect(() => storeTheme(choice, null)).not.toThrow();
    }
    const storage = { setItem: vi.fn(), removeItem: vi.fn() };
    storeTheme("light", storage);
    expect(storage.setItem).toHaveBeenCalledWith("pcc.theme", "light");
    storeTheme("system", storage);
    expect(storage.removeItem).toHaveBeenCalledWith("pcc.theme");
    const getter = vi.spyOn(globalThis, "localStorage", "get")
      .mockImplementation(() => { throw new Error("unavailable"); });
    try {
      expect(() => storeTheme("dark")).not.toThrow();
    } finally {
      getter.mockRestore();
    }
  });

  it("reads the system theme safely", () => {
    expect(systemPrefersDark()).toBe(false);
    expect(systemPrefersDark(null)).toBe(false);
    const media = stubMedia(true);
    expect(systemPrefersDark()).toBe(true);
    media.change(false);
    expect(systemPrefersDark()).toBe(false);
    const win = {
      matchMedia: vi.fn((query: string) => ({
        matches: query === "(prefers-color-scheme: dark)",
      }) as MediaQueryList),
    };
    expect(systemPrefersDark(win)).toBe(true);
    expect(win.matchMedia).toHaveBeenCalledWith("(prefers-color-scheme: dark)");
    window.matchMedia = () => { throw new Error("unavailable"); };
    expect(systemPrefersDark()).toBe(false);
  });

  it("resolves every theme choice", () => {
    for (const prefersDark of [false, true]) {
      expect(resolveTheme("light", prefersDark)).toBe("light");
      expect(resolveTheme("dark", prefersDark)).toBe("dark");
      expect(resolveTheme("system", prefersDark)).toBe(prefersDark ? "dark" : "light");
    }
  });

  it("applies themes without storing them", () => {
    applyTheme("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    applyTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    applyTheme("dark");
    applyTheme("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    const root = document.createElement("div");
    applyTheme("dark", root);
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(localStorage.getItem("pcc.theme")).toBeNull();
    localStorage.setItem("pcc.theme", "dark");
    applyTheme("light");
    expect(localStorage.getItem("pcc.theme")).toBe("dark");
    expect(() => applyTheme("dark", null)).not.toThrow();
  });

  it("follows system theme changes through the hook", () => {
    const media = stubMedia(false);
    const probe = mountTheme();
    expect(probe.host.textContent).toBe("system:light");
    act(() => media.change(true));
    expect(probe.host.textContent).toBe("system:dark");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("sets theme choices through the hook", () => {
    const media = stubMedia(false);
    const probe = mountTheme();
    act(() => probe.setChoice("dark"));
    expect(probe.host.textContent).toBe("dark:dark");
    expect(localStorage.getItem("pcc.theme")).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    act(() => probe.setChoice("system"));
    expect(localStorage.getItem("pcc.theme")).toBeNull();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(probe.host.textContent).toBe("system:light");
    act(() => media.change(true));
    expect(probe.host.textContent).toBe("system:dark");
  });

  it("observes theme changes outside the hook", () => {
    stubMedia(true);
    const probe = mountTheme();
    expect(probe.host.textContent).toBe("system:dark");
    act(() => applyTheme("light"));
    expect(probe.host.textContent).toBe("light:light");
  });

  it("keeps theme consumers in sync", () => {
    const media = stubMedia(false);
    const first = mountTheme();
    const second = mountTheme();
    act(() => first.setChoice("dark"));
    expect(first.host.textContent).toBe("dark:dark");
    expect(second.host.textContent).toBe(first.host.textContent);
    act(() => second.setChoice("light"));
    expect(second.host.textContent).toBe("light:light");
    expect(first.host.textContent).toBe(second.host.textContent);
    first.unmount();
    act(() => second.setChoice("system"));
    act(() => media.change(true));
    expect(second.host.textContent).toBe("system:dark");
  });

  it("observes theme choices from another tab", () => {
    stubMedia(false);
    const probe = mountTheme();
    localStorage.setItem("pcc.theme", "dark");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: "pcc.theme" })));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(probe.host.textContent).toBe("dark:dark");
    localStorage.clear();
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: null })));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(probe.host.textContent).toBe("system:light");
    localStorage.setItem("pcc.theme", "dark");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" })));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(probe.host.textContent).toBe("system:light");
  });

  it("removes theme listeners on unmount", () => {
    const media = stubMedia(false);
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const probe = mountTheme();
    expect(media.listeners.size).toBe(1);
    const storageListener = add.mock.calls.find(([name]) => name === "storage")?.[1];
    expect(storageListener).toBeTypeOf("function");
    probe.unmount();
    expect(media.listeners.size).toBe(0);
    expect(remove).toHaveBeenCalledWith("storage", storageListener);
  });

  it("exports the theme helpers", async () => {
    const exports = await import("./index.js");
    for (const name of [
      "applyTheme", "readStoredTheme", "resolveTheme", "storeTheme", "systemPrefersDark", "useTheme",
    ] as const) {
      expect(exports[name]).toBeTypeOf("function");
    }
    expect(exports.THEME_STORAGE_KEY).toBe("pcc.theme");
  });
});
