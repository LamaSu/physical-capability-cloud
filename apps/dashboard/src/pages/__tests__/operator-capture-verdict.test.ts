// @vitest-environment jsdom
/**
 * The capture page's verdict card: every value from the server or the address is shown as text.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PAGE = resolve(__dirname, "../../../public/operator-capture.html");
type CardFn = (v: Record<string, unknown>, demoOk: boolean, backTo: string) => string;

async function loadCard(): Promise<CardFn> {
  history.replaceState(null, "", "/operator-capture.html?jobId=TEST_job&shop=TEST_shop&phase=complete");
  const parsed = new DOMParser().parseFromString(readFileSync(PAGE, "utf8"), "text/html");
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
  // STAND_IN_ answers: the demo is on, and nothing outside the page answers.
  (window as unknown as { pccDemoGate: Promise<string> }).pccDemoGate = Promise.resolve("on");
  const STAND_IN_fetch = vi.fn(() => Promise.resolve(new Response("{}", { status: 503 })));
  vi.stubGlobal("fetch", STAND_IN_fetch);
  vi.stubGlobal("scrollTo", vi.fn());
  const STAND_IN_refused = vi.fn().mockRejectedValue(new TypeError("TEST_unavailable"));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: STAND_IN_refused } });
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: (_ok: unknown, fail: (e: { message: string }) => void) => fail({ message: "TEST_unavailable" }), watchPosition: vi.fn() } });
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { get: STAND_IN_refused, create: STAND_IN_refused } });
  for (const script of document.querySelectorAll("script:not([src])")) new Function(script.textContent || "")();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const card = (window as unknown as { pccCaptureVerdictHtml?: CardFn }).pccCaptureVerdictHtml;
  expect(card).toBeTypeOf("function");
  return card!;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("the capture page's verdict card", () => {
  it("shows markup in server values and in the back link as text", async () => {
    const card = await loadCard();
    const markup = '<img src=x onerror="window.TEST_ran=1">';
    const html = card({
      verdict: "FAIL", verifiedClass: markup, verdictId: "<b>TEST_id</b>", captureHash: "TEST_hash", manifestHash: "TEST_hash",
      gatesPassed: [], gatesFailed: [markup], warnings: ["<script>TEST</script>"],
    }, false, '/operator.html?shop="><script>TEST</script>');
    const holder = document.createElement("div");
    holder.innerHTML = html;
    expect(holder.querySelector("img")).toBeNull();
    expect(holder.querySelector("script")).toBeNull();
    expect(holder.querySelectorAll("b").length).toBe(5);
    expect(holder.querySelector(".vsub")?.textContent).toContain(markup);
    expect(holder.textContent).toContain("<script>TEST</script>");
    expect(holder.querySelector("a.btn")?.getAttribute("href")).toBe('/operator.html?shop="><script>TEST</script>');
  });

  it("shows an ordinary verdict as before", async () => {
    const card = await loadCard();
    const holder = document.createElement("div");
    holder.innerHTML = card({ verdict: "PASS", verifiedClass: "CC1", verdictId: "TEST_verdict_0123456789", captureHash: "TEST_c", manifestHash: "TEST_m", gatesPassed: ["a", "b"], gatesFailed: [] }, true, "/operator.html?shop=TEST_shop");
    expect(holder.querySelector(".vbig")?.textContent).toBe("✓ PASS");
    expect(holder.querySelector(".vsub")?.textContent).toBe("CC1 · 2 of 2 gates passed");
    expect(holder.textContent).toContain("(none)");
    expect(holder.textContent).toContain("posted");
  });
});
