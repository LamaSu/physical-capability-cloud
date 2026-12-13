// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ParticleBackground } from "./ParticleBackground.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const QUERY = "(prefers-reduced-motion: reduce)";

describe("Particle motion", () => {
  let host: HTMLDivElement;
  let root: Root | undefined;
  let matching: boolean;
  let visibility: DocumentVisibilityState;
  let nextFrame: number;
  let frames: Map<number, FrameRequestCallback>;
  let mediaListeners: Set<EventListenerOrEventListenerObject>;
  let matchDescriptor: PropertyDescriptor | undefined;
  let visibilityDescriptor: PropertyDescriptor | undefined;
  let media: MediaQueryList;

  const addMedia = vi.fn();
  const removeMedia = vi.fn();
  const requestFrame = vi.fn();
  const cancelFrame = vi.fn();

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = undefined;
    matching = false;
    visibility = "visible";
    nextFrame = 0;
    frames = new Map();
    mediaListeners = new Set();
    matchDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

    addMedia.mockReset().mockImplementation((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "change") mediaListeners.add(listener);
    });
    removeMedia.mockReset().mockImplementation((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "change") mediaListeners.delete(listener);
    });
    media = {
      get matches() { return matching; },
      media: QUERY,
      onchange: null,
      addEventListener: addMedia,
      removeEventListener: removeMedia,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    } as MediaQueryList;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => query === QUERY ? media : { ...media, matches: false, media: query }),
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    requestFrame.mockReset().mockImplementation((callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
    cancelFrame.mockReset().mockImplementation((id: number) => frames.delete(id));
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(window, "addEventListener");
    vi.spyOn(window, "removeEventListener");
    vi.spyOn(document, "addEventListener");
    vi.spyOn(document, "removeEventListener");
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (matchDescriptor) Object.defineProperty(window, "matchMedia", matchDescriptor);
    else Reflect.deleteProperty(window, "matchMedia");
    if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
    else Reflect.deleteProperty(document, "visibilityState");
  });

  function mount() {
    root = createRoot(host);
    act(() => root?.render(React.createElement(ParticleBackground)));
  }

  function runFrames() {
    const pending = [...frames.entries()];
    frames.clear();
    act(() => {
      for (const [, callback] of pending) callback(0);
    });
  }

  function setVisibility(value: DocumentVisibilityState) {
    visibility = value;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
  }

  function setMatching(value: boolean) {
    matching = value;
    const event = new Event("change") as MediaQueryListEvent;
    act(() => {
      for (const listener of [...mediaListeners]) {
        if (typeof listener === "function") listener.call(media, event);
        else listener.handleEvent(event);
      }
    });
  }

  function expectActiveCanvas() {
    const canvas = host.querySelector("canvas");
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
    expect(canvas?.className).toBe("fixed inset-0 pointer-events-none");
    expect(canvas?.getAttribute("aria-hidden")).toBe("true");
    expect(HTMLCanvasElement.prototype.getContext).toHaveBeenCalledWith("2d");
    expect(frames.size).toBe(1);
    runFrames();
    expect(frames.size).toBe(1);
  }

  it("omits the canvas for reduced motion", () => {
    matching = true;
    mount();
    expect(host.querySelector("canvas")).toBeNull();
    expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
  });

  it("keeps one frame chain for motion", () => {
    mount();
    expect(window.matchMedia).toHaveBeenCalled();
    expect(vi.mocked(window.matchMedia).mock.calls.every(([query]) => query === QUERY)).toBe(true);
    expectActiveCanvas();
  });

  it("runs without a motion query", () => {
    Reflect.deleteProperty(window, "matchMedia");
    mount();
    expectActiveCanvas();
  });

  it("runs when the motion query throws", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => { throw new Error("motion query unavailable"); }),
    });
    mount();
    expectActiveCanvas();
  });

  it("pauses hidden motion and resumes once", () => {
    mount();
    expect(frames.size).toBe(1);
    const pending = [...frames.keys()];
    setVisibility("hidden");
    expect(cancelFrame).toHaveBeenCalledWith(pending[0]);
    expect(frames.size).toBe(0);
    const requests = requestFrame.mock.calls.length;
    runFrames();
    expect(requestFrame).toHaveBeenCalledTimes(requests);
    expect(frames.size).toBe(0);
    setVisibility("visible");
    expect(frames.size).toBe(1);
    setVisibility("visible");
    expect(frames.size).toBe(1);
    expect(requestFrame).toHaveBeenCalledTimes(requests + 1);
  });

  it("waits for visibility before motion", () => {
    visibility = "hidden";
    mount();
    expect(frames.size).toBe(0);
    expect(requestFrame).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(frames.size).toBe(1);
  });

  it("follows motion preference changes", () => {
    mount();
    expect(frames.size).toBe(1);
    expect(mediaListeners.size).toBe(1);
    setMatching(true);
    expect(host.querySelector("canvas")).toBeNull();
    expect(frames.size).toBe(0);
    setMatching(false);
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
    expect(frames.size).toBe(1);
  });

  it("cleans up motion listeners and frames", () => {
    mount();
    const resizeAdds = vi.mocked(window.addEventListener).mock.calls.filter(([type]) => type === "resize");
    const visibilityAdds = vi.mocked(document.addEventListener).mock.calls.filter(([type]) => type === "visibilitychange");
    const mediaAdds = addMedia.mock.calls.filter(([type]) => type === "change");
    expect(resizeAdds).toHaveLength(1);
    expect(visibilityAdds).toHaveLength(1);
    expect(mediaAdds).toHaveLength(1);
    act(() => root?.unmount());
    root = undefined;
    expect(frames.size).toBe(0);
    expect(mediaListeners.size).toBe(0);
    for (const [type, listener] of resizeAdds) {
      expect(window.removeEventListener).toHaveBeenCalledWith(type, listener);
    }
    for (const [type, listener] of visibilityAdds) {
      expect(document.removeEventListener).toHaveBeenCalledWith(type, listener);
    }
    for (const [type, listener] of mediaAdds) {
      expect(removeMedia).toHaveBeenCalledWith(type, listener);
    }
  });

  it("pauses motion when a running frame finds the page hidden", () => {
    mount();
    expect(frames.size).toBe(1);
    const requests = requestFrame.mock.calls.length;
    visibility = "hidden";
    runFrames();
    expect(requestFrame).toHaveBeenCalledTimes(requests);
    expect(frames.size).toBe(0);
    setVisibility("visible");
    expect(frames.size).toBe(1);
    expect(requestFrame).toHaveBeenCalledTimes(requests + 1);
  });

  it("keeps one motion chain through strict effects", () => {
    function activeListeners(adds: unknown[][], removes: unknown[][], type: string) {
      const balances = new Map<unknown, number>();
      for (const [event, listener] of adds) {
        if (event === type) balances.set(listener, (balances.get(listener) ?? 0) + 1);
      }
      for (const [event, listener] of removes) {
        if (event === type) balances.set(listener, (balances.get(listener) ?? 0) - 1);
      }
      return [...balances.values()].filter(balance => balance !== 0);
    }

    function expectListeners(active: number[]) {
      expect(activeListeners(
        vi.mocked(window.addEventListener).mock.calls,
        vi.mocked(window.removeEventListener).mock.calls,
        "resize",
      )).toEqual(active);
      expect(activeListeners(
        vi.mocked(document.addEventListener).mock.calls,
        vi.mocked(document.removeEventListener).mock.calls,
        "visibilitychange",
      )).toEqual(active);
      expect(activeListeners(addMedia.mock.calls, removeMedia.mock.calls, "change")).toEqual(active);
    }

    root = createRoot(host);
    act(() => root?.render(React.createElement(React.StrictMode, null, React.createElement(ParticleBackground))));
    expect(frames.size).toBe(1);
    expectListeners([1]);
    expect(mediaListeners.size).toBe(1);
    act(() => root?.unmount());
    root = undefined;
    expect(frames.size).toBe(0);
    expectListeners([]);
    expect(mediaListeners.size).toBe(0);
  });

  it("adds the motion preference listener once", () => {
    mount();
    setMatching(true);
    setMatching(false);
    expect(addMedia.mock.calls.filter(([type]) => type === "change")).toHaveLength(1);
    expect(mediaListeners.size).toBe(1);
  });

  it("runs motion with an older media query", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });
    expect(() => mount()).not.toThrow();
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
    expect(frames.size).toBe(1);
    expect(() => act(() => root?.unmount())).not.toThrow();
    root = undefined;
    expect(frames.size).toBe(0);
  });
});
