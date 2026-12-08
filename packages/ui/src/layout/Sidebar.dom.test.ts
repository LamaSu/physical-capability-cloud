// @vitest-environment jsdom

import { describe, it, expect, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Sidebar, type NavGroup, type SidebarProps } from "./Sidebar.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const groups: NavGroup[] = [
  {
    title: "Work",
    items: [{ label: "Jobs", path: "/jobs", icon: React.createElement("span") }],
  },
  {
    title: "Devices",
    items: [{ label: "Kernels", path: "/kernels", icon: React.createElement("span") }],
  },
];

function withRender(props: SidebarProps, check: (host: HTMLElement) => void): void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    act(() => root.render(React.createElement(Sidebar, props)));
    check(host);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
}

describe("Sidebar in a real DOM", () => {
  it("labels the nav Main", () => {
    withRender({ groups, currentPath: "/jobs", onNavigate: vi.fn() }, (host) => {
      expect(host.querySelector("nav")?.getAttribute("aria-label")).toBe("Main");
    });
  });

  it("marks only the Jobs item as the current page at /jobs", () => {
    withRender({ groups, currentPath: "/jobs", onNavigate: vi.fn() }, (host) => {
      const current = host.querySelectorAll('button[aria-current="page"]');
      expect(current).toHaveLength(1);
      expect(current[0].textContent).toBe("Jobs");
      expect(host.querySelectorAll("button[aria-current]")).toHaveLength(1);
    });
  });

  it("marks the Jobs item as the current page at /jobs/abc", () => {
    withRender({ groups, currentPath: "/jobs/abc", onNavigate: vi.fn() }, (host) => {
      const current = host.querySelectorAll('button[aria-current="page"]');
      expect(current).toHaveLength(1);
      expect(current[0].textContent).toBe("Jobs");
    });
  });

  it("omits aria-current from every item at /elsewhere", () => {
    withRender({ groups, currentPath: "/elsewhere", onNavigate: vi.fn() }, (host) => {
      expect(host.querySelectorAll("button[aria-current]")).toHaveLength(0);
    });
  });

  it("navigates once to the clicked item's path", () => {
    const onNavigate = vi.fn();
    withRender({ groups, currentPath: "/jobs", onNavigate }, (host) => {
      const item = Array.from(host.querySelectorAll("nav button"))
        .find((button) => button.textContent === "Kernels");
      expect(item).toBeDefined();
      act(() => (item as HTMLButtonElement).click());
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(onNavigate).toHaveBeenCalledWith("/kernels");
    });
  });
});
