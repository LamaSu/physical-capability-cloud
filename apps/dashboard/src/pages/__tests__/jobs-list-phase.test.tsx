// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { executionPhaseOf } from "@pcc/spec";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@pcc/ui", async (original) => ({
  ...await original<typeof import("@pcc/ui")>(),
  StatusChip: ({ status, label }: import("@pcc/ui").StatusChipProps) => <span data-status={status}>{label}</span>,
}));

import { JobsPage } from "../JobsPage.js";
import { KNOWN_JOB_STATUSES } from "../../api/wire-vocabulary.js";
import { PHASE_VIEW } from "../../lib/job-execution-view.js";
import { isActiveJob } from "../../lib/live-list.js";
import { useUIStore } from "../../stores/ui-store.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let originalUI: ReturnType<typeof useUIStore.getState>;
beforeEach(() => {
  originalUI = useUIStore.getState();
  client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0, gcTime: 0 } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  useUIStore.setState(originalUI);
  vi.unstubAllGlobals();
});

function fetchJobs(statuses = [...KNOWN_JOB_STATUSES]) {
  const jobs = statuses.map((status, index) => ({ id: `job-${index}`, status }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, "https://example.invalid").pathname;
    if (path !== "/api/jobs") throw new TypeError("Unexpected request");
    return { ok: true, status: 200, statusText: "OK", headers: { get: () => null },
      json: async () => ({ jobs }) } as unknown as Response;
  }));
  return jobs;
}
async function settled() {
  let idle = 0;
  for (let tries = 0; tries < 250 && idle < 3; tries++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    idle = client.isFetching() === 0 ? idle + 1 : 0;
  }
  expect(client.isFetching(), "all page reads settled").toBe(0);
}
async function renderPage() {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter><JobsPage /></MemoryRouter></QueryClientProvider>));
  await settled();
}
function text() { return container.textContent ?? ""; }
function elementWithText(value: string, selector = "*"): HTMLElement {
  const node = Array.from(container.querySelectorAll<HTMLElement>(selector)).find((element) => element.textContent === value);
  expect(node, value).toBeDefined();
  return node!;
}
function chips() { return Array.from(container.querySelectorAll<HTMLElement>("[data-status]")); }
function chipFor(id: string) {
  const row = elementWithText(id, ".font-mono").parentElement!.parentElement!;
  const chip = row.querySelector<HTMLElement>("[data-status]");
  expect(chip, id).not.toBeNull();
  return chip!;
}
function visibleJobIds() {
  return chips().map((chip) => chip.parentElement!.querySelector<HTMLElement>(".font-mono")!.textContent);
}

describe("Jobs list execution phases", () => {
  it("1: labels every known status with its canonical phase", async () => {
    const jobs = fetchJobs();
    await renderPage();
    expect(chips()).toHaveLength(jobs.length);
    for (const job of jobs) {
      expect(chipFor(job.id).textContent, job.status).toBe(PHASE_VIEW[executionPhaseOf(job.status)].label);
    }
    const labelFor = (status: string) => chipFor(jobs.find((job) => job.status === status)!.id).textContent;
    expect(labelFor("settled")).toBe("Work reported complete");
    expect(labelFor("disputed")).toBe("Work reported complete");
    expect(labelFor("awaiting_pickup")).toBe("Awaiting handoff");
    expect(labelFor("active")).toBe("Queued");
  });

  it("2: uses canonical pulses without a success color", async () => {
    const jobs = fetchJobs();
    await renderPage();
    expect(chips()).toHaveLength(jobs.length);
    for (const job of jobs) {
      const status = chipFor(job.id).dataset.status;
      expect(status, job.status).toBe(PHASE_VIEW[executionPhaseOf(job.status)].pulse);
      expect(status, job.status).not.toBe("completed");
      expect(status, job.status).not.toBe("online");
    }
  });

  it("3: omits raw status words from the rendered list", async () => {
    const jobs = fetchJobs();
    await renderPage();
    expect(chips()).toHaveLength(jobs.length);
    expect(text().toLowerCase()).not.toMatch(/settled|disputed|evidence submitted|evidence stored/);
  });

  it("4: counts and filters Completed and Active by execution phase", async () => {
    const jobs = fetchJobs(["settled", "completed", "disputed", "in_progress", "failed"]);
    await renderPage();
    expect(chips()).toHaveLength(jobs.length);
    expect(elementWithText("Completed", "span").nextElementSibling?.textContent).toBe("3");
    expect(elementWithText("Active", "span").nextElementSibling?.textContent).toBe("1");

    await act(async () => elementWithText("completed", "button").click());
    expect(visibleJobIds()).toEqual(jobs.slice(0, 3).map((job) => job.id));

    await act(async () => elementWithText("active", "button").click());
    expect(visibleJobIds()).toEqual([jobs[3].id]);
  });

  it("5: counts and filters Completed and Active across all 16 known statuses", async () => {
    const jobs = fetchJobs();
    const visibleStatuses = () => visibleJobIds().map((id) => jobs.find((job) => job.id === id)!.status);
    await renderPage();
    expect(chips()).toHaveLength(16);
    expect(elementWithText("Completed", "span").nextElementSibling?.textContent).toBe("5");
    expect(elementWithText("Active", "span").nextElementSibling?.textContent).toBe("9");

    await act(async () => elementWithText("completed", "button").click());
    const completedStatuses = visibleStatuses();
    expect(completedStatuses).toEqual([
      "completed",
      "evidence_stored",
      "evidence_submitted",
      "settled",
      "disputed",
    ]);

    await act(async () => elementWithText("active", "button").click());
    const activeStatuses = visibleStatuses();
    expect(activeStatuses).toEqual(jobs
      .filter((job) => isActiveJob(job as Parameters<typeof isActiveJob>[0]))
      .map((job) => job.status));
    for (const statuses of [completedStatuses, activeStatuses]) {
      expect(statuses).not.toContain("failed");
      expect(statuses).not.toContain("cancelled");
    }
  });
});
