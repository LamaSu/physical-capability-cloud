/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OpenOffersPanel } from "../OpenOffersPanel.js";
import { useAuthStore } from "../../../stores/auth-store.js";
import {
  createOpenOffersSource,
  type OpenOffersItem,
  type OpenOffersLoadResult,
  type OpenOffersSource,
} from "../../../lib/inbox/open-offers-source.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function offer(patch: Partial<OpenOffersItem> = {}): OpenOffersItem {
  return {
    id: "job_offer:one", capabilityType: "3d_printing", title: "Print an enclosure",
    evidence: { requirements: {
      eventsRequired: ["started", "completed"], photosRequired: true,
      rawDataRequired: false, chainOfCustody: null, tierRequired: 2,
    }, assuranceTier: 2 },
    assuranceTier: 2, acceptBy: "2026-10-10T12:00:00Z", deadline: "2026-10-11T12:00:00Z",
    claimAllowed: true, claimReason: null, ...patch,
  };
}
const stateText = {
  listed: "You can claim this from the API",
  empty: "No open offers match your kernels right now.",
  source_unavailable: "Open offers could not be read, so none are shown.",
  no_kernels: "You have no kernels, so no offers can match.",
};
const mounted: Array<{ root: Root; host: HTMLDivElement }> = [];
afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});
async function mount(source: OpenOffersSource) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => { root.render(<OpenOffersPanel source={source} />); });
  return { root, host };
}
function readOnly(host: HTMLElement) {
  expect(host.querySelectorAll("button")).toHaveLength(0);
  expect(host.querySelectorAll("a")).toHaveLength(0);
  expect(host.querySelectorAll("form")).toHaveLength(0);
}
const success = (state: keyof typeof stateText, items: OpenOffersItem[] = [], notMatched = 0): OpenOffersLoadResult =>
  ({ ok: true, state, items, notMatched });

describe("open offers panel", () => {
  it.each(["listed", "empty", "source_unavailable", "no_kernels"] as const)("renders only the %s state's text in a read-only section", async (state) => {
    const { host } = await mount({ load: async () => success(state, state === "listed" ? [offer()] : []) });
    const section = host.querySelector("section");
    expect(section?.querySelector("h2")?.textContent).toBe("Open offers for your kernels");
    expect(section?.textContent).toContain(stateText[state]);
    for (const [otherState, text] of Object.entries(stateText)) {
      if (otherState !== state) expect(section?.textContent).not.toContain(text);
    }
    readOnly(section!);
  });

  it("shows the offered capability, title, evidence, tiers and dates as plain text", async () => {
    const { host } = await mount({ load: async () => success("listed", [offer()]) });
    expect(host.querySelector("h3")?.textContent).toBe("Print an enclosure");
    for (const text of ["Capability: 3d_printing", "Evidence events: started, completed",
      "Photos: required; raw data: not required; chain of custody: not reported", "Required evidence tier: 2",
      "Evidence assurance tier: 2", "Assurance tier: 2", "Accept by: 2026-10-10T12:00:00Z", "Deadline: 2026-10-11T12:00:00Z"]) {
      expect(host.textContent).toContain(text);
    }
    readOnly(host);
  });

  it("shows a refused claim's reason without a claim control or allowed copy", async () => {
    const { host } = await mount({ load: async () => success("listed", [offer({ claimAllowed: false, claimReason: "This offer has expired" })]) });
    expect(host.textContent).toContain("This offer has expired");
    expect(host.textContent).not.toContain("You can claim this from the API");
    readOnly(host);
  });

  it("adds the exact count of offers that do not match a kernel", async () => {
    const { host } = await mount({ load: async () => success("empty", [], 3) });
    expect(host.textContent).toContain("No open offers match your kernels right now.");
    expect(host.textContent).toContain("3 open offers need a capability none of your kernels offers.");
    readOnly(host);
  });

  it.each([
    ["sign_in", "Sign in to see your inbox."],
    ["sign_in_wallet", "Sign in with your wallet to see your inbox."],
    ["unavailable", "Your inbox could not be read just now, so nothing is shown. Try again shortly."],
    ["failed", "Your inbox could not be read."],
  ] as const)("reuses the inbox wording for %s and suppresses success states", async (error, text) => {
    const { host } = await mount({ load: async () => ({ ok: false, error }) });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(text);
    for (const copy of Object.values(stateText)) expect(host.textContent).not.toContain(copy);
    readOnly(host);
  });

  it("strips bidi and format characters from capability text through the real source", async () => {
    const source = createOpenOffersSource({ fetch: async () => ({ status: 200, json: async () => ({
      schemaId: "pcc.operator-work/v1", kernels: [{ kernelId: "kernel:one", name: "Printer" }],
      sources: { job_offer: { state: "read" } }, truncated: false, nextOffset: null, snapshot: "one",
      items: [{ ...offer(), source: "job_offer", phase: "offered", capabilityType: "3d\u202E_print\u202C\u200Ding\u2066\u2069",
        actions: [{ op: "claim", allowed: true, reasonIfNot: null, kernelIds: ["kernel:one"] }] }],
    }) }) });
    const { host } = await mount(source);
    expect(host.textContent).toContain("Capability: 3d_printing");
    expect(/\p{Cf}/u.test(host.textContent ?? "")).toBe(false);
    readOnly(host);
  });

  it("renders requester markup as literal text", async () => {
    const { host } = await mount({ load: async () => success("listed", [offer({
      title: "<img src=x onerror=alert(1)>", claimAllowed: false, claimReason: "<script>alert(1)</script>",
    })]) });
    expect(host.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(host.textContent).toContain("<script>alert(1)</script>");
    expect(host.querySelector("img, script")).toBeNull();
    readOnly(host);
  });

  it("cancels the in-flight read on unmount", async () => {
    let signal: AbortSignal | undefined;
    const load = vi.fn((received?: AbortSignal) => {
      signal = received;
      return new Promise<OpenOffersLoadResult>(() => {});
    });
    const { root, host } = await mount({ load });
    expect(host.textContent).toContain("Loading open offers...");
    expect(load).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    act(() => root.unmount());
    mounted.splice(mounted.findIndex((entry) => entry.root === root), 1);
    host.remove();
    expect(signal?.aborted).toBe(true);
  });

  it("clears the previous operator's offers and rejects a stale read after an identity change", async () => {
    const initialAddress = useAuthStore.getState().address;
    const signals: Array<AbortSignal | undefined> = [];
    let resolveStale!: (result: OpenOffersLoadResult) => void;
    let resolveCurrent!: (result: OpenOffersLoadResult) => void;
    const load = vi.fn((signal?: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) return Promise.resolve(success("listed", [offer({ title: "Operator A offer" })]));
      return new Promise<OpenOffersLoadResult>((resolve) => {
        if (signals.length === 2) resolveStale = resolve;
        else resolveCurrent = resolve;
      });
    });
    const { host } = await mount({ load });
    expect(host.textContent).toContain("Operator A offer");
    try {
      await act(async () => { useAuthStore.getState().setAddress("0xoperator-b"); });
      expect(signals[0]?.aborted).toBe(true);
      expect(host.textContent).not.toContain("Operator A offer");
      expect(host.textContent).toContain("Loading open offers...");
      await act(async () => { useAuthStore.getState().setAddress("0xoperator-c"); });
      expect(signals[1]?.aborted).toBe(true);
      await act(async () => { resolveCurrent(success("listed", [offer({ title: "Operator C offer" })])); });
      await act(async () => { resolveStale(success("listed", [offer({ title: "Stale operator B offer" })])); });
      expect(host.textContent).toContain("Operator C offer");
      expect(host.textContent).not.toContain("Stale operator B offer");
      expect(host.textContent).not.toContain("Operator A offer");
    } finally {
      await act(async () => { useAuthStore.getState().setAddress(initialAddress); });
    }
  });
});
