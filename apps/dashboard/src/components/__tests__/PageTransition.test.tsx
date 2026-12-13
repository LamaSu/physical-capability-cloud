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
  return { host, go: () => act(() => navigate("/second")) };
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
});
