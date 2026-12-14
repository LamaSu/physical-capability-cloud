// @vitest-environment jsdom

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const wallet = vi.hoisted(() => ({
  address: "0xAbCd12345678901234567890123456789012345678" as `0x${string}`,
  isConnected: true,
  signMessageAsync: vi.fn(async () => "signed"),
  onDisconnect: undefined as (() => void) | undefined,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({ address: wallet.address, isConnected: wallet.isConnected, chainId: 1 }),
  useSignMessage: () => ({ signMessageAsync: wallet.signMessageAsync }),
  useConnect: () => ({ connectors: [], connect: vi.fn() }),
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useConnectionEffect: ({ onDisconnect }: { onDisconnect: () => void }) => { wallet.onDisconnect = onDisconnect; },
}));
vi.mock("@pcc/ui", () => ({
  AppShell: ({ children, topBar }: { children: ReactNode; topBar?: ReactNode }) => <div>{topBar}{children}</div>,
  GlassPanel: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => <div onClick={onClick}>{children}</div>,
  Sidebar: () => null,
  TopBar: ({ actions }: { actions: ReactNode }) => <header>{actions}</header>,
  StatusBar: () => null,
  ParticleBackground: () => null,
  GlowBadge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  UtilizationGauge: () => null,
  EarningsChart: () => null,
  CertificationBadge: () => null,
  MaintenanceTimelineItem: () => null,
  AmountDisplay: () => null,
}));
vi.mock("../../components/nav-config.js", () => ({ navGroups: [] }));
vi.mock("../../providers/WalletProvider.js", () => ({ WalletProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../lib/telemetry.js", () => ({
  Sentry: { ErrorBoundary: ({ children }: { children: ReactNode }) => children },
  trackPageView: vi.fn(),
}));
vi.mock("../../components/ErrorBoundary.js", () => ({ ErrorBoundary: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../hooks/use-page-tracking.js", () => ({ usePageTracking: vi.fn() }));
vi.mock("../../SpatialApp.js", () => ({ SpatialApp: () => null }));
vi.mock("../../components/PageTransition.js", () => ({ PageTransition: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../components/NotificationToasts.js", () => ({ NotificationToasts: () => null }));
vi.mock("../../components/OnboardingTour.js", () => ({ OnboardingTour: () => null, TourRestartButton: () => null }));
vi.mock("../../components/ModeToggle.js", () => ({ ModeToggle: () => null }));
vi.mock("../../components/AgentLandingHero.js", () => ({ AgentLandingHero: () => null }));
vi.mock("../../components/inbox/InboxPanel.js", () => ({ InboxPanel: () => null }));
vi.mock("../LandingPage.js", () => ({ LandingPage: () => <div>Landing content</div> }));

import { App } from "../../App.js";
import { gatewayUrl } from "../../lib/gateway-base.js";
import { hasStoredApiKey } from "../../lib/authorized-fetch.js";
import { specCatalogAsset, SPEC_CATALOG_ASSET } from "../../lib/spec-catalog-asset.js";
import {
  isPublicSpecPath, MEDIA_TYPES, pinnedSpecLink, SPEC_CATALOG_PATH,
  SPEC_CATALOG_SCHEMA, SPEC_CATALOG_SOURCES_PATH, SPEC_REPO_BLOB,
  type SpecCatalog, type SpecCatalogRecord,
} from "../../lib/spec-catalog.js";
import { adoptApiKey, useAuthStore } from "../../stores/auth-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useOperatorStore } from "../../stores/operator-store.js";
import { SpecIndexPage } from "../SpecIndexPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DASHBOARD_ROOT = resolve(__dirname, "../../..");
const catalogBytes = readFileSync(resolve(DASHBOARD_ROOT, "../..", SPEC_CATALOG_PATH));
const catalog = JSON.parse(catalogBytes.toString("utf8")) as SpecCatalog;
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const NOTICE = "The served version is unknown right now, so the files are listed without links. Each sha256 still identifies the exact bytes.";
const INTRO = "This index lists the published specification files of the protocol, as the catalog records them at the version this site serves. Reading it needs no account.";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const A: SpecCatalogRecord = {
  id: "fixture-a", title: "Fixture A", kind: "document", path: "docs/rfcs/fixture-a.md",
  mediaType: "text/markdown", bytes: 123, sha256: "sha256:f8e576cf9a30fea286e2c33630d65c592a6a7943821ef5d3aea04fe234814642", version: "v1",
  documentStatus: "draft", implementationStatus: "deployed", testEvidence: "passed",
  dependsOn: "unknown", review: "reviewed", disclosure: "public", incomplete: [],
};
const B: SpecCatalogRecord = {
  ...A, id: "fixture-b", title: "Fixture B", path: "docs/rfcs/fixture-b.json",
  mediaType: "application/json", bytes: 456, sha256: "sha256:" + "b".repeat(64), version: "v2",
  documentStatus: "accepted-normative", implementationStatus: "not-implemented", testEvidence: "not-run",
  dependsOn: [A.id],
};
function fixture(records: SpecCatalogRecord[]): SpecCatalog {
  return { schema: SPEC_CATALOG_SCHEMA, sources: SPEC_CATALOG_SOURCES_PATH, records };
}
function expectedLink(record: SpecCatalogRecord, commit: string): string {
  return SPEC_REPO_BLOB + commit + "/" + record.path.split("/").map(encodeURIComponent).join("/");
}

let root: Root;
let container: HTMLDivElement;
let originalPath: string;
let originalAuth: ReturnType<typeof useAuthStore.getState>;
let originalUI: ReturnType<typeof useUIStore.getState>;
let originalOperator: ReturnType<typeof useOperatorStore.getState>;
let originalClipboard: PropertyDescriptor | undefined;
let writeText: Mock<[string], Promise<void>>;
let network: Mock<Parameters<typeof fetch>, ReturnType<typeof fetch>>;
let renderKey: number;

beforeEach(() => {
  originalPath = window.location.pathname + window.location.search + window.location.hash;
  originalAuth = useAuthStore.getState();
  originalUI = useUIStore.getState();
  originalOperator = useOperatorStore.getState();
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  localStorage.clear();
  adoptApiKey(null);
  useAuthStore.getState().setAddress(null);
  useAuthStore.getState().setSession(null);
  useAuthStore.setState({ authNotice: null });
  wallet.isConnected = true;
  wallet.signMessageAsync.mockClear();
  useUIStore.setState({ interfaceMode: "dashboard" as ReturnType<typeof useUIStore.getState>["interfaceMode"] });
  useOperatorStore.setState({ activeTab: "overview" });
  network = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async () => json({ commit: C1 }));
  vi.stubGlobal("fetch", network);
  writeText = vi.fn<[string], Promise<void>>(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  renderKey = 0;
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  adoptApiKey(null);
  useAuthStore.setState(originalAuth);
  useUIStore.setState(originalUI);
  useOperatorStore.setState(originalOperator);
  localStorage.clear();
  window.history.replaceState({}, "", originalPath);
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderPage(records?: SpecCatalogRecord[]) {
  await act(async () => root.render(records
    ? <SpecIndexPage key={++renderKey} catalog={fixture(records)} />
    : <SpecIndexPage key={++renderKey} />));
}
async function renderAt(path: string) {
  window.history.replaceState({}, "", path);
  await act(async () => root.render(<App />));
}
function entry(record: SpecCatalogRecord): HTMLElement {
  const heading = [...container.querySelectorAll("h3")].find((node) => node.textContent === record.title);
  expect(heading, record.title).toBeDefined();
  return heading!.parentElement!;
}
function value(node: HTMLElement, label: string): HTMLElement {
  const term = [...node.querySelectorAll("dt")].find((candidate) => candidate.textContent === label);
  expect(term, label).toBeDefined();
  const description = term!.nextElementSibling;
  expect(description?.tagName).toBe("DD");
  return description as HTMLElement;
}
function button(node: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...node.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
}
function githubLinks(node: ParentNode = container): HTMLAnchorElement[] {
  return [...node.querySelectorAll<HTMLAnchorElement>('a[href^="https://github.com/"]')];
}
function expectPlain(record: SpecCatalogRecord) {
  const node = entry(record);
  expect(value(node, "File").textContent).toBe(record.path);
  expect(value(node, "File").querySelector("a")).toBeNull();
  expect(githubLinks(node)).toEqual([]);
  expect(button(node, "Copy link")).toBeUndefined();
}
function expectMetadata(record: SpecCatalogRecord) {
  const node = entry(record);
  expect(value(node, "Kind").textContent).toBe(record.kind);
  expect(value(node, "Version").textContent).toBe(record.version);
  expect(value(node, "Document status").textContent).toBe(record.documentStatus);
  expect(value(node, "Implementation status").textContent).toBe(record.implementationStatus === "unknown" ? "unknown (not demonstrated)" : record.implementationStatus);
  expect(value(node, "Test evidence").textContent).toBe(record.testEvidence);
  expect(value(node, "Review").textContent).toBe(record.review);
  expect(value(node, "File").textContent).toBe(record.path);
  expect(value(node, "Bytes").textContent).toBe(String(record.bytes));
  expect(value(node, "sha256").querySelector("code")?.textContent).toBe(record.sha256);
}
function pluginRun(rootPath: string) {
  const plugin = specCatalogAsset();
  expect(plugin.name).toBe("pcc-spec-catalog");
  expect(plugin.apply).toBe("build");
  const { configResolved, generateBundle } = plugin;
  if (typeof configResolved !== "function" || typeof generateBundle !== "function") {
    throw new Error("Expected callable catalog plugin hooks");
  }
  Reflect.apply(configResolved, {}, [{ root: rootPath }]);
  const emitFile = vi.fn();
  return { emitFile, generate: () => Reflect.apply(generateBundle, { emitFile }, []) };
}

describe("specification index", () => {
  it("S1 lists the default catalog and explains the index", async () => {
    await renderPage();
    expect(container.querySelector("h1")?.textContent).toBe("Protocol specifications");
    expect([...container.querySelectorAll("p")].map((node) => node.textContent)).toContain(INTRO);
    expect([...container.querySelectorAll("h2")].map((node) => node.textContent)).toEqual([
      "What the statuses mean", "What this index does not claim", "The files and the hosted service", "Files",
    ]);
    expect(container.querySelectorAll("h3")).toHaveLength(catalog.records.length);
    expect([...container.querySelectorAll("h3")].map((node) => node.textContent)).toEqual(catalog.records.map((record) => record.title));
    catalog.records.forEach((record) => expect(entry(record)).toBeDefined());
  });

  it("S2 presents unknown statuses and incomplete fields without claims", async () => {
    await renderPage();
    for (const record of catalog.records) {
      const node = entry(record);
      expect(value(node, "Implementation status").textContent).toBe("unknown (not demonstrated)");
      expect(value(node, "Document status").textContent).toBe("unknown");
      expect(value(node, "Test evidence").textContent).toBe("unknown");
      expect(value(node, "Review").textContent).toBe(record.review);
      expect(value(node, "Incomplete").textContent).toBe(record.incomplete.join(", "));
      expect(node.textContent).not.toMatch(/supported|production|ready/i);
    }
  });

  it("S3 keeps document implementation and evidence statuses separate", async () => {
    await renderPage([A, B]);
    for (const record of [A, B]) {
      expectMetadata(record);
      const node = entry(record);
      expect(value(node, "Depends on").textContent).toBe(record.dependsOn === "unknown" ? "unknown" : record.dependsOn.join(", "));
      expect([...node.querySelectorAll("dt")].map((term) => term.textContent)).not.toContain("Incomplete");
    }
  });

  it("S4 links exactly reviewed files at the served commit including superseded files", async () => {
    await renderPage();
    expect(container.textContent).toContain("Served commit: " + C1);
    const reviewed = catalog.records.filter((record) => record.review === "reviewed");
    expect(githubLinks().map((link) => link.href)).toEqual(reviewed.map((record) => expectedLink(record, C1)));
    for (const record of catalog.records) {
      if (record.review !== "reviewed") expectPlain(record);
    }
    const superseded: SpecCatalogRecord = { ...B, id: "superseded", title: "Superseded fixture", documentStatus: "superseded" };
    const unreviewed: SpecCatalogRecord = { ...A, id: "unreviewed", title: "Unreviewed fixture", review: "unreviewed" };
    await renderPage([A, superseded, unreviewed]);
    expectPlain(unreviewed);
    for (const record of [A, superseded]) {
      const links = githubLinks(entry(record));
      expect(links.map((link) => link.href)).toEqual([expectedLink(record, C1)]);
      expect(links[0].target).toBe("_blank");
      expect(links[0].rel).toBe("noopener noreferrer");
    }
    expect(value(entry(superseded), "Document status").textContent).toBe("superseded");
    for (const link of container.querySelectorAll("a")) expect(link.href).not.toMatch(/\/blob\/(master|main|HEAD)\//);
  });

  it("S5 changes every file link and copied link with the served commit", async () => {
    for (const commit of [C1, C2]) {
      network.mockImplementation(async () => json({ commit }));
      writeText.mockClear();
      await renderPage([A, B]);
      expect(githubLinks().map((link) => link.href)).toEqual([A, B].map((record) => expectedLink(record, commit)));
      for (const record of [A, B]) {
        const copy = button(entry(record), "Copy link");
        expect(copy).toBeDefined();
        await act(async () => copy!.click());
      }
      expect(writeText.mock.calls).toEqual([A, B].map((record) => [expectedLink(record, commit)]));
      const other = commit === C1 ? C2 : C1;
      expect(githubLinks().every((link) => !link.href.includes(other))).toBe(true);
    }
  });

  it("S6 preserves every record and removes links after a failed health request", async () => {
    network.mockRejectedValue(new Error("Offline"));
    await renderPage();
    expect(container.textContent).toContain(NOTICE);
    for (const record of catalog.records) {
      expectMetadata(record);
      expectPlain(record);
    }
    await renderPage([A]);
    expectMetadata(A);
    expectPlain(A);
    expect(container.textContent).toContain(NOTICE);
  });

  it("S7 refuses malformed commits unsuccessful responses and non JSON bodies", async () => {
    const invalidCommits = [null, "", "a".repeat(39), "A".repeat(40), "a".repeat(41), " " + C1, C1 + String.fromCharCode(10), C1 + "-dirty"];
    for (const commit of invalidCommits) {
      expect(pinnedSpecLink(A, commit)).toBeNull();
      network.mockImplementation(async () => json({ commit }));
      await renderPage([A]);
      expectPlain(A);
      expect(container.textContent).toContain(NOTICE);
      expect(githubLinks()).toEqual([]);
      expect(container.textContent).not.toContain("Served commit:");
    }
    for (const response of [
      () => json({ commit: C1 }, 500),
      () => new Response("not JSON"),
      () => json({}),
      () => json(null),
    ]) {
      network.mockImplementation(async () => response());
      await renderPage([A]);
      expectPlain(A);
      expect(container.textContent).toContain(NOTICE);
    }
  });

  it("S8 refuses unsafe paths media types digests and non reviewed states", async () => {
    const changes: Partial<SpecCatalogRecord>[] = [
      { path: "docs/private.md" },
      { path: "docs/rfcs/trailing." },
      { path: "docs/rfcs/no-extension" },
      { path: "docs/rfcs/unknown.txt" },
      { mediaType: "application/json" },
      { sha256: "a".repeat(64) },
      { sha256: "sha256:" + "a".repeat(63) },
      { sha256: "sha256:" + "A".repeat(64) },
      { sha256: "sha256:" + "g".repeat(64) },
      { sha256: "SHA256:" + "a".repeat(64) },
      { sha256: "x" + "sha256:" + "a".repeat(64) },
      { sha256: "sha256:" + "a".repeat(64) + "x" },
      { sha256: "sha256:" + "a".repeat(65) },
      { sha256: "sha256:" + "a".repeat(64) + String.fromCharCode(10) },
      { sha256: "sha512:" + "a".repeat(64) },
      { review: "unreviewed" },
      { review: "changed-since-review" },
    ];
    const refused: SpecCatalogRecord[] = changes.map((change, index) => ({
      ...A, id: `refused-${index}`, title: `Refused fixture ${index}`, ...change,
    }));
    expect(isPublicSpecPath(refused[0].path)).toBe(false);
    expect(isPublicSpecPath(refused[1].path)).toBe(true);
    expect(isPublicSpecPath(refused[2].path)).toBe(true);
    expect(MEDIA_TYPES[".md"]).not.toBe(refused[4].mediaType);
    await renderPage([...refused, A]);
    for (const record of refused) {
      expectPlain(record);
      expect(value(entry(record), "Review").textContent).toBe(record.review);
      expect(pinnedSpecLink(record, C1)).toBeNull();
    }
    expect(githubLinks().map((link) => link.href)).toEqual([expectedLink(A, C1)]);
    expect(button(entry(A), "Copy link")).toBeDefined();
    expect(pinnedSpecLink(A, C1)).toBe(expectedLink(A, C1));
  });

  it("S9 exposes the catalog URL full digests and byte counts", async () => {
    await renderPage();
    const catalogLink = [...container.querySelectorAll("a")].find((link) => link.textContent === "Machine-readable catalog (JSON)");
    expect(catalogLink?.getAttribute("href")).toBe("/spec-catalog/catalog.json");
    for (const record of catalog.records) {
      const node = entry(record);
      expect(value(node, "Bytes").textContent).toBe(String(record.bytes));
      const code = value(node, "sha256").querySelector("code");
      expect(code?.textContent).toBe(record.sha256);
      expect(code?.textContent).toMatch(/[0-9a-f]{64}$/);
      expect(code?.classList.contains("break-all")).toBe(true);
    }
  });

  it("S10 copies the selected record link and digest including without a commit", async () => {
    await renderPage([A, B]);
    await act(async () => button(entry(B), "Copy link")!.click());
    expect(writeText).toHaveBeenLastCalledWith(expectedLink(B, C1));
    await act(async () => button(entry(B), "Copy sha256")!.click());
    expect(writeText).toHaveBeenLastCalledWith(B.sha256);
    network.mockRejectedValue(new Error("Offline"));
    await renderPage([A, B]);
    expect(button(container, "Copy link")).toBeUndefined();
    await act(async () => button(entry(B), "Copy sha256")!.click());
    expect(writeText).toHaveBeenLastCalledWith(B.sha256);
  });

  it("S11 uses a heading hierarchy native named buttons and normal tab order", async () => {
    await renderPage([A, B]);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    const files = [...container.querySelectorAll("h2")].find((node) => node.textContent === "Files")!;
    for (const record of [A, B]) {
      const node = entry(record);
      const heading = node.querySelector("h3")!;
      expect(Number(heading.tagName.slice(1))).toBe(Number(files.tagName.slice(1)) + 1);
      expect(files.parentElement?.contains(heading)).toBe(true);
      const buttons = [...node.querySelectorAll("button")];
      expect(buttons).toHaveLength(2);
      for (const copy of buttons) {
        expect(copy.tagName).toBe("BUTTON");
        expect(copy.getAttribute("type")).toBe("button");
        expect(copy.getAttribute("aria-label")).toContain(record.title);
      }
      expect(button(node, "Copy link")?.getAttribute("aria-label")).toBe(`Copy link to ${record.title}`);
      expect(button(node, "Copy sha256")?.getAttribute("aria-label")).toBe(`Copy sha256 of ${record.title}`);
    }
    for (const node of container.querySelectorAll("[tabindex]")) expect(node.getAttribute("tabindex")).toBe("0");
  });

  it("S12 emits one fixed asset containing the exact repository bytes", () => {
    expect(SPEC_CATALOG_ASSET).toBe("spec-catalog/catalog.json");
    const plugin = pluginRun(DASHBOARD_ROOT);
    plugin.generate();
    expect(plugin.emitFile).toHaveBeenCalledTimes(1);
    expect(plugin.emitFile.mock.calls[0]).toEqual([{
      type: "asset", fileName: "spec-catalog/catalog.json", source: catalogBytes,
    }]);
  });

  it("S13 emits nothing when the catalog is missing invalid JSON or another schema", () => {
    const temporary = mkdtempSync(join(tmpdir(), "spec-catalog-"));
    try {
      const temporaryRoot = join(temporary, "apps", "dashboard");
      mkdirSync(temporaryRoot, { recursive: true });
      const catalogPath = resolve(temporaryRoot, "../..", SPEC_CATALOG_PATH);
      for (const contents of [null, "not JSON", JSON.stringify({ schema: "another-schema" })]) {
        if (contents !== null) {
          mkdirSync(dirname(catalogPath), { recursive: true });
          writeFileSync(catalogPath, contents);
        }
        const plugin = pluginRun(temporaryRoot);
        expect(() => plugin.generate()).toThrow();
        expect(plugin.emitFile).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("S14 makes one bare health request and leaves pending records visible without a notice", async () => {
    let settle!: (response: Response) => void;
    network.mockImplementation(() => new Promise<Response>((resolveResponse) => { settle = resolveResponse; }));
    await act(async () => root.render(<React.StrictMode><SpecIndexPage catalog={fixture([A])} /></React.StrictMode>));
    expect(network.mock.calls).toEqual([[gatewayUrl("/api/health")]]);
    expectMetadata(A);
    expectPlain(A);
    expect(container.textContent).not.toContain(NOTICE);
    expect(container.textContent).not.toContain("Served commit:");
    await act(async () => settle(json({ commit: C1 })));
    expect(network.mock.calls).toEqual([[gatewayUrl("/api/health")]]);
    expect(githubLinks().map((link) => link.href)).toEqual([expectedLink(A, C1)]);
    expect(container.textContent).not.toContain(NOTICE);
  });

  it("S15 renders the public index in the signed out shell without a sign in gate", async () => {
    network.mockImplementation(async (input: RequestInfo | URL) => {
      const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin).pathname;
      if (path === "/api/auth/me") return json({ error: "session_required" }, 401);
      if (path === "/api/health") return json({ commit: C1 });
      throw new Error(`Unexpected request: ${path}`);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().sessionToken).toBeNull();
    expect(hasStoredApiKey()).toBe(false);
    expect(wallet.isConnected).toBe(true);
    await renderAt("/protocols/specs");
    await vi.waitFor(() => expect(container.querySelector("h1")?.textContent).toBe("Protocol specifications"));
    expect(container.querySelector("#api-key")).toBeNull();
    expect(button(container, "Sign In")).toBeUndefined();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().sessionToken).toBeNull();
    expect(hasStoredApiKey()).toBe(false);
  });

  it("S16 links a real catalog record at the served commit once it is reviewed", async () => {
    const source = catalog.records.find((record) => record.id === "rfc.work-primitives");
    expect(source).toBeDefined();
    const record: SpecCatalogRecord = { ...source!, review: "reviewed" };
    network.mockImplementation(async () => json({ commit: C1 }));
    await renderPage([record]);
    expect(githubLinks().map((link) => link.href)).toEqual([SPEC_REPO_BLOB + C1 + "/" + record.path]);
  });
});
