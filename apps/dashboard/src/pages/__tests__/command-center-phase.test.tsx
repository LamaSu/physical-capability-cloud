// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executionPhaseOf, PRODUCT_HOME_SCHEMA_ID, type ProductHomeDTO } from "@pcc/spec";

vi.mock("@pcc/ui", async (original) => ({
  ...await original<typeof import("@pcc/ui")>(),
  StatusChip: ({ status, label }: { status: string; label?: string }) => <span data-status={status}>{label}</span>,
}));

import { DashboardPage } from "../DashboardPage.js";
import { KNOWN_JOB_STATUSES } from "../../api/wire-vocabulary.js";
import { PHASE_VIEW } from "../../lib/job-execution-view.js";
import { isActiveJob } from "../../lib/live-list.js";
import { useUIStore } from "../../stores/ui-store.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const jobs = Array.from(KNOWN_JOB_STATUSES, (status, index) => ({ id: `job-${index}`, status }));
const activeJobs = jobs.filter((job) => isActiveJob(job as Parameters<typeof isActiveJob>[0]));
const unavailable = { state: "unavailable" as const, reason: "unavailable" };
const home: ProductHomeDTO = {
  schemaId: PRODUCT_HOME_SCHEMA_ID, asOf: "2026-01-01T00:00:00Z",
  kernels: unavailable, capabilities: unavailable, jobs: unavailable,
  settlementNetwork: { name: null, chainId: null, basis: "gateway_config" }, escrowHeld: unavailable,
};
type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
function fetchRoutes(rows = jobs) {
  const routes: Record<string, Reply> = {
    "/api/health": ok({ status: "ok" }), "/api/jobs": ok({ jobs: rows }),
    "/api/kernels": ok({ kernels: [] }), "/api/escrow": ok({ escrows: [] }),
    "/api/product/home": ok(home),
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, "https://example.invalid").pathname;
    const reply = routes[path];
    if (!reply) throw new TypeError("Failed to fetch");
    return { ok: reply.status < 300 && reply.status >= 200, status: reply.status,
      statusText: reply.status === 200 ? "OK" : "Error", headers: { get: () => null },
      json: async () => reply.body } as unknown as Response;
  }));
}

let root: Root;
let container: HTMLDivElement;
let clients: QueryClient[];
let originalUI: ReturnType<typeof useUIStore.getState>;
beforeEach(() => {
  originalUI = useUIStore.getState();
  clients = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const client of clients) client.clear();
  container.remove();
  useUIStore.setState(originalUI);
  vi.unstubAllGlobals();
});
function newClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0, gcTime: 0 } } });
  clients.push(client);
  return client;
}
async function settled(client: QueryClient) {
  let idle = 0;
  for (let tries = 0; tries < 250 && idle < 3; tries++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    idle = client.isFetching() === 0 ? idle + 1 : 0;
  }
  expect(client.isFetching(), "all page reads settled").toBe(0);
}
async function renderPage() {
  const client = newClient();
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter><DashboardPage /></MemoryRouter></QueryClientProvider>));
  await settled(client);
  return text();
}
async function remount() {
  await act(async () => root.unmount());
  root = createRoot(container);
  return renderPage();
}
function text() { return container.textContent ?? ""; }
function elementWithText(value: string, selector = "*"): HTMLElement {
  const node = Array.from(container.querySelectorAll<HTMLElement>(selector)).find((element) => element.textContent === value);
  expect(node, value).toBeDefined();
  return node!;
}
function activeList() { return elementWithText("Active Jobs", "h2").closest<HTMLElement>(".rounded-xl")!; }
function activeCell() { return elementWithText("Active Jobs", "span").parentElement!; }
function chipFor(id: string) {
  const row = elementWithText(id, ".font-mono").parentElement!.parentElement!;
  const chip = row.querySelector<HTMLElement>("[data-status]");
  expect(chip, id).not.toBeNull();
  return chip!;
}

it("1: Active Jobs shows exactly the active rows with canonical chip labels", async () => {
  expect(jobs).toHaveLength(16);
  expect(activeJobs).toHaveLength(9);
  fetchRoutes();
  await renderPage();
  const list = activeList();
  expect(Array.from(list.querySelectorAll(".font-mono"), (node) => node.textContent)).toEqual(activeJobs.map((job) => job.id));
  expect(list.querySelectorAll("[data-status]")).toHaveLength(9);
  for (const job of activeJobs) {
    expect(chipFor(job.id).textContent, job.status).toBe(PHASE_VIEW[executionPhaseOf(job.status)].label);
  }
  for (const [status, label] of [["active", "Queued"], ["awaiting_pickup", "Awaiting handoff"], ["collecting_evidence", "In progress"]]) {
    expect(chipFor(jobs.find((job) => job.status === status)!.id).textContent, status).toBe(label);
  }
});

it("2: every active chip uses its canonical pulse without a success color", async () => {
  fetchRoutes();
  await renderPage();
  expect(activeList().querySelectorAll("[data-status]")).toHaveLength(9);
  for (const job of activeJobs) {
    const pulse = chipFor(job.id).getAttribute("data-status");
    expect(pulse, job.status).toBe(PHASE_VIEW[executionPhaseOf(job.status)].pulse);
    expect(["online", "completed"], job.status).not.toContain(pulse);
  }
});

it("3: the active list and canonical labels contain no raw work status words", async () => {
  fetchRoutes();
  await renderPage();
  const rawWords = /executing|preparing|collecting evidence|awaiting pickup/i;
  expect(activeList().textContent).not.toMatch(rawWords);
  for (const phase of Object.values(PHASE_VIEW)) expect(phase.label).not.toMatch(rawWords);
});

it("4: completed counts follow the phase for each known status and the full read", async () => {
  const completedStatuses = new Set(["completed", "settled", "disputed", "evidence_stored", "evidence_submitted"]);
  for (const job of jobs) {
    fetchRoutes([job]);
    await remount();
    expect.soft(activeCell().children[2]?.textContent, job.status).toBe(completedStatuses.has(job.status) ? "1 completed" : "0 completed");
  }
  fetchRoutes();
  await remount();
  expect(activeCell().children[2]?.textContent).toBe("5 completed");
  expect(activeCell().children[1]?.textContent).toBe("9");
}, 15_000);
