// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_EventSource } from "../lib/__tests__/stand-in-event-source.js";

const { STAND_IN_authorizedFetch } = vi.hoisted(() => ({ STAND_IN_authorizedFetch: vi.fn() }));
vi.mock("../lib/authorized-fetch.js", async (original) => ({
  ...(await original<typeof import("../lib/authorized-fetch.js")>()),
  authorizedFetch: (...a: unknown[]) => STAND_IN_authorizedFetch(...a),
}));

import { TracesPage } from "../pages/TracesPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.parse("2026-01-01T10:00:00Z");
type Status = "ok" | "in_progress";
function span(id: string, op: string, status: Status, start: number) {
  return { traceId: "TEST_trace", spanId: id, parentSpanId: "TEST_root", operation: op, service: "kernel", status, startTime: start, attributes: {} };
}
function run(steps: Array<[string, Status]>, start = T0) {
  const children = steps.map(([op, st], i) => span(`TEST_s${i + 1}`, op, st, start + i * 1_000));
  const status: Status = steps.length === 3 && steps.every(([, st]) => st === "ok") ? "ok" : "in_progress";
  const root = { traceId: "TEST_trace", spanId: "TEST_root", operation: "TEST_run", service: "gateway", status, startTime: start, attributes: {}, children };
  return { traceId: "TEST_trace", rootSpan: root, spans: [root, ...children], startTime: start, status };
}
const RUNNING = () => run([["TEST_step_one", "ok"], ["TEST_step_two", "in_progress"]]);
const DONE = () => run([["TEST_step_one", "ok"], ["TEST_step_two", "ok"], ["TEST_step_three", "ok"]]);
const answer = (traces: unknown[]) => new Response(JSON.stringify({ traces, total: traces.length }), { status: 200 });

let root: Root | null = null;
let host: HTMLDivElement;
const step = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

async function openPage() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<TracesPage />); });
  const first = STAND_IN_EventSource.all[0]!;
  await act(async () => { first.onopen?.(new Event("open")); first.emit("connected", "{}"); });
  return first;
}
/** Breaks connection `n`, waits for the next one and opens it; returns it. */
async function breakAndReopen(n: number) {
  await act(async () => { STAND_IN_EventSource.all[n]!.onerror?.(new Event("error")); });
  // The page's own reconnect delays grow (3 s, then 6 s, ...): wait until the next connection exists.
  for (let waited = 0; !STAND_IN_EventSource.all[n + 1] && waited < 60_000; waited += 1_000) await step(1_000);
  const next = STAND_IN_EventSource.all[n + 1]!;
  await act(async () => { next.onopen?.(new Event("open")); });
  return next;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal("EventSource", STAND_IN_EventSource);
  STAND_IN_EventSource.reset("hold" as never);
  STAND_IN_authorizedFetch.mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the traces page after a break: a late answer never undoes a newer one", () => {
  it("the stream brings the finished trace while the reading is on its way; the reading's older copy doesn't replace it", async () => {
    let release!: (r: Response) => void;
    STAND_IN_authorizedFetch.mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const first = await openPage();
    await act(async () => { first.emit("trace_update", JSON.stringify(RUNNING())); });
    const second = await breakAndReopen(0);
    // The reading is on its way; meanwhile the stream says the run finished.
    await act(async () => { second.emit("trace_update", JSON.stringify(DONE())); });
    expect(host.textContent).toContain("TEST_step_three");
    await act(async () => { release(answer([RUNNING()])); });
    await step(1);
    expect(host.textContent).toContain("TEST_step_three");
    expect(host.textContent!.split("TEST_step_two")).toHaveLength(2);
  });

  it("a reading overtaken by a later one is thrown away", async () => {
    const pending: Array<(r: Response) => void> = [];
    STAND_IN_authorizedFetch.mockImplementation(() => new Promise<Response>((resolve) => { pending.push(resolve); }));
    const first = await openPage();
    await act(async () => { first.emit("trace_update", JSON.stringify(RUNNING())); });
    await breakAndReopen(0);
    await breakAndReopen(1);
    expect(pending).toHaveLength(2);
    // The later reading answers first, with the finished run; then the earlier one, with the running copy.
    await act(async () => { pending[1]!(answer([DONE()])); });
    await step(1);
    await act(async () => { pending[0]!(answer([RUNNING()])); });
    await step(1);
    expect(host.textContent).toContain("TEST_step_three");
  });
});

describe("the traces page after a break: the notice stays unless the record covers the missed time", () => {
  it("after a restart the server answers with no traces: the gap is still shown with its times", async () => {
    STAND_IN_authorizedFetch.mockImplementation(async () => answer([]));
    await openPage();
    await step(1_000);
    await breakAndReopen(0);
    await step(1);
    const text = host.textContent ?? "";
    expect(text).toContain(`The connection was away from ${new Date(T0 + 1_000).toLocaleTimeString()} to ${new Date(T0 + 4_000).toLocaleTimeString()}`);
    expect(text).toContain("so traces from then may be missing here");
    expect(text).not.toContain("the stored traces were read again");
  });

  it("an answer whose traces all began after the break doesn't cover it; one that reaches back before the break does", async () => {
    let record: unknown[] = [run([["TEST_step_one", "ok"]], T0 + 2_000)];
    STAND_IN_authorizedFetch.mockImplementation(async () => answer(record));
    await openPage();
    await step(1_000);
    await breakAndReopen(0);
    await step(1);
    expect(host.textContent).toContain("so traces from then may be missing here");
    record = [run([["TEST_step_one", "ok"]], T0)];
    await breakAndReopen(1);
    await step(1);
    expect(host.textContent).not.toContain("The connection was away");
    expect(host.textContent).toContain("the stored traces were read again");
  });
});
