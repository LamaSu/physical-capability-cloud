// Every fixed page under apps/dashboard/public is asked for through the real
// gateway, and everything it would load is checked against the
// Content-Security-Policy that this very response carries. A browser refuses
// what the policy does not allow, so a refused entry is a broken page.
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { JSDOM, VirtualConsole } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const PUBLIC_ROOT = fileURLToPath(new URL("../../../../apps/dashboard/public/", import.meta.url));
const PAGE_ORIGIN = new URL("http://localhost/").origin;

// Demonstration pages that can't work on this server: each says so in one line
// at its top, links to the home page and hides what can't do anything. They load
// nothing from another server, so no page is an exception to the policy.
const UNAVAILABLE_DEMOS = [
  "/pizza-onboard-driver.html",
  "/pizza-onboard-shop.html",
  "/pizza-onboard-user.html",
];

type Policy = Map<string, string[]>;

export function parsePolicy(header: string): Policy {
  const policy: Policy = new Map();
  for (const part of header.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name && !policy.has(name.toLowerCase())) policy.set(name.toLowerCase(), sources);
  }
  return policy;
}

const FALLBACK: Record<string, string[]> = {
  "script-src": ["script-src", "default-src"],
  "style-src": ["style-src", "default-src"],
  "font-src": ["font-src", "default-src"],
  "img-src": ["img-src", "default-src"],
  "frame-src": ["frame-src", "child-src", "default-src"],
  "object-src": ["object-src", "default-src"],
  "media-src": ["media-src", "default-src"],
};

function sourcesFor(policy: Policy, directive: string): string[] | undefined {
  for (const name of FALLBACK[directive]!) if (policy.has(name)) return policy.get(name);
  return undefined;
}

/** CSP Level 3 source matching, for the source expressions a policy can name. */
export function allows(policy: Policy, directive: string, raw: string, base: string): boolean {
  const sources = sourcesFor(policy, directive);
  if (!sources) return true;
  let url: URL;
  try { url = new URL(raw, base); } catch { return false; }
  const self = new URL(base);
  return sources.some((source) => {
    const s = source.toLowerCase();
    if (s === "'self'") return url.origin === self.origin;
    if (s.startsWith("'")) return false;
    if (/^[a-z][a-z0-9+.-]*:$/.test(s)) return url.protocol === s;
    const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([^/:]+)(?::(\d+|\*))?/.exec(s);
    if (!m) return false;
    const [, scheme, wildcard, host, port] = m;
    if (scheme && url.protocol !== `${scheme}:`) return false;
    if (!scheme && url.protocol !== self.protocol) return false;
    const hostOk = wildcard ? url.hostname.endsWith(`.${host}`) : url.hostname === host;
    const defaultPort = url.protocol === "https:" ? "443" : "80";
    const portOk = port === "*" || (port ?? defaultPort) === (url.port || defaultPort);
    return hostOk && portOk;
  });
}

const inlineAllowed = (policy: Policy, directive: string) => (sourcesFor(policy, directive) ?? ["'unsafe-inline'"])
  .some((s) => s.toLowerCase() === "'unsafe-inline'");

const JS_TYPES = /^(|module|(application|text)\/(x-)?(java|ecma)script)$/i;

type Load = { directive: string; url: string };

/** The resources a CSS text loads: @import as style sheets, @font-face src as typefaces, other url() as pictures. */
export function cssLoads(css: string): Load[] {
  const loads: Load[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of clean.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)) loads.push({ directive: "style-src", url: m[1]! });
  const faces = [...clean.matchAll(/@font-face\s*{[^}]*}/gi)].map((m) => m[0]);
  const urlsIn = (text: string) => [...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi)]
    .map((m) => m[1] ?? m[2] ?? m[3] ?? "").filter((u) => u !== "" && !u.startsWith("#"));
  for (const face of faces) for (const url of urlsIn(face)) loads.push({ directive: "font-src", url });
  const rest = faces.reduce((text, face) => text.replace(face, ""), clean).replace(/@import[^;]*;/gi, "");
  for (const url of urlsIn(rest)) loads.push({ directive: "img-src", url });
  return loads;
}

const PRELOAD_AS: Record<string, string> = { script: "script-src", style: "style-src", font: "font-src", image: "img-src" };

/** Everything an HTML page asks the browser to load, read from the DOM without running it. */
export function pageLoads(html: string): { loads: Load[]; inlineScripts: number; preconnects: string[] } {
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    const loads: Load[] = [];
    const preconnects: string[] = [];
    let inlineScripts = 0;
    for (const script of doc.querySelectorAll("script")) {
      const type = (script.getAttribute("type") ?? "").trim();
      if (type.toLowerCase() === "importmap") {
        const map = JSON.parse(script.textContent ?? "{}") as { imports?: Record<string, string>; scopes?: Record<string, Record<string, string>> };
        for (const url of Object.values(map.imports ?? {})) loads.push({ directive: "script-src", url });
        for (const scope of Object.values(map.scopes ?? {})) for (const url of Object.values(scope)) loads.push({ directive: "script-src", url });
        continue;
      }
      if (!JS_TYPES.test(type)) continue;
      const src = script.getAttribute("src");
      if (src !== null) { loads.push({ directive: "script-src", url: src }); continue; }
      inlineScripts += 1;
      const body = script.textContent ?? "";
      for (const m of body.matchAll(/(?:\bimport\s*\(\s*|\bfrom\s+|\bimport\s+)["'`]((?:https?:)?\/\/[^"'`]+|\.{0,2}\/[^"'`]+)["'`]/g)) {
        loads.push({ directive: "script-src", url: m[1]! });
      }
    }
    for (const link of doc.querySelectorAll("link[href]")) {
      const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
      const href = link.getAttribute("href")!;
      if (rel.includes("stylesheet")) loads.push({ directive: "style-src", url: href });
      if (rel.includes("modulepreload")) loads.push({ directive: "script-src", url: href });
      if (rel.includes("preload")) {
        const as = PRELOAD_AS[(link.getAttribute("as") ?? "").toLowerCase()];
        if (as) loads.push({ directive: as, url: href });
      }
      if (rel.includes("icon") || rel.includes("apple-touch-icon")) loads.push({ directive: "img-src", url: href });
      if (rel.includes("preconnect") || rel.includes("dns-prefetch")) preconnects.push(href);
    }
    for (const style of doc.querySelectorAll("style")) loads.push(...cssLoads(style.textContent ?? ""));
    for (const el of doc.querySelectorAll("[style]")) loads.push(...cssLoads(`x{${el.getAttribute("style")}}`));
    for (const img of doc.querySelectorAll("img[src], input[type=image][src]")) loads.push({ directive: "img-src", url: img.getAttribute("src")! });
    for (const el of doc.querySelectorAll("img[srcset], source[srcset]")) {
      for (const candidate of el.getAttribute("srcset")!.split(",")) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url) loads.push({ directive: "img-src", url });
      }
    }
    for (const el of doc.querySelectorAll("video[poster]")) loads.push({ directive: "img-src", url: el.getAttribute("poster")! });
    for (const el of doc.querySelectorAll("image")) {
      const href = el.getAttribute("href") ?? el.getAttribute("xlink:href");
      if (href) loads.push({ directive: "img-src", url: href });
    }
    for (const el of doc.querySelectorAll("iframe[src], frame[src]")) loads.push({ directive: "frame-src", url: el.getAttribute("src")! });
    for (const el of doc.querySelectorAll("object[data]")) loads.push({ directive: "object-src", url: el.getAttribute("data")! });
    for (const el of doc.querySelectorAll("embed[src]")) loads.push({ directive: "object-src", url: el.getAttribute("src")! });
    for (const el of doc.querySelectorAll("video[src], audio[src], source[src], track[src]")) {
      loads.push({ directive: "media-src", url: el.getAttribute("src")! });
    }
    return { loads, inlineScripts, preconnects };
  } finally {
    dom.window.close();
  }
}

/**
 * Runs the page's own inline scripts (nothing is fetched) and reports what they
 * add at run time: script elements, and any request that leaves this server,
 * including whatever PCC.capture does when the page defines it.
 */
export async function runtimeLoads(html: string, pageUrl: string): Promise<{ scripts: string[]; requests: string[] }> {
  const requests: string[] = [];
  const dom = new JSDOM(html, {
    url: pageUrl,
    runScripts: "dangerously",
    virtualConsole: new VirtualConsole(),
    pretendToBeVisual: true,
    beforeParse(window: Window & typeof globalThis) {
      const record = (url: unknown) => {
        requests.push(String(url && typeof url === "object" && "url" in url ? (url as { url: unknown }).url : url));
      };
      Object.assign(window, {
        fetch: (url: unknown) => { record(url); return new Promise(() => {}); },
        EventSource: class { constructor(url: unknown) { record(url); } addEventListener() {} close() {} },
        WebSocket: class { constructor(url: unknown) { record(url); } addEventListener() {} close() {} send() {} },
        IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
      });
      Object.defineProperty(window.navigator, "sendBeacon", { value: (url: unknown) => { record(url); return true; } });
      const open = window.XMLHttpRequest.prototype.open;
      window.XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
        record(url);
        return (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
      } as typeof open;
      window.XMLHttpRequest.prototype.send = function () {};
      // An image whose address is set at run time is a request too (a beacon).
      const imageSrc = Object.getOwnPropertyDescriptor(window.HTMLImageElement.prototype, "src")!;
      Object.defineProperty(window.HTMLImageElement.prototype, "src", {
        ...imageSrc,
        set(this: HTMLImageElement, url: string) { record(url); imageSrc.set!.call(this, url); },
      });
    },
  });
  try {
    await new Promise((done) => setTimeout(done, 50));
    try {
      dom.window.eval("if (typeof PCC !== 'undefined' && PCC && typeof PCC.capture === 'function') PCC.capture('TEST_event', { TEST_key: 1 });");
    } catch { /* A page without PCC has nothing to call. */ }
    await new Promise((done) => setTimeout(done, 10));
    const scripts = [...dom.window.document.querySelectorAll("script[src]")].map((el) => el.getAttribute("src")!);
    return { scripts, requests };
  } finally {
    dom.window.close();
  }
}

// Every page in the folder and its subfolders, plus "/", where visitors get the home page.
/** The face a browser picks for `want` among the weights it has (CSS font matching). */
export function nearestWeight(want: number, have: number[]): number {
  if (have.includes(want)) return want;
  const below = have.filter((w) => w <= want).sort((a, b) => b - a);
  const above = have.filter((w) => w > want).sort((a, b) => a - b);
  if (want >= 400 && want <= 500) {
    const between = above.filter((w) => w <= 500);
    return [...between, ...below, ...above.filter((w) => w > 500)][0];
  }
  return (want < 400 ? [...below, ...above] : [...above, ...below])[0];
}

/** Every font weight a page's styles ask for: declarations, the body's 400 and the bold of headings. */
export function weightsUsed(html: string, sheets: string[]): number[] {
  const doc = new JSDOM(html).window.document;
  const texts = [...sheets, ...[...doc.querySelectorAll("style")].map((el) => el.textContent ?? ""),
    ...[...doc.querySelectorAll("[style]")].map((el) => el.getAttribute("style")!)];
  const used = new Set<number>([400]);
  if (doc.querySelector("h1,h2,h3,h4,h5,h6,strong,b,th")) used.add(700);
  const named: Record<string, number> = { normal: 400, bold: 700 };
  for (const text of texts) {
    for (const m of text.matchAll(/font-weight\s*:\s*(\d{3}|normal|bold)\b/g)) used.add(named[m[1]] ?? Number(m[1]));
    for (const m of text.matchAll(/(?:^|[;{\s])font\s*:\s*(?:italic\s+|normal\s+)*(\d{3}|bold)\s/g)) used.add(named[m[1]] ?? Number(m[1]));
  }
  return [...used].sort((a, b) => a - b);
}

const PAGES = [
  "/",
  ...readdirSync(PUBLIC_ROOT, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".html"))
    .map((name) => `/${name.split(sep).join("/")}`)
    .sort(),
];

describe("fixed pages load only what the served policy allows", () => {
  let gateway: FastifyInstance | undefined;
  let dashboardPath: string | undefined;

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      NODE_ENV: "production",
      DATABASE_URL: ":memory:",
      PCC_DB_PATH: ":memory:",
      WORKFLOW_DB_PATH: ":memory:",
      PCC_SEED_DATA: "false",
      SERVE_DASHBOARD: "true",
      ENABLE_MOCK_STREAMING: "false",
      SETTLEMENT_KEEPER_ENABLED: "false",
      ERC8004_SWEEPER_DISABLED: "true",
      LIT_PROTOCOL_REAL: "false",
      SENTRY_DSN: "",
      VITE_SENTRY_DSN: "",
      POSTHOG_API_KEY: "",
      VITE_POSTHOG_KEY: "",
      COOKIE_SECRET: "TEST_public-pages-csp-cookie-secret-0123456789",
    })) vi.stubEnv(key, value);
    // The served tree is the public folder itself; only the SPA shell is a stand-in.
    dashboardPath = mkdtempSync(join(tmpdir(), "pcc-public-pages-csp-"));
    cpSync(PUBLIC_ROOT, dashboardPath, { recursive: true });
    writeFileSync(join(dashboardPath, "index.html"), "<!doctype html><title>STAND_IN_ spa shell</title>");
    vi.stubEnv("DASHBOARD_PATH", dashboardPath);
    const { createGateway } = await import("../server.js");
    gateway = (await createGateway(0)).app;
    await gateway.ready();
  }, 120_000);

  afterAll(async () => {
    try {
      await gateway?.close();
      const { stopDemandSnapshotCron } = await import("../routes/admin-demand.js");
      const { stopJobOffersSweeper } = await import("../services/job-offers-sweeper.js");
      const { resetKernelService } = await import("../services/kernel-service.js");
      stopDemandSnapshotCron();
      stopJobOffersSweeper();
      resetKernelService();
    } finally {
      vi.unstubAllEnvs();
      if (dashboardPath) rmSync(dashboardPath, { recursive: true, force: true });
    }
  });

  async function refusalsOf(page: string): Promise<string[]> {
    const response = await gateway!.inject({ method: "GET", url: page });
    if (response.statusCode !== 200) return [`${page}: page answered ${response.statusCode}`];
    const header = response.headers["content-security-policy"];
    if (typeof header !== "string") return [`${page}: page carries no Content-Security-Policy`];
    const policy = parsePolicy(header);
    const pageUrl = `${PAGE_ORIGIN}${page}`;
    const refusals: string[] = [];
    const { loads, inlineScripts, preconnects } = pageLoads(response.body);
    if (inlineScripts > 0 && !inlineAllowed(policy, "script-src")) refusals.push(`${page}: script-src refuses ${inlineScripts} inline script(s)`);
    for (const href of preconnects) {
      if (new URL(href, pageUrl).origin !== PAGE_ORIGIN) refusals.push(`${page}: preconnect to another server ${href}`);
    }
    const seen = new Set<string>();
    const check = async (load: Load, base: string): Promise<void> => {
      if (load.url.startsWith("data:") && allows(policy, load.directive, load.url, base)) return;
      const absolute = new URL(load.url, base).href;
      const key = `${load.directive} ${absolute}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (!allows(policy, load.directive, absolute, pageUrl)) {
        refusals.push(`${page}: ${load.directive} refuses ${load.url}`);
        return;
      }
      if (new URL(absolute).origin !== PAGE_ORIGIN) return;
      // Same-origin entries must exist on this server, and the style sheets' own loads count too.
      const path = new URL(absolute).pathname;
      const sub = await gateway!.inject({ method: "GET", url: path });
      const type = String(sub.headers["content-type"] ?? "");
      if (sub.statusCode !== 200 || (type.startsWith("text/html") && !path.endsWith(".html"))) {
        refusals.push(`${page}: ${load.directive} missing on this server ${path}`);
        return;
      }
      if (load.directive === "style-src") for (const inner of cssLoads(sub.body)) await check(inner, absolute);
    };
    for (const load of loads) await check(load, pageUrl);
    const runtime = await runtimeLoads(response.body, pageUrl);
    for (const url of runtime.scripts) await check({ directive: "script-src", url }, pageUrl);
    for (const url of runtime.requests) {
      if (new URL(url, pageUrl).origin !== PAGE_ORIGIN) refusals.push(`${page}: sends to another server ${url}`);
    }
    return refusals;
  }

  it("serves every page and refuses nothing it loads", async () => {
    expect(PAGES.length).toBeGreaterThan(0);
    const refusals: string[] = [];
    for (const page of PAGES) refusals.push(...await refusalsOf(page));
    expect(refusals).toEqual([]);
  }, 120_000);

  it.each(UNAVAILABLE_DEMOS)("%s says at its top that the demo isn't available, links home and hides its controls", async (page) => {
    const response = await gateway!.inject({ method: "GET", url: page });
    expect(response.statusCode).toBe(200);
    const doc = new JSDOM(response.body).window.document;
    const isHidden = (el: Element | null): boolean => !!el && (el.hasAttribute("hidden") || isHidden(el.parentElement));
    const main = doc.querySelector("main")!;
    const first = [...main.children].find((el) => !isHidden(el))!;
    expect(first.textContent?.replace(/\s+/g, " ").trim()).toBe("This demo isn't available right now. Go to the home page.");
    expect(first.querySelector("a")?.getAttribute("href")).toBe("/");
    const controls = [...doc.querySelectorAll("main button, main input, main select, main textarea, #stepper, #stepBody")];
    expect(controls.length).toBeGreaterThan(0);
    expect(controls.filter((el) => !isHidden(el))).toEqual([]);
    expect(doc.querySelectorAll("script[src^='http']")).toHaveLength(0);
  });

  it("links, for each typeface, exactly the weights its styles use (or the nearest this server has)", async () => {
    const mismatches: string[] = [];
    for (const page of PAGES) {
      const response = await gateway!.inject({ method: "GET", url: page });
      const doc = new JSDOM(response.body).window.document;
      const hrefs = [...doc.querySelectorAll('link[rel~="stylesheet"][href]')].map((el) => el.getAttribute("href")!);
      const linked = new Map<string, number[]>();
      const sheets: string[] = [];
      for (const href of hrefs) {
        const font = /^\/fonts\/([a-z0-9-]+)\/(\d{3})\.css$/.exec(href);
        if (font) linked.set(font[1], [...(linked.get(font[1]) ?? []), Number(font[2])].sort((a, b) => a - b));
        else if (href.startsWith("/")) sheets.push((await gateway!.inject({ method: "GET", url: href })).body);
      }
      if (linked.size === 0) continue;
      const used = weightsUsed(response.body, sheets);
      for (const [family, weights] of linked) {
        const have = readdirSync(join(PUBLIC_ROOT, "fonts", family)).flatMap((n) => /^(\d{3})\.css$/.exec(n)?.[1] ?? []).map(Number);
        const want = [...new Set(used.map((w) => nearestWeight(w, have)))].sort((a, b) => a - b);
        if (want.join() !== weights.join()) mismatches.push(`${page}: ${family} links ${weights.join(",")}, styles use ${want.join(",")}`);
      }
    }
    expect(mismatches).toEqual([]);
  }, 120_000);

  it("picks the nearest weight as a browser does", () => {
    expect(nearestWeight(400, [500, 700, 800])).toBe(500);
    expect(nearestWeight(600, [500, 700, 800])).toBe(700);
    expect(nearestWeight(300, [400, 500])).toBe(400);
    expect(nearestWeight(900, [400, 700])).toBe(700);
    expect(nearestWeight(700, [500, 700, 800])).toBe(700);
    expect(nearestWeight(400, [300, 400, 500])).toBe(400);
  });

  it("reports a stylesheet, script, import, typeface and preconnect from another server", () => {
    const policy = parsePolicy("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:");
    const html = `<!doctype html><link rel="preconnect" href="https://TEST_fonts.example">
      <link rel="stylesheet" href="https://TEST_fonts.example/css">
      <script type="importmap">{"imports":{"x":"https://TEST_cdn.example/x.js"}}</script>
      <script src="https://TEST_cdn.example/y.js"></script>
      <style>@font-face{font-family:a;src:url(https://TEST_fonts.example/a.woff2)}.b{background:url(http://TEST_img.example/b.png)}</style>
      <iframe src="https://TEST_frame.example/"></iframe>`;
    const { loads, preconnects } = pageLoads(html);
    const refused = loads.filter((l) => !allows(policy, l.directive, l.url, `${PAGE_ORIGIN}/`)).map((l) => `${l.directive} ${l.url}`);
    expect(preconnects).toEqual(["https://TEST_fonts.example"]);
    expect(refused).toEqual([
      "script-src https://TEST_cdn.example/x.js",
      "style-src https://TEST_fonts.example/css",
      "script-src https://TEST_cdn.example/y.js",
      "font-src https://TEST_fonts.example/a.woff2",
      "img-src http://TEST_img.example/b.png",
      "frame-src https://TEST_frame.example/",
    ].sort((a, b) => loads.findIndex((l) => `${l.directive} ${l.url}` === a) - loads.findIndex((l) => `${l.directive} ${l.url}` === b)));
    expect(allows(policy, "font-src", "https://fonts.gstatic.com/s/a.woff2", `${PAGE_ORIGIN}/`)).toBe(true);
    expect(allows(policy, "img-src", "https://TEST_img.example/c.png", `${PAGE_ORIGIN}/`)).toBe(true);
    expect(allows(policy, "style-src", "/fonts/inter/400.css", `${PAGE_ORIGIN}/`)).toBe(true);
  });
});
