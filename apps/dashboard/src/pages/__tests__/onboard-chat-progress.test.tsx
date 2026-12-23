/** @vitest-environment jsdom */

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallTrace } from "../../lib/onboard-chat-progress.js";
import { OnboardChatPage } from "../OnboardChatPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface RequestCall {
  url: string;
  init?: RequestInit;
}

let calls: RequestCall[];
let replies: ToolCallTrace[][];
let container: HTMLDivElement;
let root: Root;

function toolCall(name: string, status: number, result: unknown): ToolCallTrace {
  return { name, args: {}, status, result, durationMs: 1 };
}

beforeEach(() => {
  calls = [];
  replies = [
    [
      toolCall("setup_register_device", 201, {
        action: "updated",
        registered: true,
        device: { kernelId: "k2" },
      }),
      toolCall("setup_test_job", 200, {
        status: "completed",
        ran: true,
        passed: true,
        evidenceBundleId: "bundle-1234567890",
      }),
    ],
    [toolCall("get_operator_status", 200, { readiness: { verifiedRun: true } })],
    [toolCall("get_operator_status", 200, { readiness: { verifiedRun: false } })],
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      let body: unknown;
      if (url === "/api/onboard/chat/health") {
        body = { hasApiKey: true, hasSdk: true, agentPackageStatus: { loaded: true } };
      } else if (url === "/api/onboard/chat") {
        const toolCalls = replies.shift();
        if (!toolCalls) throw new Error("Unexpected chat request");
        body = {
          conversationId: "conversation-1",
          assistant: "The gateway returned these results.",
          toolCalls,
          done: false,
        };
      } else {
        throw new Error(`Unexpected request: ${url}`);
      }
      return {
        ok: true,
        status: 200,
        json: async () => body,
      } as Response;
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function sendMessage(message: string) {
  const input = container.querySelector('input[aria-label="Chat message"]') as HTMLInputElement | null;
  expect(input, "the chat input").not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, message);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

function stepDone(label: string): string | null {
  const step = [...container.querySelectorAll("[data-done]")].find((element) => element.textContent?.trim() === label);
  expect(step, `the "${label}" progress step`).toBeDefined();
  return step!.getAttribute("data-done");
}

describe("onboarding chat progress", () => {
  it("waits for gateway readiness before marking a run verified and honors newer readiness", async () => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <OnboardChatPage />
        </MemoryRouter>,
      );
    });
    expect(stepDone("Verified run")).toBe("false");

    await sendMessage("Register my printer and run its test job.");

    expect(container.textContent).toContain("device moved to this kernel · health will be rechecked");
    expect(container.textContent).toContain("test job: completed");
    expect(container.textContent).toContain("ran");
    expect(container.textContent).toContain("passed");
    expect(container.textContent).toContain("not verified yet");
    expect(container.textContent).not.toContain("✓ verified");
    expect(container.textContent).not.toContain("evidence:");
    expect(container.textContent).not.toContain("bundle-12345");
    expect(stepDone("Describe")).toBe("true");
    expect(stepDone("Register")).toBe("true");
    expect(stepDone("On-chain identity")).toBe("false");
    expect(stepDone("Verified run")).toBe("false");

    await sendMessage("Check the operator status.");

    expect(stepDone("Verified run")).toBe("true");
    expect(container.textContent).toContain("not verified yet");
    expect(container.textContent).not.toContain("✓ verified");

    await sendMessage("Check the operator status again.");

    expect(stepDone("Verified run")).toBe("false");
    expect(calls.map((call) => call.url)).toEqual([
      "/api/onboard/chat/health",
      "/api/onboard/chat",
      "/api/onboard/chat",
      "/api/onboard/chat",
    ]);
    for (const call of calls) {
      expect(new Headers(call.init?.headers).has("authorization")).toBe(false);
      expect(call.init?.credentials).toBeUndefined();
    }
    const chats = calls.filter((call) => call.url === "/api/onboard/chat");
    expect(chats.map((call) => JSON.parse(call.init!.body as string))).toEqual([
      { conversationId: null, message: "Register my printer and run its test job." },
      { conversationId: "conversation-1", message: "Check the operator status." },
      { conversationId: "conversation-1", message: "Check the operator status again." },
    ]);
  });
});
