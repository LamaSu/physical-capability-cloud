/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpFundedKeyOnramp } from "../CdpFundedKeyOnramp.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADDRESS = `0x${"1".repeat(40)}`;
const MOCK_CARD_NOTICE = "Card funding is not available for a mock wallet.";
const onrampReply = {
  provider: "coinbase",
  onrampUrl: "https://pay.coinbase.com/buy/select-asset?appId=app-test",
  walletAddress: ADDRESS,
  mock: false,
};

let host: HTMLDivElement;
let root: Root;
let walletReply: Record<string, unknown>;
let calls: { path: string; method: string; body: BodyInit | null | undefined }[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin).pathname;
    const method = init?.method ?? "GET";
    calls.push({ path, method, body: init?.body });
    const data = path === "/api/fiat-ramp/cdp/wallet" && method === "POST" ? walletReply
      : path === "/api/fiat-ramp/coinbase/onramp" && method === "POST" ? onrampReply : {};
    return new Response(JSON.stringify(data), { status: 200 });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function mount(mock: Record<string, unknown>) {
  await act(async () => root.unmount());
  root = createRoot(host);
  calls = [];
  walletReply = { walletAddress: ADDRESS, network: "base-sepolia", smartAccount: true, ...mock };
  await act(async () => root.render(<MemoryRouter><CdpFundedKeyOnramp /></MemoryRouter>));
}

async function click(text: string) {
  const button = [...host.querySelectorAll("button")].find((element) => element.textContent?.includes(text));
  expect(button).toBeDefined();
  expect(button!.disabled).toBe(false);
  await act(async () => button!.click());
}

describe("mock mode builds no live payment link in the funded key tab", () => {
  it("D1 mock mode builds no live payment link for every truthy mock wallet", async () => {
    for (const mock of [true, "true", 1]) {
      await mount({ mock });
      await click("Create wallet");
      const notices = [...host.querySelectorAll("*")].filter((element) => element.textContent === MOCK_CARD_NOTICE);
      expect(notices).toHaveLength(1);
      const title = [...host.querySelectorAll("div")].find((element) => element.textContent?.startsWith("Step 2"));
      expect(title).toBeDefined();
      expect(title!.compareDocumentPosition(notices[0]) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect([...host.querySelectorAll("button")].some((element) => element.textContent?.includes("Add funds with a card"))).toBe(false);
      expect([...host.querySelectorAll("a")].some((element) => element.textContent?.includes("Open card checkout"))).toBe(false);
      expect([...host.querySelectorAll("*")].some((element) => element.textContent === "MOCK")).toBe(true);
      expect(calls.filter((call) => call.path === "/api/fiat-ramp/coinbase/onramp")).toHaveLength(0);
    }
  });

  it("D2 mock mode builds no live payment link while falsy mock wallets retain card funding", async () => {
    for (const mock of [{ mock: false }, {}, { mock: null }]) {
      await mount(mock);
      await click("Create wallet");
      expect(host.textContent).not.toContain(MOCK_CARD_NOTICE);
      await click("Add funds with a card");
      const requests = calls.filter((call) => call.path === "/api/fiat-ramp/coinbase/onramp");
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe("POST");
      expect(JSON.parse(requests[0].body as string)).toEqual({ walletAddress: ADDRESS });
      const link = [...host.querySelectorAll("a")].find((element) => element.textContent?.includes("Open card checkout"));
      expect(link).toBeDefined();
      expect(link!.getAttribute("href")).toBe(onrampReply.onrampUrl);
    }
  });
});
