/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpFundedKeyOnramp } from "../CdpFundedKeyOnramp.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CUSTODY_NOTICE = "PCC's Coinbase CDP account holds this wallet's key, not you.";
const SCOPED_KEYS_UNAVAILABLE = "Scoped agent keys are not available.";
const ADDRESS = `0x${"1".repeat(40)}`;
const permission = {
  permissionId: "permission-1", spender: ADDRESS, allowanceUSDC: 50,
  periodSec: 3600, expiresAt: "2030-01-01T00:00:00Z", revoked: false,
};

type WalletReply = {
  walletAddress: string;
  network: string;
  smartAccount: boolean;
  mock?: unknown;
};
type Failure = { path: string; method: string; status: number; body: Record<string, string> };

let host: HTMLDivElement;
let root: Root;
let wallet: WalletReply;
let failure: Failure | null;
let calls: { path: string; method: string }[];

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  failure = null;
  wallet = { walletAddress: ADDRESS, network: "base-sepolia", smartAccount: true, mock: false };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin).pathname;
    const method = init?.method ?? "GET";
    calls.push({ path, method });
    if (failure && path === failure.path && method === failure.method) {
      return new Response(JSON.stringify(failure.body), { status: failure.status });
    }
    const data = path === "/api/fiat-ramp/cdp/wallet" && method === "POST" ? wallet
      : path === "/api/fiat-ramp/cdp/spend-permission" && method === "POST" ? permission
      : path === "/api/fiat-ramp/coinbase/onramp" && method === "POST" ? { onrampUrl: "https://checkout.example/" }
      : {};
    return new Response(JSON.stringify(data), { status: 200 });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => root.render(<MemoryRouter><CdpFundedKeyOnramp /></MemoryRouter>));
}

async function resetView() {
  await act(async () => root.unmount());
  root = createRoot(host);
  vi.clearAllTimers();
  calls = [];
  failure = null;
}

function button(text: string) {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.includes(text));
}

async function click(text: string) {
  const element = button(text);
  expect(element, `button ${text}`).toBeDefined();
  expect(element!.disabled, `button ${text} enabled`).toBe(false);
  await act(async () => element!.click());
}

async function fill(selector: string, value: string) {
  const element = host.querySelector<HTMLInputElement>(selector);
  expect(element, selector).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function elementsWithText(text: string) {
  return [...host.querySelectorAll<HTMLElement>("*")].filter((element) => element.textContent === text);
}

function occurrences(text: string) {
  return (host.textContent ?? "").split(text).length - 1;
}

function walletCard() {
  const address = [...host.querySelectorAll("span")].find((element) => element.textContent === ADDRESS);
  expect(address, "wallet address span").toBeDefined();
  const card = address!.parentElement!.parentElement!;
  expect(card.className).toBe("bg-white/[0.03] border border-white/[0.06] rounded-lg p-3 space-y-1.5");
  return { address: address!, card };
}

async function createWallet() {
  await mount();
  await click("Create wallet");
}

async function issue() {
  await fill('input[placeholder="Agent address (0x…)"]', ADDRESS);
  await click("Issue scoped key");
}

describe("CdpFundedKeyOnramp custody", () => {
  it("C1 shows the real wallet's custody notice directly below its address", async () => {
    await createWallet();
    expect(occurrences(CUSTODY_NOTICE)).toBe(1);
    const notice = elementsWithText(CUSTODY_NOTICE)[0];
    const { address, card } = walletCard();
    expect(card.contains(notice)).toBe(true);
    expect(address.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(address.parentElement!.nextElementSibling).toBe(notice);
    expect(notice.nextElementSibling?.textContent).toBe("✓ Usable on PCC now · base-sepolia · gasless");
    expect(notice.compareDocumentPosition(button("Add funds with a card")!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(elementsWithText("MOCK")).toHaveLength(0);
  });

  it("C2 keeps the mock wallet card's text unchanged", async () => {
    wallet.mock = true;
    await createWallet();
    expect(occurrences(CUSTODY_NOTICE)).toBe(0);
    expect(elementsWithText("MOCK")).toHaveLength(1);
    expect(walletCard().card.textContent).toBe(`${ADDRESS}MOCK✓ Usable on PCC now · base-sepolia · gasless`);
  });

  it("C3 shows custody when mock is absent or null", async () => {
    for (const mock of [undefined, null]) {
      await resetView();
      if (mock === undefined) delete wallet.mock;
      else wallet.mock = mock;
      await createWallet();
      expect(occurrences(CUSTODY_NOTICE)).toBe(1);
      expect(elementsWithText("MOCK")).toHaveLength(0);
    }
  });

  it("C4 keeps the mock tag for truthy mock values", async () => {
    for (const mock of ["true", 1]) {
      await resetView();
      wallet.mock = mock;
      await createWallet();
      expect(elementsWithText("MOCK")).toHaveLength(1);
      expect(occurrences(CUSTODY_NOTICE)).toBe(0);
    }
  });

  it("C5 shows neither wallet label before creation or after a failed create", async () => {
    await mount();
    expect(occurrences(CUSTODY_NOTICE)).toBe(0);
    expect(elementsWithText("MOCK")).toHaveLength(0);
    failure = { path: "/api/fiat-ramp/cdp/wallet", method: "POST", status: 500, body: {} };
    await click("Create wallet");
    expect(host.textContent).toContain("POST /api/fiat-ramp/cdp/wallet → 500");
    expect(occurrences(CUSTODY_NOTICE)).toBe(0);
    expect(elementsWithText("MOCK")).toHaveLength(0);
  });

  it("C6 replaces scoped key controls after the issue POST answers 410", async () => {
    await createWallet();
    failure = {
      path: "/api/fiat-ramp/cdp/spend-permission", method: "POST", status: 410,
      body: { error: "gone", message: "N217-SENTINEL-7f3a" },
    };
    await issue();
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(1);
    expect(elementsWithText(SCOPED_KEYS_UNAVAILABLE)).toHaveLength(1);
    expect(host.textContent).not.toMatch(/N217-SENTINEL-7f3a|410|gone/i);
    expect(host.querySelector('input[placeholder="Agent address (0x…)"]')).toBeNull();
    expect(host.querySelectorAll("input")).toHaveLength(0);
    expect(button("Issue scoped key")).toBeUndefined();
    expect(button("Revoke")).toBeUndefined();
    expect(host.querySelector(".text-rose-400\\/80")).toBeNull();
    expect(host.textContent).toContain("Step 3 · Issue a scoped agent key (optional)");
    expect(occurrences(CUSTODY_NOTICE)).toBe(1);
    expect(walletCard().card.textContent).toContain(ADDRESS);
    expect(calls.filter(({ path, method }) => path === "/api/fiat-ramp/cdp/spend-permission" && method === "POST")).toHaveLength(1);
    const callsAfterIssue = [...calls];
    await mount();
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(1);
    expect(button("Issue scoped key")).toBeUndefined();
    expect(calls).toEqual(callsAfterIssue);
  });

  it("C7 keeps the issue form and generic error after a 400", async () => {
    await createWallet();
    failure = { path: "/api/fiat-ramp/cdp/spend-permission", method: "POST", status: 400, body: {} };
    await issue();
    expect(host.textContent).toContain("POST /api/fiat-ramp/cdp/spend-permission → 400");
    expect(button("Issue scoped key")).toBeDefined();
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(0);
  });

  it("C8 keeps generic 410 errors for create, checkout and revoke", async () => {
    failure = { path: "/api/fiat-ramp/cdp/wallet", method: "POST", status: 410, body: {} };
    await createWallet();
    expect(host.textContent).toContain("POST /api/fiat-ramp/cdp/wallet → 410");
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(0);

    await resetView();
    await createWallet();
    failure = { path: "/api/fiat-ramp/coinbase/onramp", method: "POST", status: 410, body: {} };
    await click("Add funds with a card");
    expect(host.textContent).toContain("POST /api/fiat-ramp/coinbase/onramp → 410");
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(0);

    await resetView();
    await createWallet();
    await issue();
    failure = { path: "/api/fiat-ramp/cdp/spend-permission/permission-1", method: "DELETE", status: 410, body: {} };
    await click("Revoke");
    expect(host.textContent).toContain("DELETE /api/fiat-ramp/cdp/spend-permission/permission-1 → 410");
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(0);
    const permissionId = elementsWithText("permission-1")[0];
    expect(permissionId).toBeDefined();
    const permissionCard = permissionId.parentElement!.parentElement!;
    expect(permissionCard.textContent).toContain("ACTIVE");
    expect(permissionCard.contains(button("Revoke")!)).toBe(true);
    expect(button("Revoke")!.disabled).toBe(false);
  });

  it("C9 keeps scoped keys unavailable after opening card checkout", async () => {
    await createWallet();
    failure = {
      path: "/api/fiat-ramp/cdp/spend-permission", method: "POST", status: 410,
      body: { error: "gone", message: "N217-SENTINEL-7f3a" },
    };
    await issue();
    await click("Add funds with a card");
    expect(elementsWithText("Open card checkout →")).toHaveLength(1);
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(1);
    expect(host.querySelector('input[placeholder="Agent address (0x…)"]')).toBeNull();
    expect(button("Issue scoped key")).toBeUndefined();
    expect(calls.filter(({ path, method }) => path === "/api/fiat-ramp/cdp/spend-permission" && method === "POST")).toHaveLength(1);
  });

  it("C10 places the unavailable line directly below the Step 3 title", async () => {
    await createWallet();
    failure = {
      path: "/api/fiat-ramp/cdp/spend-permission", method: "POST", status: 410,
      body: { error: "gone", message: "N217-SENTINEL-7f3a" },
    };
    await issue();
    const title = elementsWithText("Step 3 · Issue a scoped agent key (optional)")
      .find((element) => element.children.length === 0);
    expect(title).toBeDefined();
    expect(title!.nextElementSibling?.textContent).toBe(SCOPED_KEYS_UNAVAILABLE);
  });

  it("C11 keeps the issue form and generic error for 404, 411 and 429", async () => {
    for (const status of [404, 411, 429]) {
      await resetView();
      await createWallet();
      failure = { path: "/api/fiat-ramp/cdp/spend-permission", method: "POST", status, body: {} };
      await issue();
      expect(host.textContent).toContain(`POST /api/fiat-ramp/cdp/spend-permission → ${status}`);
      expect(button("Issue scoped key")).toBeDefined();
      expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(0);
    }
  });

  it("C12 keeps scoped key controls after retrying a create that answered 410", async () => {
    failure = { path: "/api/fiat-ramp/cdp/wallet", method: "POST", status: 410, body: {} };
    await createWallet();
    expect(host.textContent).toContain("POST /api/fiat-ramp/cdp/wallet → 410");
    failure = null;
    await click("Create wallet");
    expect(host.querySelector('input[placeholder="Agent address (0x…)"]')).not.toBeNull();
    expect(button("Issue scoped key")).toBeDefined();
    expect(occurrences(SCOPED_KEYS_UNAVAILABLE)).toBe(0);
  });

  it("C13 keeps issue 410 details out of markup, attributes and dialogs", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    try {
      await createWallet();
      failure = {
        path: "/api/fiat-ramp/cdp/spend-permission", method: "POST", status: 410,
        body: { error: "gone", message: "N217-SENTINEL-7f3a" },
      };
      await issue();
      expect(host.innerHTML).not.toMatch(/N217-SENTINEL-7f3a|410|gone/i);
      expect(alert).not.toHaveBeenCalled();
    } finally {
      alert.mockRestore();
    }
  });

  it("C14 shows exactly the generic 410 line for create, checkout and revoke", async () => {
    const expectError = (message: string) => {
      const error = host.querySelector(".text-rose-400\\/80");
      expect(error).not.toBeNull();
      expect(error!.textContent).toBe(message);
    };

    failure = { path: "/api/fiat-ramp/cdp/wallet", method: "POST", status: 410, body: {} };
    await createWallet();
    expectError("POST /api/fiat-ramp/cdp/wallet → 410");

    await resetView();
    await createWallet();
    failure = { path: "/api/fiat-ramp/coinbase/onramp", method: "POST", status: 410, body: {} };
    await click("Add funds with a card");
    expectError("POST /api/fiat-ramp/coinbase/onramp → 410");

    await resetView();
    await createWallet();
    await issue();
    failure = { path: "/api/fiat-ramp/cdp/spend-permission/permission-1", method: "DELETE", status: 410, body: {} };
    await click("Revoke");
    expectError("DELETE /api/fiat-ramp/cdp/spend-permission/permission-1 → 410");
  });
});
