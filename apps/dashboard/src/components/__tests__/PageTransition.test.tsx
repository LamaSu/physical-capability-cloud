// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router-dom";
import { PageTransition } from "../PageTransition.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; host: HTMLDivElement }> = [];

afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

function mount() {
  let navigate!: NavigateFunction;
  function Harness() {
    const location = useLocation();
    navigate = useNavigate();
    const text = location.pathname === "/first" ? "First page" : "Second page";
    return <PageTransition><p>{text}</p></PageTransition>;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  act(() => root.render(<MemoryRouter initialEntries={["/first"]}><Harness /></MemoryRouter>));
  return {
    host,
    go: () => act(() => navigate("/second")),
    changeSearch: () => act(() => navigate("/first?tab=2")),
  };
}

async function waitForOpacity(
  element: HTMLElement,
  startedAt: number,
  timeoutMs: number,
  accepts: (value: string) => boolean,
) {
  let lastOpacity = element.style.opacity;
  while (performance.now() - startedAt <= timeoutMs) {
    if (accepts(lastOpacity)) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    lastOpacity = element.style.opacity;
  }
  throw new Error(`Motion opacity timed out after ${timeoutMs} ms; last value: ${JSON.stringify(lastOpacity)}`);
}

describe("page motion", () => {
  it("replaces the old page immediately", () => {
    const { host, go } = mount();
    expect(host.querySelector("p")?.textContent).toBe("First page");

    go();

    const paragraphs = Array.from(host.querySelectorAll("p"));
    expect(paragraphs.filter((paragraph) => paragraph.textContent === "Second page")).toHaveLength(1);
    expect(paragraphs.filter((paragraph) => paragraph.textContent === "First page")).toHaveLength(0);
  });

  it("starts entry on a new element", () => {
    const { host, go } = mount();
    const previous = host.querySelector("p")?.parentElement;
    expect(previous).not.toBeNull();

    go();

    const paragraph = Array.from(host.querySelectorAll("p")).find((node) => node.textContent === "Second page");
    const current = paragraph?.parentElement;
    expect(current).toBeDefined();
    expect(current).not.toBe(previous);
    expect(current?.style.opacity).not.toBe("");
    expect(Number(current?.style.opacity)).toBeLessThan(1);
  });

  it("reaches full opacity after entry", async () => {
    const { host, go } = mount();
    go();
    const startedAt = performance.now();
    const current = host.querySelector("p")!.parentElement!;
    expect(current).not.toBeNull();

    await waitForOpacity(current, startedAt, 2000, (value) => value === "1");
  });

  it("keeps the entry fade short", async () => {
    const { host, go } = mount();
    go();
    const startedAt = performance.now();
    const current = host.querySelector("p")!.parentElement!;
    expect(current).not.toBeNull();
    expect(current.style.opacity).not.toBe("");
    expect(Number(current.style.opacity)).toBeLessThan(1);

    await waitForOpacity(current, startedAt, 1000, (value) => Number(value) > 0.9);
  });

  it("keeps page motion on a search change", () => {
    const { host, changeSearch } = mount();
    const previous = host.querySelector("p")?.parentElement;
    expect(previous).not.toBeNull();

    changeSearch();

    const paragraphs = Array.from(host.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toBe("First page");
    expect(paragraphs[0].parentElement).toBe(previous);
  });
});
