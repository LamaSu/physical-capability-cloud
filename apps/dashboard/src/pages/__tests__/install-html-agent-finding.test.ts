// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PUBLIC = resolve(__dirname, "../../../public");
const HTML = readFileSync(join(PUBLIC, "install.html"), "utf8");
const BODY = HTML.slice(HTML.indexOf("<body>") + "<body>".length, HTML.indexOf("<script>"));
const SCRIPT = HTML.slice(HTML.indexOf("<script>") + "<script>".length, HTML.indexOf("</script>"));
const BY_HAND = " You can choose the adapter below and continue by hand.";

const fetchCalls: string[] = [];
const fetchMock = vi.fn(async (url: string | URL | Request, _options?: RequestInit) => {
  fetchCalls.push(String(url instanceof Request ? url.url : url));
  return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
});

function boot() {
  document.body.innerHTML = BODY;
  new Function(SCRIPT)();
  document.getElementById("cmd-block")!.scrollIntoView = vi.fn();
}

const select = () => document.getElementById("manual-adapter") as HTMLSelectElement;
const commandBlock = () => document.getElementById("cmd-block")!;
const errorBox = () => document.getElementById("resolver-err")!;
const results = () => document.getElementById("results")!;

function paste(text: string) {
  (document.getElementById("agent-finding") as HTMLTextAreaElement).value = text;
  (document.getElementById("agent-finding-check") as HTMLButtonElement).click();
}

function finding(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    vendor: "Prusa",
    model: "MK4",
    firmware: "5.1.2",
    mappedAdapterType: "octoprint",
    confidence: 0.9,
    ...overrides,
  });
}

function chooseByHand(adapter: string) {
  select().value = adapter;
  (document.getElementById("manual-adapter-use") as HTMLButtonElement).click();
}

function expectManualCorrection() {
  const message = errorBox().textContent!;
  expect(errorBox().style.display).toBe("");
  expect(message.endsWith(BY_HAND)).toBe(true);
  // One sentence ending in a full stop, before the by-hand sentence.
  expect(message.slice(0, -BY_HAND.length)).toMatch(/^[A-Z][^.!?]*\.$/);
  expect(commandBlock().style.display).toBe("none");
  expect(results().children).toHaveLength(0);
  const manual = [select(), document.getElementById("manual-adapter-use") as HTMLButtonElement];
  for (const control of manual) {
    expect(control.disabled).toBe(false);
    for (let element: HTMLElement | null = control; element; element = element.parentElement) {
      expect(getComputedStyle(element).display).not.toBe("none");
    }
  }
}

function expectNoApiFetch() {
  for (const url of fetchCalls) expect(url).not.toContain("/api/");
}

function apiKeyMentions() {
  return document.body.textContent!.split("API key").length - 1;
}

// Scenarios F2-F7, reused by F9.
const scenarios: Record<string, () => void> = {
  F2() {
    boot();
    paste(finding());
    expect(select().value).toBe("octoprint");
    expect(commandBlock().style.display).toBe("none");
    expect(errorBox().style.display).toBe("none");
    const shown = results().textContent!;
    for (const text of ["Prusa", "MK4", "5.1.2"]) expect(shown).toContain(text);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    (document.getElementById("manual-adapter-use") as HTMLButtonElement).click();
    expect(commandBlock().style.display).toBe("");
    expect(document.querySelector("#cmd code")!.textContent).toMatch(/--vendor=octoprint$/);
    expect(fetchMock).toHaveBeenCalledTimes(0);
  },
  F3() {
    boot();
    const before = apiKeyMentions();
    paste('{"error":"missing_credentials"}');
    expectManualCorrection();
    expect(select().value).toBe("");
    expect(errorBox().textContent).not.toContain("API key");
    expect(apiKeyMentions()).toBe(before);
    expect(fetchMock).toHaveBeenCalledTimes(0);
  },
  F4() {
    boot();
    const before = apiKeyMentions();
    paste('{"error":"timeout"}');
    expectManualCorrection();
    expect(select().value).toBe("");
    expect(errorBox().textContent).not.toContain("API key");
    expect(apiKeyMentions()).toBe(before);
    expect(fetchMock).toHaveBeenCalledTimes(0);
  },
  F5() {
    boot();
    for (const adapter of ["hamilton", "mock", "modbus", "opentrons", "generic-http"]) {
      expect(select().value).toBe("");
      paste(finding({ mappedAdapterType: adapter }));
      expectManualCorrection();
      expect(select().value).toBe("");
    }
    expect(fetchMock).toHaveBeenCalledTimes(0);
  },
  F6() {
    boot();
    for (const text of [
      "",
      "   ",
      "not json",
      "[]",
      "null",
      "42",
      '"octoprint"',
      finding({ confidence: 1.5 }),
      finding({ confidence: -0.1 }),
      finding({ confidence: "0.9" }),
      finding({ confidence: undefined }),
      finding({ vendor: "" }),
      finding({ vendor: "   " }),
      finding({ vendor: "v".repeat(201) }),
      finding({ vendor: 7 }),
      finding({ model: undefined }),
      finding({ model: "m".repeat(201) }),
      finding({ firmware: "" }),
      finding({ firmware: "f".repeat(65) }),
      finding({ firmware: 5 }),
      finding({ mappedAdapterType: undefined }),
      finding({ mappedAdapterType: "OctoPrint" }),
      finding({ error: "partial" }),
    ]) {
      paste(text);
      expectManualCorrection();
      expect(select().value).toBe("");
    }
    expect(fetchMock).toHaveBeenCalledTimes(0);
  },
  F7() {
    boot();
    chooseByHand("hamilton");
    expect(commandBlock().style.display).toBe("");
    paste("not json");
    expectManualCorrection();

    chooseByHand("sila");
    expect(commandBlock().style.display).toBe("");
    paste('{"error":"timeout"}');
    expectManualCorrection();

    chooseByHand("opentrons");
    expect(commandBlock().style.display).toBe("");
    paste(finding({ mappedAdapterType: "sila" }));
    expect(commandBlock().style.display).toBe("none");
    expect(select().value).toBe("sila");
    expect(fetchMock).toHaveBeenCalledTimes(0);
  },
};

beforeEach(() => {
  fetchCalls.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("/install.html agent finding", () => {
  it("F1: has no device text, photo or Identify control and never calls identify-device", () => {
    boot();
    expect(document.getElementById("device-text")).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(document.getElementById("identify-btn")).toBeNull();
    expect(SCRIPT).not.toContain("identify-device");
    expect(SCRIPT).not.toContain("photoBase64");

    const textarea = document.getElementById("agent-finding") as HTMLTextAreaElement;
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(Array.from(textarea.labels!).map((label) => label.textContent!.trim()).join("")).not.toBe("");
    expect((document.getElementById("agent-finding-check") as HTMLButtonElement).type).toBe("button");
    const page = document.body.textContent!.replace(/\s+/g, " ");
    expect(page).toContain(
      "Ask your own agent for a JSON object with the fields vendor, model, firmware (optional), mappedAdapterType and confidence, and paste it here.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it("F2: a valid octoprint finding pre-selects octoprint and waits for 'Use this adapter'", () => {
    scenarios.F2();
  });

  it("F2: accepts a sila finding with firmware absent or null", () => {
    for (const firmware of [undefined, null]) {
      boot();
      paste(finding({ vendor: " Acme ", model: " Reader ", firmware, mappedAdapterType: "sila", confidence: 0 }));
      expect(select().value).toBe("sila");
      expect(commandBlock().style.display).toBe("none");
      expect(results().textContent).toContain("Acme Reader");
      expect(results().textContent).toContain("Firmware: not given");
    }
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it("F3: an error finding for missing credentials falls back to the manual choice", () => {
    scenarios.F3();
  });

  it("F4: an error finding for a timeout falls back to the manual choice", () => {
    scenarios.F4();
  });

  it("F5: an adapter outside octoprint and sila is refused without changing the select", () => {
    scenarios.F5();
  });

  it("F6: malformed findings are refused", () => {
    scenarios.F6();
  });

  it("F7: a bad finding hides a command chosen by hand", () => {
    scenarios.F7();
  });

  it("F8: shows a hostile vendor as text and creates no img element", () => {
    boot();
    const vendor = "<img src=x onerror=alert(1)>";
    paste(finding({ vendor, firmware: "<img src=y>" }));
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(results().querySelectorAll("*").length).toBeGreaterThan(0);
    expect(Array.from(results().querySelectorAll("*")).every((el) => el.tagName !== "IMG")).toBe(true);
    expect(results().textContent).toContain(vendor);
    expect(results().textContent).toContain("<img src=y>");
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it.each(["F2", "F3", "F4", "F5", "F6", "F7"])("F9: %s sends nothing to /api/", (name) => {
    scenarios[name]();
    expectNoApiFetch();
    expect(fetchCalls).toEqual([]);
  });
});
