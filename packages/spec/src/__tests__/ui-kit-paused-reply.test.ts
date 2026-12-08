// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { assertKitTextBeforeBoot, assertKitTextViolations, flushKitText, checkKitClicks } from "./ui-kit-text-counter.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const kitSrc = readFileSync(path.resolve(here, "../../../../apps/dashboard/public/ui-kit/v1/pcc-ui.js"), "utf8");
const message = "Job submission is paused.";

function boot(requestPath: string) {
  assertKitTextBeforeBoot();
  document.documentElement.removeAttribute("data-theme");
  document.head.innerHTML = "";
  document.body.innerHTML = '<main id="pcc-root"></main>';
  (window as unknown as { __PCC_UI_BOOTED__?: boolean }).__PCC_UI_BOOTED__ = false;
  const manifest = document.createElement("script");
  manifest.type = "application/json";
  manifest.id = "pcc-manifest";
  manifest.textContent = JSON.stringify({
    csd: "pcc://artifacts/dashboard/v1", title: "T", sections: [{ windows: [{
      kind: "actions", actions: [{ id: "send", label: "Send", kind: "post", path: requestPath, body: {} }],
    }] }],
  });
  document.body.appendChild(manifest);
  (0, eval)(kitSrc);
  assertKitTextViolations();
}

let clickCheck: ReturnType<typeof checkKitClicks>;
beforeEach(() => {
  clickCheck = checkKitClicks();
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(async () => {
  try { await flushKitText(); } finally { clickCheck.mockRestore(); vi.unstubAllGlobals(); }
});

describe("the shipped kit's paused write reply", () => {
  it.each([
    { requestPath: "/api/feedback", expected: "reported: " + message, confirm: false },
    { requestPath: "/api/jobs/submit", expected: "reported: " + message + " - settlement unconfirmed", confirm: true },
  ])("C1-6: the kit sends $requestPath and shows exactly $expected", async ({ requestPath, expected, confirm }) => {
    const fetchMock = vi.fn(async () => ({
      ok: false, status: 409, headers: { get: () => null },
      json: async () => ({ error: "feature_paused", feature: "job_submission", message }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    boot(requestPath);
    await flushKitText();
    (document.querySelector(".pcc-actionbar .pcc-btn") as HTMLButtonElement).click();
    if (confirm) {
      expect(fetchMock).not.toHaveBeenCalled();
      const approve = [...document.querySelectorAll<HTMLButtonElement>(".pcc-overlay .pcc-btn")]
        .find(button => button.textContent === "Approve")!;
      approve.click();
    }
    await flushKitText();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual([
      "https://capability.network" + requestPath,
      expect.objectContaining({ method: "POST" }),
    ]);
    expect(document.querySelector(".pcc-win .pcc-action-status")!.textContent).toBe(expected);
  });
});
