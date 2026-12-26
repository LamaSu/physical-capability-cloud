// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TextDecoder, TextEncoder } from "util";

const PUBLIC = resolve(__dirname, "../../../public");
const KEY_MESSAGE = "Creating API keys is paused.";
const STREAM_MESSAGE = "Live commentary is paused.";
const NEEDS_KEY_BORDER = "rgba(255, 170, 0, 0.5)";
const provision = "/api/auth/provision";
const machinePaths = [provision, "/api/onboard/analyze", "/api/kernels", "/api/setup/register-device", "/api/capabilities", "/api/setup/test-job"];
const paused = (feature: string, message: string) => ({ error: "feature_paused", feature, message });
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit): Promise<unknown> => reply(200, {}));
const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const settle = () => vi.advanceTimersByTimeAsync(0);

function boot(file: string) {
  const html = readFileSync(resolve(PUBLIC, file), "utf8");
  document.body.innerHTML = html.slice(html.indexOf("<body>") + 6, html.indexOf("<script"));
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  new Function(scripts[0][1])();
}

function type(field: string, value: string) {
  const input = $(`[data-f="${field}"]`) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function scenarios(feature: string, message: string) {
  const body = paused(feature, message);
  return [
    { name: "the pause message alone", status: 409, body, message },
    { name: "the missing-message fallback", status: 409, body: { error: body.error, feature }, message: null },
    { name: "the empty-message fallback", status: 409, body: { ...body, message: "" }, message: null },
    { name: "the non-string-message fallback", status: 409, body: { ...body, message: 42 }, message: null },
    { name: "another error's existing text", status: 409, body: { ...body, error: "other_error" }, message: null },
    { name: "a 502's existing text", status: 502, body, message: null },
    { name: "literal message characters", status: 409, body: { ...body, message: "<b>x</b>" }, message: "<b>x</b>" },
    { name: "the whole long message", status: 409, body: { ...body, message: "x".repeat(400) }, message: "x".repeat(400) },
  ];
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("TextDecoder", TextDecoder);
  vi.stubGlobal("TextEncoder", TextEncoder);
  vi.stubGlobal("pccDemoGate", Promise.resolve("on"));
  vi.stubGlobal("scrollTo", vi.fn());
  history.replaceState({}, "", "/");
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  history.replaceState({}, "", "/");
});

function bootPlan() {
  boot("onboard.html");
  $('[data-lane="machine"]').click();
}

function stubPlan(target: string, status: number, body: unknown) {
  fetchMock.mockImplementation(async (url) => reply(url.endsWith(target) ? status : 200,
    url.endsWith(target) ? body : { api_key: "test-session", id: "test-kernel" }));
}

async function runPlan() {
  $("#mRun").click();
  await vi.advanceTimersByTimeAsync(1_500);
}

describe("/onboard.html plan replies", () => {
  it.each(scenarios("key_minting", KEY_MESSAGE))(
    "C1-2: the runner sends provision, stops, and shows $name", async ({ status, body, message }) => {
      stubPlan(provision, status, body);
      bootPlan();
      await runPlan();
      expect(fetchMock.mock.calls.map(([url]) => new URL(url, location.href).pathname)).toEqual([provision]);
      expect($("#toast").textContent).toBe(message === null ? `✕ stopped at ${provision} (${status})` : "✕ " + message);
      expect($("#toast").classList.contains("on")).toBe(true);
      expect($("#toast").querySelector("b")).toBeNull();
      expect($("#console").children[0].getAttribute("style")).toContain("var(--danger)");
    },
  );

  it.each([
    { path: "/api/onboard/analyze", feature: "onboard_analysis", message: "Onboarding analysis is paused.", optional: true },
    { path: "/api/kernels", feature: "signups", message: "Sign-up is paused.", optional: false },
    { path: "/api/setup/register-device", feature: "signups", message: "Sign-up is paused.", optional: false },
    // No feature switch covers POST /api/capabilities. This row pins the runner's rule for a required step.
    { path: "/api/capabilities", feature: "signups", message: "Sign-up is paused.", optional: false },
    { path: "/api/setup/test-job", feature: "job_submission", message: "Job submission is paused.", optional: false },
  ])("C1-2: the runner sends $path and shows its pause while following the step's continuation rule", async ({ path, feature, message, optional }) => {
    stubPlan(path, 409, paused(feature, message));
    bootPlan();
    await runPlan();
    const index = machinePaths.indexOf(path);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url, location.href).pathname))
      .toEqual(optional ? machinePaths : machinePaths.slice(0, index + 1));
    expect($("#toast").textContent).toBe("✕ " + message);
    expect($("#toast").classList.contains("on")).toBe(true);
    expect($("#console").children[index].getAttribute("style")).toContain("var(--danger)");
    if (optional) expect($("#console").children[index + 1].getAttribute("style")).toContain("var(--lime)");
  });
});

describe("/operator-capture.html provision replies", () => {
  it.each(scenarios("key_minting", KEY_MESSAGE))(
    "C1-3: capture sends provision and shows $name in the API check and log", async ({ status, body, message }) => {
      fetchMock.mockImplementation(async (url) => url === provision ? reply(status, body) : reply(400, {}));
      history.replaceState({}, "", "/operator-capture.html?jobId=test-job&shop=test-shop");
      boot("operator-capture.html");
      await settle();
      expect(fetchMock.mock.calls[0][0]).toBe(provision);
      expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
      const expected = message ?? `provision_failed: ${status} ${JSON.stringify(body).slice(0, 80)}`;
      expect($('.check[data-k="api"] .val').textContent).toBe(expected);
      expect($('.check[data-k="api"] .val').querySelector("b")).toBeNull();
      const log = [...document.querySelectorAll("#log .e")].find(el => el.textContent?.includes(" · api: "))!;
      expect(log.textContent?.split(" · ")[1]).toBe("api: " + expected);
      expect(log.querySelector("b")).toBeNull();
    },
  );
});

function expectNarration(message: string) {
  const boxes = document.querySelectorAll("#narration .placeholder");
  expect(boxes).toHaveLength(1);
  expect(boxes[0].textContent).toBe(message);
  expect(boxes[0].querySelector("b")).toBeNull();
  expect(boxes[0].querySelector("code")).toBeNull();
  expect($("#live-text").textContent).toBe("paused");
  expect($("#live-indicator").classList.contains("is-error")).toBe(true);
  expect((boxes[0] as HTMLElement).style.borderColor).toBe(NEEDS_KEY_BORDER);
}

describe("/commentary.html replies", () => {
  it.each(scenarios("commentary", STREAM_MESSAGE))(
    "C1-4: Start sends the stream request and shows $name", async ({ status, body, message }) => {
      fetchMock.mockResolvedValue(reply(status, body));
      boot("commentary.html");
      $("#btn-start").click();
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(new URL(fetchMock.mock.calls[0][0], location.href).pathname).toBe("/api/commentary/stream");
      expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
      if (message !== null) expectNarration(message);
      else {
        expect($("#narration .placeholder").textContent).toBe(
          `Narration unavailable.Gateway returned ${status}. ${JSON.stringify(body).slice(0, 300)}` +
          "The raw event feed on the left continues to update. To enable narration, set ANTHROPIC_API_KEY on the gateway and reload.",
        );
        expect($("#live-text").textContent).toBe("stopped");
        expect($("#narration .placeholder").style.borderColor).toBe(NEEDS_KEY_BORDER);
      }
      expect(($("#btn-start") as HTMLButtonElement).disabled).toBe(false);
      expect(($("#btn-stop") as HTMLButtonElement).disabled).toBe(true);
    },
  );

  it.each([401, 403])("C1-4: a %i refusal of the stream shows the server's sentence alone, not the narration key advice", async (status) => {
    fetchMock.mockResolvedValue(reply(status, { error: "forbidden", message: "TEST sign in with your wallet" }));
    boot("commentary.html");
    $("#btn-start").click();
    await settle();
    const boxes = document.querySelectorAll("#narration .placeholder");
    expect(boxes).toHaveLength(1);
    expect(boxes[0].textContent).toBe("TEST sign in with your wallet");
    expect(boxes[0].querySelector("code")).toBeNull();
    expect($("#live-text").textContent).toBe("refused");
    expect(($("#btn-start") as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(scenarios("commentary", STREAM_MESSAGE).filter(({ status }) => status === 409))(
    "C1-4: Start sends the stream request and its open error event shows $name", async ({ body, message }) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const chunk = { type: "error", ts: "2026-12-05T00:00:00.000Z", ...body };
      const bytes = new TextEncoder().encode("event: error\ndata: " + JSON.stringify(chunk) + "\n\n");
      const read = vi.fn().mockResolvedValueOnce({ value: bytes, done: false }).mockResolvedValue({ done: true });
      fetchMock.mockResolvedValue({ ok: true, status: 200, body: { getReader: () => ({ read }) } });
      boot("commentary.html");
      $("#btn-start").click();
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
      expect(read).toHaveBeenCalledTimes(2);
      if (message !== null) expectNarration(message);
      else {
        expect($("#live-text").textContent).toBe("error");
        expect(document.querySelectorAll("#narration .placeholder")).toHaveLength(1);
        expect($("#placeholder").textContent).toContain("Press Start");
        expect(console.warn).toHaveBeenCalledWith("[commentary] error:", "message" in body ? body.message : undefined);
      }
    },
  );

  it("C1-4: Start sends the stream request, and after the viewer presses Pause its paused event shows the pause message alone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const chunk = { type: "error", ts: "2026-12-05T00:00:00.000Z", ...paused("commentary", STREAM_MESSAGE) };
    const bytes = new TextEncoder().encode("event: error\ndata: " + JSON.stringify(chunk) + "\n\n");
    const ready = new TextEncoder().encode('event: ready\ndata: {"type":"ready"}\n\n');
    let sendPaused!: () => void;
    const read = vi.fn().mockResolvedValueOnce({ value: ready, done: false })
      .mockImplementationOnce(() => new Promise(resolve => {
        sendPaused = () => resolve({ value: bytes, done: false });
      })).mockResolvedValue({ done: true });
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: { getReader: () => ({ read }) } });
    boot("commentary.html");
    $("#btn-start").click();
    await settle();
    expect($("#live-text").textContent).toBe("live");
    $("#btn-pause").click();
    expect($("#btn-pause").textContent).toBe("Resume");
    sendPaused();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(fetchMock.mock.calls[0][0], location.href).pathname).toBe("/api/commentary/stream");
    expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
    expect(read).toHaveBeenCalledTimes(3);
    expectNarration(STREAM_MESSAGE);
  });

  it("C1-4: while the viewer has pressed Pause, the stream's other chunks change nothing, and its paused event still shows the pause message alone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const chunk = { type: "error", ts: "2026-12-05T00:00:00.000Z", ...paused("commentary", STREAM_MESSAGE) };
    const bytes = new TextEncoder().encode("event: error\ndata: " + JSON.stringify(chunk) + "\n\n");
    const ready = new TextEncoder().encode('event: ready\ndata: {"type":"ready"}\n\n');
    const other = new TextEncoder().encode(
      'event: error\ndata: {"type":"error","message":"Narration failed for window: w1"}\n\n' +
      'event: window\ndata: {"type":"window","window_id":"w1","raw_events":[{"type":"job.started","timestamp":"2026-12-05T00:00:00.000Z","topic":{"type":"job","id":"test-job"},"payload":{"jobId":"test-job"}}]}\n\n' +
      'data: {not json\n\n',
    );
    let sendOther!: () => void;
    let sendPaused!: () => void;
    const read = vi.fn().mockResolvedValueOnce({ value: ready, done: false })
      .mockImplementationOnce(() => new Promise(resolve => {
        sendOther = () => resolve({ value: other, done: false });
      })).mockImplementationOnce(() => new Promise(resolve => {
        sendPaused = () => resolve({ value: bytes, done: false });
      })).mockResolvedValue({ done: true });
    fetchMock.mockResolvedValue({ ok: true, status: 200, body: { getReader: () => ({ read }) } });
    boot("commentary.html");
    $("#btn-start").click();
    await settle();
    $("#btn-pause").click();
    expect($("#live-text").textContent).toBe("paused");
    expect($("#live-indicator").classList.contains("is-warn")).toBe(true);
    expect($("#live-indicator").classList.contains("is-error")).toBe(false);
    sendOther();
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    expect($("#live-text").textContent).toBe("paused");
    expect($("#live-indicator").classList.contains("is-warn")).toBe(true);
    expect($("#live-indicator").classList.contains("is-error")).toBe(false);
    expect(document.querySelectorAll("#events .evt")).toHaveLength(0);
    expect(console.warn).not.toHaveBeenCalled();
    sendPaused();
    await settle();
    expect(read).toHaveBeenCalledTimes(4);
    expectNarration(STREAM_MESSAGE);
  });
});

const pizzaCallers = [
  { file: "pizza-onboard-driver.html", path: provision, feature: "key_minting", label: KEY_MESSAGE,
    advice: "Nothing was lost. Tap retry to run the live steps again." },
  { file: "pizza-onboard-shop.html", path: provision, feature: "key_minting", label: KEY_MESSAGE,
    advice: "Your menu is safe — nothing was lost. Tap retry to run the live steps again." },
  { file: "pizza-onboard-user.html", path: provision, feature: "key_minting", label: KEY_MESSAGE,
    advice: "Tap retry to provision again." },
  { file: "pizza-onboard-shop.html", path: "/api/kernels", feature: "signups", label: "Sign-up is paused.",
    advice: "Your menu is safe — nothing was lost. Tap retry to run the live steps again." },
];

async function startPizza(file: string) {
  boot(file);
  await settle();
  type("email", "test@example.com");
  if (!file.endsWith("user.html")) type("name", "Test operator");
  const steps = file.endsWith("user.html") ? 1 : 4;
  for (let i = 0; i < steps; i++) $("#nextBtn").click();
  await settle();
}

for (const { file, path, feature, label, advice } of pizzaCallers) {
  describe(`/${file} ${path} replies`, () => {
    it.each(scenarios(feature, label))(
      "C1-5: the page sends its live request and shows $name in the row and error box", async ({ status, body, message }) => {
        fetchMock.mockImplementation(async (url) => url.endsWith(path) ? reply(status, body) : reply(200, { api_key: "test-session" }));
        await startPizza(file);
        expect(fetchMock.mock.calls.map(([url]) => new URL(url, location.href).pathname))
          .toEqual(path === provision ? [provision] : [provision, path]);
        const expected = message ?? `${path} → ${status}`;
        expect($("#liveLog .call.fail .lab").title).toBe(expected);
        expect($("#liveResult .err-box").textContent).toBe("✕ " + expected + (message === null ? advice : ""));
        expect($("#liveResult .err-box").querySelector("b")).toBeNull();
        expect($("#retryBtn").textContent).toMatch(/^Retry/);
        expect(($("#retryBtn") as HTMLButtonElement).disabled).toBe(false);
      },
    );
  });
}
