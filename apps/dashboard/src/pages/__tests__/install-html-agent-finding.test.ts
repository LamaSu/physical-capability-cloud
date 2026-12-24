// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PUBLIC = resolve(__dirname, "../../../public");
const HTML = readFileSync(join(PUBLIC, "install.html"), "utf8");
const BODY = HTML.slice(HTML.indexOf("<body>") + "<body>".length, HTML.indexOf("<script>"));
const SCRIPT = HTML.slice(HTML.indexOf("<script>") + "<script>".length, HTML.indexOf("</script>"));
const BY_HAND = " You can choose the adapter below and continue by hand.";

const fetchMock = vi.fn(async (_url: unknown, _options?: RequestInit) => ({
  ok: true,
  status: 200,
  json: async () => ({}),
}));
const xhrMock = vi.fn();

function boot() {
  document.body.innerHTML = BODY;
  new Function(SCRIPT)();
  document.getElementById("cmd-block")!.scrollIntoView = vi.fn();
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const findingBox = () => el<HTMLTextAreaElement>("agent-finding");
const checkButton = () => el<HTMLButtonElement>("agent-finding-check");
const manualAdapter = () => el<HTMLSelectElement>("manual-adapter");
const manualButton = () => el<HTMLButtonElement>("manual-adapter-use");
const commandBlock = () => el<HTMLDivElement>("cmd-block");
const results = () => el<HTMLDivElement>("results");
const message = () => el<HTMLDivElement>("resolver-err");

function paste(text: string) {
  findingBox().value = text;
  checkButton().click();
}

function chooseAdapter(adapter: string) {
  manualAdapter().value = adapter;
  manualButton().click();
}

function apiKeyCount() {
  return document.body.textContent!.split("API key").length - 1;
}

function finding(overrides: Record<string, unknown> = {}, omit: string[] = []) {
  const base: Record<string, unknown> = {
    vendor: "Prusa",
    model: "MK4",
    firmware: "5.1.2",
    mappedAdapterType: "octoprint",
    confidence: 0.92,
    ...overrides,
  };
  for (const key of omit) delete base[key];
  return JSON.stringify(base);
}

function expectNoRequests() {
  expect(fetchMock).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/"))).toHaveLength(0);
  expect(xhrMock).not.toHaveBeenCalled();
}

function expectChoiceAvailable() {
  for (const control of [manualAdapter(), manualButton()]) {
    expect(control.disabled).toBe(false);
    expect(control.closest("[hidden]")).toBeNull();
    for (let element: HTMLElement | null = control; element; element = element.parentElement) {
      expect(getComputedStyle(element).display).not.toBe("none");
      expect(getComputedStyle(element).visibility).not.toBe("hidden");
    }
  }
}

function expectCommand(adapter: string) {
  expect(document.querySelector("#cmd code")!.textContent).toMatch(new RegExp("--vendor=" + adapter + "$"));
  expect(commandBlock().style.display).toBe("");
}

/** Pastes the text and checks it is refused for correction by hand. */
function expectRefused(text: string) {
  const selected = manualAdapter().value;
  const keys = apiKeyCount();
  paste(text);

  const shown = message().textContent!;
  expect(message().style.display).toBe("");
  expect(shown.endsWith(BY_HAND)).toBe(true);
  expect(shown.slice(0, -BY_HAND.length)).toMatch(/^[A-Z][^.!?]*\.$/);
  expect(shown).not.toContain("API key");
  expect(commandBlock().style.display).toBe("none");
  expect(results().textContent).toBe("");
  expect(results().childElementCount).toBe(0);
  expect(manualAdapter().value).toBe(selected);
  expectChoiceAvailable();
  expect(apiKeyCount()).toBe(keys);
  expectNoRequests();
}

const F6_CASES: Array<[string, string]> = [
  ["empty", ""],
  ["spaces", "   \n\t "],
  ["not json", "not json"],
  ["array", "[]"],
  ["null", "null"],
  ["number", "42"],
  ["JSON string", JSON.stringify(finding())],
  ["confidence 1.5", finding({ confidence: 1.5 })],
  ["confidence -0.1", finding({ confidence: -0.1 })],
  ["confidence '0.9'", finding({ confidence: "0.9" })],
  ["confidence missing", finding({}, ["confidence"])],
  ["vendor ''", finding({ vendor: "" })],
  ["vendor spaces", finding({ vendor: "   " })],
  ["vendor 201 characters", finding({ vendor: "v".repeat(201) })],
  ["vendor a number", finding({ vendor: 7 })],
  ["model missing", finding({}, ["model"])],
  ["model 201 characters", finding({ model: "m".repeat(201) })],
  ["firmware ''", finding({ firmware: "" })],
  ["firmware 65 characters", finding({ firmware: "f".repeat(65) })],
  ["firmware a number", finding({ firmware: 5 })],
  ["mappedAdapterType missing", finding({}, ["mappedAdapterType"])],
  ["mappedAdapterType 'OctoPrint'", finding({ mappedAdapterType: "OctoPrint" })],
  ["an error key", finding({ error: "timeout" })],
];

const SCENARIOS: Record<string, () => void> = {
  "F2 octoprint": () => {
    boot();
    paste(finding());
    expect(manualAdapter().value).toBe("octoprint");
    expect(commandBlock().style.display).toBe("none");
    expect(message().style.display).toBe("none");
    const text = results().textContent!;
    for (const part of ["Prusa", "MK4", "5.1.2", "0.92"]) expect(text).toContain(part);
    manualButton().click();
    expectCommand("octoprint");
    expectNoRequests();
  },
  "F2 sila without firmware": () => {
    for (const json of [
      finding({ vendor: "Tecan", model: "Fluent", mappedAdapterType: "sila", confidence: 0.7 }, ["firmware"]),
      finding({ vendor: "Tecan", model: "Fluent", mappedAdapterType: "sila", confidence: 0.7, firmware: null }),
    ]) {
      boot();
      paste(json);
      expect(manualAdapter().value).toBe("sila");
      expect(commandBlock().style.display).toBe("none");
      expect(results().textContent).toContain("Firmware: not given");
      expect(results().textContent).toContain("Tecan");
    }
    expectNoRequests();
  },
  "F2 limits as the route schema": () => {
    boot();
    paste(finding({
      vendor: "  " + "v".repeat(200) + "  ",
      model: "m".repeat(200),
      firmware: " " + "f".repeat(64) + " ",
      confidence: 0,
      extra: "ignored",
    }));
    expect(message().style.display).toBe("none");
    expect(manualAdapter().value).toBe("octoprint");
    expect(results().textContent).toContain("Vendor: " + "v".repeat(200));
    expect(results().textContent).toContain("Firmware: " + "f".repeat(64));
    paste(finding({ confidence: 1, mappedAdapterType: "sila" }));
    expect(message().style.display).toBe("none");
    expect(manualAdapter().value).toBe("sila");
    expectNoRequests();
  },
  "F3 missing_credentials": () => {
    boot();
    expectRefused('{"error":"missing_credentials"}');
  },
  "F4 timeout": () => {
    boot();
    expectRefused('{"error":"timeout"}');
  },
  "F5 adapters": () => {
    for (const adapter of ["hamilton", "mock", "modbus", "opentrons", "generic-http"]) {
      boot();
      expectRefused(finding({ mappedAdapterType: adapter }));
      expect(manualAdapter().value).toBe("");
    }
  },
  "F6 malformed findings": () => {
    for (const [, text] of F6_CASES) {
      boot();
      expectRefused(text);
    }
  },
  "F7 a refusal or new finding hides an earlier command": () => {
    boot();
    chooseAdapter("hamilton");
    expectCommand("hamilton");
    expectRefused("not json");
    expect(manualAdapter().value).toBe("hamilton");

    boot();
    chooseAdapter("sila");
    expectCommand("sila");
    expectRefused('{"error":"timeout"}');
    expect(manualAdapter().value).toBe("sila");

    boot();
    chooseAdapter("opentrons");
    expectCommand("opentrons");
    paste(finding({ mappedAdapterType: "sila" }));
    expect(commandBlock().style.display).toBe("none");
    expect(manualAdapter().value).toBe("sila");
    expectNoRequests();
  },
};

beforeEach(() => {
  fetchMock.mockClear();
  xhrMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("XMLHttpRequest", xhrMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("/install.html identifies the machine from the operator's agent or by hand", () => {
  it("F1: has no identify, text or photo controls and a labelled finding box", () => {
    boot();
    expect(document.getElementById("device-text")).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(document.getElementById("identify-btn")).toBeNull();
    for (const source of [SCRIPT, HTML]) {
      expect(source).not.toContain("identify-device");
      expect(source).not.toContain("photoBase64");
    }
    const box = findingBox();
    expect(box.tagName).toBe("TEXTAREA");
    const labels = Array.from(box.labels!);
    expect(labels.length).toBeGreaterThan(0);
    expect(labels[0].textContent!.trim()).not.toBe("");
    const resolver = document.querySelector(".resolver")!.textContent!;
    expect(resolver).toContain(
      "one JSON object with the fields vendor, model, firmware (optional), mappedAdapterType and confidence",
    );
    expect(checkButton().type).toBe("button");
    expect(checkButton().textContent).toBe("Check the finding");
    expect(commandBlock().style.display).toBe("none");
    expectNoRequests();
  });

  it("F2: a valid octoprint finding selects octoprint and waits for 'Use this adapter'", SCENARIOS["F2 octoprint"]);
  it("F2: a sila finding without firmware shows 'Firmware: not given'", SCENARIOS["F2 sila without firmware"]);
  it("F2: accepts the route schema's limits after trimming", SCENARIOS["F2 limits as the route schema"]);
  it("F3: an agent's missing_credentials error is refused for correction by hand", SCENARIOS["F3 missing_credentials"]);
  it("F4: an agent's timeout error is refused for correction by hand", SCENARIOS["F4 timeout"]);
  it("F5: adapters the page or the route does not take from a finding are refused", SCENARIOS["F5 adapters"]);

  it.each(F6_CASES)("F6: refuses %s", (_name, text) => {
    boot();
    expectRefused(text);
  });

  it("F7: a refusal or a new finding hides an earlier command", SCENARIOS["F7 a refusal or new finding hides an earlier command"]);

  it("F8: finding data shows as text, never as markup", () => {
    boot();
    const vendor = "<img src=x onerror=alert(1)>";
    paste(finding({ vendor }));
    expect(results().textContent).toContain("Vendor: " + vendor);
    expect(document.querySelector("img")).toBeNull();
    expectNoRequests();
  });

  it.each(Object.keys(SCENARIOS))("F9: %s makes no request", (name) => {
    SCENARIOS[name]();
    expect(fetchMock.mock.calls).toEqual([]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/"))).toBe(false);
    expect(xhrMock).not.toHaveBeenCalled();
  });
});
