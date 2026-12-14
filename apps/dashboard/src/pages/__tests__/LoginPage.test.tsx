// @vitest-environment jsdom
import React, { act } from "react";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { LoginPage } from "../LoginPage.js";
import { adoptApiKey, useAuthStore } from "../../stores/auth-store.js";

const wallet = vi.hoisted(() => ({
  address: "0xAbCd12345678901234567890123456789012345678" as `0x${string}`,
  isConnected: false,
  signMessageAsync: vi.fn(async () => "signed"),
}));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: wallet.address, isConnected: wallet.isConnected, chainId: 1 }),
  useSignMessage: () => ({ signMessageAsync: wallet.signMessageAsync }),
  useConnect: () => ({ connectors: [], connect: vi.fn() }),
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useConnectionEffect: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const originalLogin = useAuthStore.getState().login;
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const fromHere = (path: string) => resolve(dirname(fileURLToPath(import.meta.url)), path);
const read = (path: string) => readFileSync(fromHere(path), "utf8");
const rejected = "Invalid API key. Check your key and try again.";
let root: Root | null;
let container: HTMLDivElement;
let login: Mock<[string], Promise<boolean>>;

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  window.history.replaceState(null, "", "/");
  wallet.isConnected = false;
  localStorage.clear();
  sessionStorage.clear();
  adoptApiKey(null);
  login = vi.fn(async (_key: string): Promise<boolean> => true);
  useAuthStore.setState({ login, address: null, sessionToken: null, isVerifying: false, error: null, authNotice: null });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "session_required" }), { status: 401 })));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  adoptApiKey(null);
  useAuthStore.setState({ login: originalLogin, address: null, sessionToken: null, isVerifying: false, error: null, authNotice: null });
  window.history.replaceState(null, "", "/");
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = async () => { await act(async () => { root!.render(<LoginPage />); }); };
const get = <T extends Element = HTMLElement,>(selector: string) => {
  const found = container.querySelector<T>(selector);
  expect(found, selector).not.toBeNull();
  return found!;
};
const input = () => get<HTMLInputElement>("#api-key");
const button = () => get<HTMLButtonElement>("button.login-btn.login-btn-do");
const children = (element: Element) => [...element.children].map((child) => `${child.tagName.toLowerCase()}.${child.className}`);
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => { get("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

function frame(mirror = false) {
  expect(children(container)).toEqual(["div.login-page"]);
  expect(children(get("div.login-page"))).toEqual(["header.login-top", "main.login-main"]);
  const header = get("header.login-top");
  expect(children(header)).toEqual(["a.login-brand"]);
  const brand = get("a.login-brand");
  expect(brand.getAttribute("href")).toBe("/");
  expect(brand.textContent).toBe("PCC.");
  expect(children(brand)).toEqual(["i."]);
  expect(brand.querySelector("i")!.textContent).toBe(".");
  expect([...brand.childNodes].map((node) => node.nodeType === Node.TEXT_NODE ? node.textContent : node.nodeName)).toEqual(["PCC", "I"]);
  expect(container.querySelectorAll("main")).toHaveLength(1);
  expect(children(get("main.login-main"))).toEqual([mirror ? "div.login-side login-mirror" : "div.login-side", "div.login-col"]);
  expect(children(get("div.login-col"))).toEqual(["div.login-box"]);
}

function arrow(element: Element) {
  const last = element.lastElementChild;
  expect(last?.tagName).toBe("SPAN");
  expect(last?.className).toBe("login-arr");
  expect(last?.getAttribute("aria-hidden")).toBe("true");
  expect(last?.textContent).toBe("");
}

async function toggle(fold: HTMLDetailsElement, open: boolean) {
  let fired = false;
  const observe = () => { fired = true; };
  fold.addEventListener("toggle", observe);
  try {
    await act(async () => {
      fold.open = open;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!fired) fold.dispatchEvent(new Event("toggle"));
    });
  } finally {
    fold.removeEventListener("toggle", observe);
  }
}

const copyButtons = () => [...container.querySelectorAll<HTMLButtonElement>("button.login-copy-btn")];
const copyLines = () => [...container.querySelectorAll(".login-copy > code.login-code")].map((code) => code.textContent);
const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, value });
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); };
async function remount(path: string) {
  await act(async () => { root!.unmount(); });
  window.history.replaceState(null, "", path);
  root = createRoot(container);
  await mount();
}

function missingFrame() {
  frame(true);
  expect(container.querySelectorAll(".login-stage, canvas, .login-title, .login-doors, details, form, #api-key, .login-wallet")).toHaveLength(0);
}

function mirrorPicture() {
  const side = get("div.login-side.login-mirror");
  expect(children(side)).toEqual(["img.login-mirror-img"]);
  const image = get("img.login-mirror-img");
  expect(image.getAttribute("src")).toBe("/login/mirror.svg");
  expect(image.getAttribute("width")).toBe("512");
  expect(image.getAttribute("height")).toBe("452");
  const alt = "A person looks into a mirror. The mirror shows a cave man.";
  expect(image.getAttribute("alt")).toBe(alt);
  const path = fromHere("../../../public/login/mirror.svg");
  expect(existsSync(path)).toBe(true);
  expect([...readFileSync(path, "utf8").matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1])).toEqual([alt]);
}

function lostColumn() {
  expect(children(get("div.login-box"))).toEqual(["p.login-label", "h1.login-lost-code", "p.login-lost-title", "a.login-btn login-btn-do login-lost-back"]);
  expect(get("p.login-label").textContent).toBe("Error");
  const heading = get("h1.login-lost-code");
  expect(heading.childNodes).toHaveLength(3);
  expect(heading.childNodes[0].nodeType).toBe(Node.TEXT_NODE);
  expect(heading.childNodes[0].textContent).toBe("4");
  expect(heading.childNodes[1].nodeName).toBe("I");
  expect(heading.childNodes[1].textContent).toBe("0");
  expect(heading.childNodes[2].nodeType).toBe(Node.TEXT_NODE);
  expect(heading.childNodes[2].textContent).toBe("4");
  expect(get("p.login-lost-title").textContent).toBe("Page not found.");
  const back = get("a.login-btn.login-btn-do.login-lost-back");
  expect(back.getAttribute("href")).toBe("/login#agent");
  expect(back.textContent).toBe("connect agent");
  arrow(back);
  expect(container.querySelectorAll("h1")).toHaveLength(1);
}

describe("login page", () => {
  it("1 has the frame", async () => {
    await mount();
    frame();
  });

  it("2 has the name", async () => {
    await mount();
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    const title = get(".login-side h1.login-title");
    expect(title.textContent).toBe("Physical Capability Cloud");
    expect(title.querySelectorAll("span.login-y")).toHaveLength(1);
    expect(title.querySelector("span.login-y")!.textContent).toBe("Capability");
  });

  it("3 has the animation's stage", async () => {
    await mount();
    const side = get("div.login-side");
    expect(children(side)).toEqual(["div.login-stage", "h1.login-title"]);
    const stage = get("div.login-stage");
    expect(stage.getAttribute("aria-hidden")).toBe("true");
    expect(children(stage)).toEqual(["style.", "div.hsk-wrap"]);
    const wrap = stage.querySelector<HTMLDivElement>("div.hsk-wrap")!;
    expect(wrap.querySelectorAll("canvas")).toHaveLength(1);
    expect(stage.querySelector("span.hsk-idx")!.textContent).toBe("01 / 09");
    expect(wrap.style.display).toBe("none");
    expect(get("h1.login-title").textContent).toBe("Physical Capability Cloud");
    expect(get("div.login-doors").children).toHaveLength(2);
    expect(side.querySelectorAll("img, a, button, input, select, textarea, [tabindex]")).toHaveLength(0);
    for (const element of container.querySelectorAll("canvas, svg, style, [style]")) expect(stage.contains(element)).toBe(true);
  });

  it("4 has the column", async () => {
    await mount();
    expect(children(get("div.login-box"))).toEqual(["p.login-label", "div.login-doors", "details.login-quiet"]);
    expect(get("p.login-label").textContent).toBe("Console");
  });

  it("5 offers two doors", async () => {
    await mount();
    const doors = get("div.login-doors");
    expect(children(doors)).toEqual(["details.login-door", "a.login-door-btn login-door-alt"]);
    expect(doors.firstElementChild?.id).toBe("agent");
    expect(get<HTMLDetailsElement>("details#agent").open).toBe(false);
    expect(get<HTMLDetailsElement>("details.login-quiet").open).toBe(false);
  });

  it("6 names the agent door", async () => {
    await mount();
    const summary = get("details#agent > summary.login-door-btn.login-door-do");
    expect(get("details#agent").firstElementChild).toBe(summary);
    expect(children(summary)).toEqual(["span.login-door-text", "span.login-arr"]);
    const text = summary.firstElementChild!;
    expect(children(text)).toEqual(["span.login-door-name", "span.login-door-note"]);
    expect(text.children[0].textContent).toBe("connect agent");
    expect(text.children[1].textContent).toBe("(I didnt send my agent the link in the first place, oops)");
    arrow(summary);
  });

  it("7 links the second door", async () => {
    await mount();
    const door = get("a.login-door-btn.login-door-alt");
    expect(door.getAttribute("href")).toBe("/signup");
    expect(door.hasAttribute("target")).toBe(false);
    expect(children(door)).toEqual(["span.login-door-text", "span.login-arr"]);
    expect(children(door.firstElementChild!)).toEqual(["span.login-door-name"]);
    expect(door.querySelector("span.login-door-name")!.textContent).toBe("no agent");
    expect(door.querySelectorAll(".login-door-note")).toHaveLength(0);
    arrow(door);
  });

  it("8 orders the agent fold", async () => {
    await mount();
    const fold = get("details#agent");
    expect(children(fold)).toEqual(["summary.login-door-btn login-door-do", "div.login-agent"]);
    const agent = get("div.login-agent");
    expect(fold.lastElementChild).toBe(agent);
    expect(children(agent)).toEqual(["p.login-paused", "p.login-step", "div.login-copy", "p.login-step", "div.login-copy", "div.login-copy", "p.login-help"]);
    expect([...agent.querySelectorAll("p.login-step")].map((step) => step.textContent)).toEqual(["Hand this line to your agent", "Or set up its tools yourself"]);
  });

  it("9 states the current pause", async () => {
    await mount();
    const paused = get("p.login-paused");
    expect(children(paused)).toEqual(["span.login-tag", "span."]);
    expect(paused.children[0].textContent).toBe("Paused");
    expect(paused.children[1].textContent).toBe("Creating API keys is paused. Your agent gets the same answer when it asks.");
    const service = read("../../../../../packages/gateway/src/services/feature-switches.ts");
    const label = service.match(/\bkey_minting\s*:\s*"([^"\r\n]+)"/);
    expect(label).not.toBeNull();
    expect(service).toContain("${labels[name]} is paused.");
    expect(paused.children[1].textContent?.startsWith(`${label![1]} is paused.`)).toBe(true);
  });

  it("10 gives the agent line", async () => {
    await mount();
    const row = get(".login-agent > div.login-copy");
    expect(children(row)).toEqual(["code.login-code", "button.login-copy-btn"]);
    expect(row.querySelectorAll(".login-copy-for")).toHaveLength(0);
    const line = row.querySelector("code.login-code")!.textContent;
    expect(line).toBe("Read https://capability.network/llms.txt and follow its self-onboarding steps.");
    const path = fromHere("../../../public/llms.txt");
    expect(existsSync(path)).toBe(true);
    const guide = readFileSync(path, "utf8");
    expect(guide).toContain("## Self-onboarding");
    expect(guide).toContain("POST /api/auth/provision");
    const origin = guide.match(/Live gateway: (https?:\/\/[A-Za-z0-9.:-]+)/);
    expect(origin).not.toBeNull();
    expect(line).toBe(`Read ${origin![1]}/llms.txt and follow its self-onboarding steps.`);
  });

  it("11 gives the tool lines", async () => {
    await mount();
    const rows = [...container.querySelectorAll(".login-agent > div.login-copy")];
    expect(rows).toHaveLength(3);
    for (const row of rows.slice(1)) expect(children(row)).toEqual(["span.login-copy-for", "code.login-code", "button.login-copy-btn"]);
    expect(rows[1].querySelector("span.login-copy-for")!.textContent).toBe("Claude Code");
    expect(rows[1].querySelector("code.login-code")!.textContent).toBe("claude mcp add --transport http pcc https://capability.network/mcp");
    expect(rows[2].querySelector("span.login-copy-for")!.textContent).toBe("Any MCP client");
    expect(rows[2].querySelector("code.login-code")!.textContent).toBe("https://capability.network/mcp");
    const card = JSON.parse(read("../../../public/.well-known/mcp.json"));
    expect(card.transport).toBe("streamable-http");
    expect(card.url).toBe(rows[2].querySelector("code.login-code")!.textContent);
    expect(rows[1].querySelector("code.login-code")!.textContent?.endsWith(` ${card.url}`)).toBe(true);
  });

  it("12 leaves keys to the agent", async () => {
    await mount();
    expect(get(".login-agent > p.login-help").textContent).toBe("Your agent asks for its own key: POST /api/auth/provision. No key is shown on this page.");
    const fold = get("details#agent");
    expect(fold.querySelectorAll("input, textarea, select, form")).toHaveLength(0);
    expect(fold.textContent).not.toContain("pcc_");
    expect(read("../LoginPage.tsx")).not.toContain("/api/auth/keys");
  });

  it("13 copies one row at a time", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    setClipboard({ writeText });
    await mount();
    const buttons = copyButtons();
    expect(buttons).toHaveLength(3);
    for (const control of buttons) {
      expect(control.getAttribute("type")).toBe("button");
      expect(control.getAttribute("aria-live")).toBe("polite");
      expect(control.textContent).toBe("Copy");
    }
    await click(buttons[0]);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenNthCalledWith(1, copyLines()[0]);
    expect(buttons.map((control) => control.textContent)).toEqual(["Copied", "Copy", "Copy"]);
    await click(buttons[2]);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenNthCalledWith(2, copyLines()[2]);
    expect(buttons.map((control) => control.textContent)).toEqual(["Copy", "Copy", "Copied"]);
  });

  it("14 tolerates unavailable copying", async () => {
    Reflect.deleteProperty(navigator, "clipboard");
    await mount();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      expect(navigator.clipboard).toBeUndefined();
      await expect(click(copyButtons()[0])).resolves.toBeUndefined();
      expect(copyButtons().map((control) => control.textContent)).toEqual(["Copy", "Copy", "Copy"]);
      const writeText = vi.fn(async () => { throw new Error("Copy refused"); });
      setClipboard({ writeText });
      await expect(click(copyButtons()[2])).resolves.toBeUndefined();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(copyButtons().map((control) => control.textContent)).toEqual(["Copy", "Copy", "Copy"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("15 opens the agent hash", async () => {
    window.history.replaceState(null, "", "/login#agent");
    await mount();
    expect(get<HTMLDetailsElement>("details#agent").open).toBe(true);
    expect(get<HTMLDetailsElement>("details.login-quiet").open).toBe(false);
  });

  it("16 keeps visitor fold choices", async () => {
    await mount();
    const agent = get<HTMLDetailsElement>("details#agent");
    const quiet = get<HTMLDetailsElement>("details.login-quiet");
    await toggle(agent, true);
    await type("a");
    expect(agent.open).toBe(true);
    expect(quiet.open).toBe(false);
    await toggle(agent, false);
    await type("ab");
    expect(agent.open).toBe(false);
    expect(quiet.open).toBe(false);
  });

  it("17 offers the quiet sign in", async () => {
    await mount();
    const quiet = get("details.login-quiet");
    expect(children(quiet)).toEqual(["summary.login-quiet-line", "div.login-signin"]);
    expect(quiet.children[0].textContent).toBe("Have a key or wallet? Sign in");
    expect(children(get("div.login-signin"))).toEqual(["p.login-lead", "form.login-form", "div.login-wallet"]);
    expect(get("p.login-lead").textContent).toBe("Sign in with your wallet or an API key to continue.");
  });

  it("18 focuses after opening", async () => {
    await mount();
    expect(document.activeElement).not.toBe(input());
    expect(input().hasAttribute("autofocus")).toBe(false);
    await toggle(get<HTMLDetailsElement>("details.login-quiet"), true);
    expect(document.activeElement).toBe(input());
  });

  it("19 prepares the field", async () => {
    await mount();
    const label = get("label.login-field-label");
    expect(label.getAttribute("for")).toBe("api-key");
    expect(label.textContent).toBe("API Key");
    expect(input().className).toBe("login-input");
    expect(input().type).toBe("password");
    expect(input().getAttribute("placeholder")).toBe("pcc_...");
    expect(input().value).toBe("");
    expect(input().disabled).toBe(false);
    expect(button().closest("form")).toBe(get("form.login-form"));
    expect(button().getAttribute("type")).toBe("submit");
    expect(button().textContent?.trim()).toBe("Connect");
    expect(button().disabled).toBe(true);
    arrow(button());
    expect(container.querySelectorAll(".login-spin")).toHaveLength(0);
    expect(get("form p.login-help").textContent).toBe("API keys are provisioned via the gateway API.");
    expect(container.querySelectorAll('[role="alert"], [role="status"]')).toHaveLength(0);
  });

  it("20 leaves document sheets alone", async () => {
    const counts = [document.head.querySelectorAll("link").length, document.head.querySelectorAll("style").length];
    await mount();
    expect(container.querySelectorAll("link")).toHaveLength(0);
    const sheets = container.querySelectorAll("style");
    expect(sheets).toHaveLength(1);
    expect(sheets[0].parentElement).toBe(get("div.login-stage"));
    expect(sheets[0].textContent?.toLowerCase()).not.toMatch(/@import|url\(|http/);
    expect([document.head.querySelectorAll("link").length, document.head.querySelectorAll("style").length]).toEqual(counts);
    await act(async () => { root!.unmount(); });
    root = null;
    expect([document.head.querySelectorAll("link").length, document.head.querySelectorAll("style").length]).toEqual(counts);
  });

  it("21 offers wallet connection", async () => {
    await mount();
    expect(container.querySelectorAll(".login-wallet > div > button")).toHaveLength(1);
    expect(get(".login-wallet > div > button").textContent?.trim()).toBe("Connect Wallet");
  });

  it("22 offers wallet sign in", async () => {
    wallet.isConnected = true;
    await mount();
    expect(container.querySelectorAll(".login-wallet > div > button")).toHaveLength(1);
    expect(get(".login-wallet > div > button").textContent?.trim()).toBe("Sign In");
  });

  it("23 shows one notice", async () => {
    const notice = "Please sign in again to continue.";
    useAuthStore.setState({ authNotice: notice });
    for (const connected of [false, true]) {
      wallet.isConnected = connected;
      await mount();
      expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
      const displayed = get('.login-wallet > p.login-notice[role="status"]');
      expect(displayed.textContent).toBe(notice);
      expect([...container.querySelectorAll("*")].filter((element) => element.textContent === notice)).toEqual([displayed]);
    }
  });

  it("24 opens for notices", async () => {
    useAuthStore.setState({ authNotice: "Please sign in again." });
    await mount();
    expect(get<HTMLDetailsElement>("details.login-quiet").open).toBe(true);
    expect(get<HTMLDetailsElement>("details#agent").open).toBe(false);
    await act(async () => { useAuthStore.setState({ authNotice: null }); });
    await remount("/");
    expect(get<HTMLDetailsElement>("details.login-quiet").open).toBe(false);
    await act(async () => { useAuthStore.setState({ authNotice: "Please reconnect." }); });
    expect(get<HTMLDetailsElement>("details.login-quiet").open).toBe(true);
    expect(get<HTMLDetailsElement>("details#agent").open).toBe(false);
  });

  it("25 submits the trimmed key", async () => {
    await mount();
    await type("  pcc_x  ");
    expect(button().disabled).toBe(false);
    await submit();
    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith("pcc_x");
  });

  it("26 waits for the result", async () => {
    let finish!: (accepted: boolean) => void;
    login.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    await mount();
    await type("abc");
    await submit();
    try {
      expect(input().disabled).toBe(true);
      expect(button().disabled).toBe(true);
      expect(button().textContent?.trim()).toBe("Validating...");
      expect(button().querySelectorAll('span.login-spin[aria-hidden="true"]')).toHaveLength(1);
      expect(button().querySelectorAll(".login-arr")).toHaveLength(0);
    } finally {
      await act(async () => { finish(true); });
    }
  });

  it("27 explains a refusal", async () => {
    login.mockResolvedValue(false);
    await mount();
    await type("abc");
    await submit();
    const form = get("form.login-form");
    expect(form.querySelectorAll('p.login-error[role="alert"]')).toHaveLength(1);
    const alert = get('p.login-error[role="alert"]');
    expect(alert.textContent).toBe(rejected);
    expect(alert.previousElementSibling).toBe(get("div.login-field"));
    expect(alert.nextElementSibling).toBe(button());
    expect(input().disabled).toBe(false);
    expect(button().disabled).toBe(false);
    expect(button().textContent?.trim()).toBe("Connect");
  });

  it("28 clears a refusal on entry", async () => {
    login.mockResolvedValue(false);
    await mount();
    await type("abc");
    await submit();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    await type("abcd");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("29 accepts a key", async () => {
    login.mockResolvedValue(true);
    await mount();
    await type("abc");
    await submit();
    expect(login).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(input().disabled).toBe(false);
    expect(button().disabled).toBe(false);
    expect(button().textContent?.trim()).toBe("Connect");
  });

  it("30 ignores empty entries", async () => {
    await mount();
    expect(button().disabled).toBe(true);
    await submit();
    expect(login).not.toHaveBeenCalled();
    await type("   ");
    expect(button().disabled).toBe(true);
    await submit();
    expect(login).not.toHaveBeenCalled();
  });

  it("31 reaches the wallet button", async () => {
    const sheet = read("../LoginPage.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...sheet.matchAll(/(?:^|[{}])([^{}]+)\{/g)]
      .flatMap((match) => match[1].split(",").map((selector) => selector.trim()))
      .filter((selector) => selector.includes(".login-wallet") && /^button(?![a-z0-9_-])/i.test(selector.split(/\s+/).at(-1)!));
    expect(selectors).toEqual([".login-page .login-wallet > div > button", ".login-page .login-wallet > div > button:hover", ".login-page .login-wallet > div > button[disabled]"]);
    await mount();
    const walletButton = get(".login-wallet > div > button");
    expect(walletButton.textContent?.trim()).toBe("Connect Wallet");
    for (const selector of selectors) {
      const matched = container.querySelectorAll(selector.replace(/(?::hover|\[disabled\])$/, ""));
      expect(matched).toHaveLength(1);
      expect(matched[0]).toBe(walletButton);
    }
  });

  it("32 has the missing page frame", async () => {
    window.history.replaceState(null, "", "/signup");
    await mount();
    missingFrame();
  });

  it("33 shows the mirror", async () => {
    window.history.replaceState(null, "", "/signup");
    await mount();
    mirrorPicture();
  });

  it("34 offers a way back", async () => {
    window.history.replaceState(null, "", "/signup");
    await mount();
    lostColumn();
  });

  it("35 follows the path rule", async () => {
    window.history.replaceState(null, "", "/signup/");
    await mount();
    missingFrame();
    mirrorPicture();
    lostColumn();
    for (const path of ["/signup/x", "/signups", "/Signup", "/login", "/"]) {
      await remount(path);
      frame();
      expect(get("h1.login-title").textContent).toBe("Physical Capability Cloud");
      expect(get(".login-doors").children).toHaveLength(2);
      expect(container.querySelectorAll(".login-lost-code, .login-mirror-img")).toHaveLength(0);
    }
  });

  it("36 names each copy action", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    setClipboard({ writeText });
    window.history.replaceState(null, "", "/login#agent");
    await mount();
    expect(get<HTMLDetailsElement>("details#agent").open).toBe(true);
    const buttons = copyButtons();
    const name = (control: HTMLButtonElement) => control.getAttribute("aria-label") ?? control.textContent ?? "";
    const initial = buttons.map(name);
    const phrases = ["the line for your agent", "the Claude Code command", "the MCP address"];
    expect(initial).toEqual(["Copy the line for your agent", "Copy the Claude Code command", "Copy the MCP address"]);
    expect(new Set(initial).size).toBe(buttons.length);
    for (const control of buttons) expect(name(control).startsWith(control.textContent + " ")).toBe(true);
    for (const [index, control] of buttons.entries()) {
      await click(control);
      for (const [otherIndex, other] of buttons.entries()) {
        expect(other.textContent).toBe(otherIndex === index ? "Copied" : "Copy");
        expect(name(other)).toBe(otherIndex === index ? "Copied " + phrases[index] : initial[otherIndex]);
      }
    }
  });
});
