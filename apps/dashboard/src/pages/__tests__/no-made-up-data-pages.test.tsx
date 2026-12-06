// @vitest-environment jsdom
import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettlementPage } from "../SettlementPage.js";
import { SystemDashboardPage } from "../SystemDashboardPage.js";
import { useUIStore } from "../../stores/ui-store.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const QUEUE = { batchEnabled: true, pending: 3, totalValue: "12500000", oldestAge: 1000, autoFlush: true, smartAccountAddress: `0x${"2".repeat(40)}` };
const QUEUE_OFF = { batchEnabled: false, pending: 0, totalValue: "0", oldestAge: 0, autoFlush: false, smartAccountAddress: null };
const EPOCH = { epochId: 9, batches: [{ userOpHash: `0x${"ab".repeat(32)}`, operationCount: 4, trigger: "size" }], totalIntents: 4, byAgent: { "agent-a": 4 }, byOperation: { release: 4 }, startedAt: 1765000000000, completedAt: 1765000000250 };
const MOCK_SIGNS = ["Flush 7 ops", "$342.00", "12 ops in 1 batch", "8 ops in 1 batch", "23 ops in 1 batch", "43 total ops", "14x throughput", "91e60e06"];
const REAL_BODY = { timestamp: "2026-12-06T09:00:00.000Z", uptime_seconds: 0, response_ms: 0, db: { kernels: [], devices: [], jobs: [], evidence: [], registrations: [], capabilities: [] }, agents: { conversations: [], recentMessages: [] }, audit: [], env: { NODE_ENV: "production" } };
const FULL = {
  timestamp: "2026-12-06T09:00:00.000Z",
  protocol: { feeBps: 150, feeRecipient: `0x${"4".repeat(40)}`, totalFeesCollected: "1.00" },
  escrow: { totalEscrows: 4, totalVolume: "12.34" },
  marketplace: { listingsCount: 6, orderCount: 3, categoryCount: 2 },
  gateway: { routeCount: 512, testCount: 2048, version: "9.9.9", uptimeSeconds: 3600 },
  agentPackage: { version: "1.2.3", toolCount: 77, lastUpdated: "2026-12-01T00:00:00.000Z" },
  chains: [{ name: "Test Chain", contractAddress: `0x${"3".repeat(40)}`, status: "active" }],
  operators: { registered: 8, activeKernels: 7, dhtPeers: 6, capabilityAnnouncements: 5 },
  jobs: { total: 9, pending: 1, active: 2, completed: 5, failed: 1 },
  evidence: { bundlesStored: 10, bundlesEncrypted: 9, ipfsUploads: 8, zkProofsAnchored: 7 },
  storage: { storageMode: "helia", encryptionMode: "real" },
  near: { quotes: 3, intentsSubmitted: 2, status: "active" },
  a2a: { conversations: 6, intentsProcessed: 5, toolCalls: 4 },
  sponsors: { storacha: "active", starknet: "active", lit: "active", flow: "active", near: "active" },
};
const FULL_NULLS = { ...FULL, agentPackage: { ...FULL.agentPackage, lastUpdated: null }, chains: [{ ...FULL.chains[0], contractAddress: null }] };
const FALLBACK_SIGNS = ["$0.00", "$undefined", "$Not reported", "347", "3300", "3,300", "154", "0x9e81", "2.0.0", "static defaults", "pending deployment"];
const CLAIMS = ["Base Sepolia", "Published", "MilestoneEscrow", "1Click"];
const QUEUE_TILES = ["Queue Depth", "Queue Value", "Status"];
const EPOCH_TILES = ["Epochs Settled", "Avg Ops/Batch"];

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let originalUI: ReturnType<typeof useUIStore.getState>;

beforeEach(() => {
  vi.useRealTimers();
  originalUI = useUIStore.getState();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0, gcTime: 0 } } });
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

type Reply = () => Promise<Response>;
const ok = (body: unknown): Reply => async () => new Response(JSON.stringify(body), { status: 200 });
const failed: Reply = async () => new Response(JSON.stringify({ error: "internal" }), { status: 500 });
const rejected: Reply = async () => { throw new TypeError("Failed to fetch"); };

function fetchRoutes(routes: Record<string, Reply>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, window.location.href).pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const reply = routes[`${method} ${path}`];
    if (!reply) throw new Error(`Unexpected read: ${method} ${path}`);
    return reply();
  }));
}

function settlement(status: Reply, epochs: Reply, flush?: Reply) {
  fetchRoutes({ "GET /api/settlement/status": status, "GET /api/settlement/epochs": epochs, ...(flush ? { "POST /api/settlement/flush": flush } : {}) });
}

async function pause(ms = 5) {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

async function idle() {
  let settled = 0;
  for (let tries = 0; tries < 200 && settled < 2; tries++) {
    await pause();
    settled = client.isFetching() === 0 ? settled + 1 : 0;
  }
  expect(client.isFetching()).toBe(0);
}

async function renderPage(page: ReactElement, waitForIdle = true) {
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter>{page}</MemoryRouter></QueryClientProvider>));
  if (waitForIdle) await idle();
}

const text = (node: Element = container) => node.textContent ?? "";

function labelled(label: string, scope: Element = container) {
  const found = [...scope.querySelectorAll("*")].find((node) => text(node) === label && node.children.length === 0);
  expect(found, `label ${label}`).toBeDefined();
  return found!;
}

function panel(label: string) {
  const found = labelled(label).closest(".rounded-xl");
  expect(found, `panel ${label}`).not.toBeNull();
  return found!;
}

function metric(card: string, label: string) {
  return labelled(label, panel(card)).parentElement!;
}

function absent(signs: string[]) {
  for (const sign of signs) expect(text().toLowerCase(), sign).not.toContain(sign.toLowerCase());
}

function unavailableTiles(labels: string[]) {
  for (const label of labels) expect(text(panel(label)), label).toContain("Unavailable");
}

function noFlush() {
  expect([...container.querySelectorAll("button")].some((b) => /^Flush/.test(text(b)))).toBe(false);
}

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((b) => text(b) === label);
  expect(button, `button ${label}`).toBeDefined();
  expect(button!.disabled).toBe(false);
  await act(async () => button!.click());
  await idle();
}

it("MF1a: when every settlement read fails, the settlement page says it couldn't load the queue or the epoch history, and shows no made-up figure", async () => {
  settlement(rejected, rejected);
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the settlement queue");
  expect(text()).toContain("Couldn't load the epoch history");
  unavailableTiles([...QUEUE_TILES, ...EPOCH_TILES]);
  noFlush();
  absent(["$", "No epochs yet", "total ops", "x throughput", ...MOCK_SIGNS]);
});

it("MF1b: when the queue read answers 500 and the epoch read returns no epochs, the settlement page says it couldn't load the queue and shows the empty epoch history", async () => {
  settlement(failed, ok({ epochs: [] }));
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the settlement queue");
  unavailableTiles(QUEUE_TILES);
  noFlush();
  expect(text()).toContain("No epochs yet");
  expect(text(panel("Epochs Settled"))).toContain("0 total ops");
  expect(text(panel("Avg Ops/Batch"))).toContain("0x throughput");
  absent(["$", "NaN", "Couldn't load the epoch history", ...MOCK_SIGNS]);
});

it("MF1c: when the epoch read answers 500, the settlement page shows the queue's figures and says it couldn't load the epoch history", async () => {
  settlement(ok(QUEUE), failed);
  await renderPage(<SettlementPage />);
  expect(text(panel("Manual Flush"))).toContain("Flush 3 ops");
  expect(text(panel("Queue Value"))).toContain("$12.50");
  expect(text()).toContain("Couldn't load the epoch history");
  unavailableTiles(EPOCH_TILES);
  absent(["No epochs yet", "total ops", "x throughput", ...MOCK_SIGNS]);
});

it("MF1d: when both settlement reads answer 200 without their fields, the settlement page says it couldn't load either", async () => {
  settlement(ok({}), ok({}));
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the settlement queue");
  expect(text()).toContain("Couldn't load the epoch history");
  unavailableTiles([...QUEUE_TILES, ...EPOCH_TILES]);
  noFlush();
  absent(["$", "No epochs yet", ...MOCK_SIGNS]);
});

it("LD1: while both settlement reads are pending, the settlement page shows no queue figure, epoch row or failure", async () => {
  const pending: Reply = () => new Promise(() => {});
  settlement(pending, pending);
  await renderPage(<SettlementPage />, false);
  await pause(50);
  absent(["$", "ops", "Unavailable", "Couldn't load", "No epochs yet", ...MOCK_SIGNS]);
  expect(text()).not.toMatch(/\d/);
});

it("PC1: with a queue and one epoch in the replies, the settlement page shows their figures and the epoch's row", async () => {
  settlement(ok(QUEUE), ok({ epochs: [EPOCH] }));
  await renderPage(<SettlementPage />);
  expect(text(panel("Manual Flush"))).toContain("Flush 3 ops");
  expect(text(panel("Queue Value"))).toContain("$12.50");
  expect(text()).toContain("#9");
  expect(text()).toContain("4 ops in 1 batch");
  expect(text(panel("Epochs Settled"))).toContain("4 total ops");
  absent(["Unavailable", "Couldn't load", ...MOCK_SIGNS]);
});

it("PC3: with batching off in the queue reply, the settlement page shows the reply's own figures and the Disabled status", async () => {
  settlement(ok(QUEUE_OFF), ok({ epochs: [EPOCH] }));
  await renderPage(<SettlementPage />);
  expect(text(panel("Status"))).toContain("Disabled");
  expect(text(panel("Queue Value"))).toContain("$0.00");
  const button = panel("Manual Flush").querySelector("button")!;
  expect(text(button)).toBe("Flush 0 ops");
  expect(button.disabled).toBe(true);
  expect(text()).toContain("#9");
  absent(["Unavailable", "Couldn't load", ...MOCK_SIGNS]);
});

it("ST2: when the queue refresh after a flush fails, the settlement page keeps the earlier queue figures and says it couldn't refresh them", async () => {
  let reads = 0;
  settlement(() => ++reads === 1 ? ok(QUEUE)() : failed(), ok({ epochs: [EPOCH] }), ok({}));
  await renderPage(<SettlementPage />);
  await click("Flush 3 ops");
  expect(text()).toContain("Couldn't refresh the settlement queue. Showing data from");
  expect(text(panel("Queue Value"))).toContain("$12.50");
  expect(text(panel("Manual Flush"))).toContain("Flush 3 ops");
  absent(["Couldn't load the settlement queue", ...MOCK_SIGNS]);
});

it("G1: when the queue refresh after a flush answers 200 without its fields, the settlement page dates the earlier figures by the earlier read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-06T09:00:00.000Z"));
  let reads = 0;
  settlement(() => ++reads === 1 ? ok(QUEUE)() : ok({})(), ok({ epochs: [EPOCH] }), ok({}));
  await renderPage(<SettlementPage />);
  vi.setSystemTime(new Date("2026-12-06T09:05:00.000Z"));
  await click("Flush 3 ops");
  expect(text()).toContain(`Showing data from ${new Date("2026-12-06T09:00:00.000Z").toLocaleTimeString()}`);
});

it("G9a: when the query cache is cleared while the settlement page is open, the page shows no earlier queue figure while the new read is pending", async () => {
  let reads = 0;
  settlement(() => ++reads === 1 ? ok(QUEUE)() : new Promise(() => {}), ok({ epochs: [EPOCH] }));
  await renderPage(<SettlementPage />);
  await act(async () => { client.clear(); });
  await renderPage(<SettlementPage />, false);
  await pause(50);
  absent(["$12.50"]);
});

it("G2a: when the queue reply has no pending count, the settlement page says it couldn't load the queue and doesn't throw", async () => {
  settlement(ok({ batchEnabled: true, totalValue: "1", autoFlush: true, smartAccountAddress: null }), ok({ epochs: [EPOCH] }));
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the settlement queue");
  expect(text()).toContain("Couldn't read the settlement queue reply.");
});

it("G2b: when the queue reply has no total value, the settlement page shows no NaN", async () => {
  const { totalValue, ...queue } = QUEUE;
  settlement(ok(queue), ok({ epochs: [EPOCH] }));
  await renderPage(<SettlementPage />);
  absent(["NaN"]);
  expect(text()).toContain("Couldn't read the settlement queue reply.");
});

it("G2c: when the queue reply has no batchEnabled flag, the settlement page says it couldn't load the queue and shows no Disabled status", async () => {
  const { batchEnabled, ...queue } = QUEUE;
  settlement(ok(queue), ok({ epochs: [EPOCH] }));
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the settlement queue");
  absent(["Disabled"]);
  expect(text()).toContain("Couldn't read the settlement queue reply.");
});

it("G8: when an epoch entry has no op count, the settlement page shows no NaN and says it couldn't load the epoch history", async () => {
  const { totalIntents, ...epoch } = EPOCH;
  settlement(ok(QUEUE), ok({ epochs: [epoch] }));
  await renderPage(<SettlementPage />);
  absent(["NaN"]);
  expect(text()).toContain("Couldn't load the epoch history");
  expect(text()).toContain("Couldn't read the epoch history reply.");
});

it("G8b: when an epoch entry has no batch list, the settlement page says it couldn't load the epoch history and doesn't throw", async () => {
  const { batches, ...epoch } = EPOCH;
  settlement(ok(QUEUE), ok({ epochs: [epoch] }));
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the epoch history");
  expect(text()).toContain("Couldn't read the epoch history reply.");
});

it("G4: when the epoch refresh fails after a read, the settlement page keeps the earlier epochs and says it couldn't refresh them", async () => {
  let reads = 0;
  settlement(ok(QUEUE), () => ++reads === 1 ? ok({ epochs: [EPOCH] })() : failed());
  await renderPage(<SettlementPage />);
  await act(async () => { await client.refetchQueries({ queryKey: ["settlementEpochs"] }); });
  await idle();
  expect(text()).toContain("Couldn't refresh the epoch history. Showing data from");
  expect(text()).toContain("#9");
  expect(text()).toContain("4 total ops");
});

it("G2d: when the queue reply's total value is empty or not all digits, or its pending count isn't finite, the settlement page says it couldn't load the queue and shows no NaN, Infinity or $0.00", async () => {
  const bodies = [
    JSON.stringify({ ...QUEUE, totalValue: "" }),
    JSON.stringify({ ...QUEUE, totalValue: "12.5" }),
    JSON.stringify(QUEUE).replace('"pending":3', '"pending":1e400'),
  ];
  for (const body of bodies) {
    await act(async () => root.unmount());
    client.clear();
    root = createRoot(container);
    settlement(async () => new Response(body, { status: 200 }), ok({ epochs: [EPOCH] }));
    await renderPage(<SettlementPage />);
    expect(text()).toContain("Couldn't load the settlement queue");
    absent(["NaN", "Infinity", "$0.00"]);
  }
});

it("G8c: when a later epoch entry has no op count, the settlement page says it couldn't load the epoch history and shows neither entry", async () => {
  const { totalIntents, ...epoch } = EPOCH;
  settlement(ok(QUEUE), ok({ epochs: [EPOCH, { ...epoch, epochId: 10 }] }));
  await renderPage(<SettlementPage />);
  expect(text()).toContain("Couldn't load the epoch history");
  absent(["NaN", "#9", "#10"]);
});

it("MF2a: when the system read returns the gateway's reply without the page's fields, each missing value says Not reported and no fixed claim shows", async () => {
  fetchRoutes({ "GET /api/telemetry/system": ok(REAL_BODY) });
  await renderPage(<SystemDashboardPage />);
  expect(text(metric("Escrow Activity", "Volume"))).toContain("Not reported");
  for (const name of ["Multi-Chain", "Jobs"]) {
    expect(text(panel(name))).toContain("Not reported");
    expect(text(panel(name))).not.toMatch(/\d/);
  }
  expect(text(panel("Sponsor Integrations")).split("Not reported")).toHaveLength(2);
  expect(text(metric("Escrow Activity", "Contract Type"))).toContain("Not reported");
  expect(text(metric("NEAR Intents", "Solver"))).toContain("Not reported");
  absent(["0 Active", "0 Total", "0 Ops", "Couldn't load the system overview", ...CLAIMS, ...FALLBACK_SIGNS]);
});

it("MF2b: when the system read answers 403 or 500 or the fetch fails, the system page says it couldn't load the overview and shows no card", async () => {
  for (const reply of [async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }), failed, rejected]) {
    fetchRoutes({ "GET /api/telemetry/system": reply });
    await renderPage(<SystemDashboardPage />);
    expect(text()).toContain("Couldn't load the system overview");
    expect([...container.querySelectorAll("button")].some((b) => text(b) === "Refresh")).toBe(true);
    absent(["Volume", "Sponsor Integrations", "last updated", ...FALLBACK_SIGNS]);
    await act(async () => root.unmount());
    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0, gcTime: 0 } } });
    root = createRoot(container);
  }
});

it("MF2c: when the system read answers 200 with a list, the system page says it couldn't load the overview", async () => {
  fetchRoutes({ "GET /api/telemetry/system": ok([]) });
  await renderPage(<SystemDashboardPage />);
  expect(text()).toContain("Couldn't load the system overview");
  absent(["Volume", ...FALLBACK_SIGNS]);
});

it("MF2d: with a full system reply, the system page shows no network badge, published badge, contract type or solver that the reply doesn't carry", async () => {
  fetchRoutes({ "GET /api/telemetry/system": ok(FULL) });
  await renderPage(<SystemDashboardPage />);
  expect(text(metric("Escrow Activity", "Volume"))).toContain("$12.34");
  expect(text(panel("Gateway"))).toContain("Online");
  expect(text(metric("Escrow Activity", "Contract Type"))).toContain("Not reported");
  expect(text(metric("NEAR Intents", "Solver"))).toContain("Not reported");
  absent(CLAIMS);
});

it("PC2: with a full system reply, the system page shows the reply's Volume, counts and counted badges", async () => {
  fetchRoutes({ "GET /api/telemetry/system": ok(FULL) });
  await renderPage(<SystemDashboardPage />);
  expect(text(metric("Escrow Activity", "Volume"))).toContain("$12.34");
  expect(text(metric("Gateway", "Routes"))).toContain("512");
  expect(text(metric("Gateway", "Version"))).toContain("9.9.9");
  expect(text(metric("Agent Package", "Tools"))).toContain("77");
  expect(text(panel("Multi-Chain"))).toContain("1 Active");
  expect(text(panel("Jobs"))).toContain("9 Total");
  expect(text().split("Not reported").length - 1).toBeLessThanOrEqual(2);
  absent(["Couldn't"]);
});

it("PC4: with a full system reply whose update time and chain address are null, the system page leaves both out and doesn't call them missing", async () => {
  fetchRoutes({ "GET /api/telemetry/system": ok(FULL_NULLS) });
  await renderPage(<SystemDashboardPage />);
  expect(text(panel("Multi-Chain"))).toContain("Test Chain");
  expect(text().split("Not reported").length - 1).toBeLessThanOrEqual(2);
  absent(["0x3333", "1969", "1970", "Couldn't"]);
});

it("ST1: when a system refresh fails after a read, the system page keeps the earlier figures and says it couldn't refresh them", async () => {
  let reads = 0;
  fetchRoutes({ "GET /api/telemetry/system": () => ++reads === 1 ? ok(FULL)() : failed() });
  await renderPage(<SystemDashboardPage />);
  await click("Refresh");
  expect(text()).toContain("Couldn't refresh the system overview. Showing data from");
  expect(text(metric("Escrow Activity", "Volume"))).toContain("$12.34");
  absent(["Couldn't load the system overview", "static defaults"]);
});
