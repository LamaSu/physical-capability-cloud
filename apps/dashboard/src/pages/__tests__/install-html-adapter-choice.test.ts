// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PUBLIC = resolve(__dirname, "../../../public");
const HTML = readFileSync(join(PUBLIC, "install.html"), "utf8");
const BODY = HTML.slice(HTML.indexOf("<body>") + "<body>".length, HTML.indexOf("<script>"));
const SCRIPT = HTML.slice(HTML.indexOf("<script>") + "<script>".length, HTML.indexOf("</script>"));

const fetchMock = vi.fn(async (_url: string, _options?: RequestInit): Promise<Pick<Response, "ok" | "status" | "json">> => ({
  ok: true,
  status: 200,
  json: async () => ({ candidates: [] }),
}));

function boot(script = SCRIPT) {
  document.body.innerHTML = BODY;
  new Function(script)();
  document.getElementById("cmd-block")!.scrollIntoView = vi.fn();
}

function manualAdapter() {
  return document.getElementById("manual-adapter") as HTMLSelectElement;
}

function manualButton() {
  return document.getElementById("manual-adapter-use") as HTMLButtonElement;
}

function chooseAdapter(adapter: string) {
  manualAdapter().value = adapter;
  manualButton().click();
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
  expect(document.getElementById("cmd-block")!.style.display).toBe("");
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ candidates: [] }) });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("/install.html adapter choice and confirmation", () => {
  it("C1: starts with a labeled, available adapter choice and a hidden command", () => {
    boot();
    const select = manualAdapter();
    const labels = Array.from(select.labels!);
    const resolver = document.querySelector(".resolver")!;
    const results = document.getElementById("results")!;
    const command = document.getElementById("cmd-block")!;

    expect(labels).toHaveLength(1);
    expect(labels[0].htmlFor).toBe("manual-adapter");
    expect(labels[0].textContent!.trim()).not.toBe("");
    expect(Array.from(select.options, (option) => option.value))
      .toEqual(["", "hamilton", "opentrons", "octoprint", "sila", "mock"]);
    expect(select.options[0].textContent).toBe("Choose an adapter");
    expect(manualButton().type).toBe("button");
    expect(manualButton().textContent).toBe("Use this adapter");
    for (const element of [labels[0], select, manualButton()]) {
      expect(resolver.contains(element)).toBe(true);
      expect(results.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(element.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    }
    expectChoiceAvailable();
    expect(command.style.display).toBe("none");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("C2: confirms octoprint without identifying the device", () => {
    boot();
    chooseAdapter("octoprint");

    expectCommand("octoprint");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("C4: refuses an empty choice without identifying the device", () => {
    boot();
    manualButton().click();

    expect(document.getElementById("resolver-err")!.textContent).toBe("Choose an adapter first.");
    expect(document.getElementById("resolver-err")!.style.display).toBe("");
    expect(document.getElementById("cmd-block")!.style.display).toBe("none");
    expect(fetchMock).not.toHaveBeenCalled();

    chooseAdapter("mock");
    expectCommand("mock");
    expect(document.getElementById("resolver-err")!.style.display).toBe("none");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("C6: refuses an injected unknown option and hides an earlier command", () => {
    boot();
    chooseAdapter("hamilton");
    expectCommand("hamilton");
    const option = document.createElement("option");
    option.value = "other";
    option.textContent = "Other";
    manualAdapter().appendChild(option);
    chooseAdapter("other");

    expect(document.getElementById("resolver-err")!.textContent).toBe("Choose an adapter first.");
    expect(document.getElementById("resolver-err")!.style.display).toBe("");
    expect(document.getElementById("cmd-block")!.style.display).toBe("none");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
