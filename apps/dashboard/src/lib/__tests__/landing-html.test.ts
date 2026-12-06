// @vitest-environment node

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PCC_NAME, PCC_BRAND, PCC_BETA_STATUS } from "../positioning.js";
import { PUBLISHED_SURFACES, UNCHECKED_SURFACES } from "../public-claims.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

const LANDING = "apps/dashboard/public/landing.html";
const page = read(LANDING);
const text = (html: string) => html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
const count = (source: string, value: string) => source.split(value).length - 1;
const tags = (html: string) => html.match(/<[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi) ?? [];
const blocks = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}\\s*>`, "gi"))];
function attrs(tag: string): Record<string, string> {
  return Object.fromEntries([...tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)]
    .map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4]]));
}
const hasClass = (tag: string, name: string) => (attrs(tag).class ?? "").split(/\s+/).includes(name);
const hero = (html: string) => blocks(html, "section").find((m) => hasClass(` ${m[1]}`, "hero"))?.[0] ?? "";
const meta = (html: string, key: string) => tags(html).filter((tag) => /^<meta\b/i.test(tag))
  .map(attrs).filter((a) => (a.name ?? a.property) === key).map((a) => a.content);
function graph(html: string, messages: string[]): Record<string, unknown>[] {
  const scripts = blocks(html, "script").filter((m) => attrs(` ${m[1]}`).type === "application/ld+json");
  if (scripts.length !== 1) { messages.push("JSON-LD: expected one block"); return []; }
  try {
    const parsed = JSON.parse(scripts[0][2]);
    if (!Array.isArray(parsed["@graph"]) || !parsed["@graph"].every((n: unknown) => n && typeof n === "object")) throw new Error();
    return parsed["@graph"];
  } catch { messages.push("JSON-LD: invalid graph"); return []; }
}

// Titles, structured names, and the hero heading and introduction are literal pins.
function checkNames(html: string): string[] {
  const messages: string[] = [];
  const nodes = graph(html, messages);
  const title = "PCC — from agents to atoms";
  const equal = (label: string, values: unknown[], expected: string) => {
    if (values.length !== 1 || values[0] !== expected) messages.push(`${label}: literal changed`);
  };
  equal("title", blocks(html, "title").map((m) => m[2]), title);
  for (const key of ["og:title", "twitter:title"]) equal(key, meta(html, key), title);
  equal("og:site_name", meta(html, "og:site_name"), `PCC — ${PCC_NAME}`);
  for (const [type, expected] of [
    ["WebSite", title], ["WebPage", title], ["Organization", `PCC — ${PCC_NAME}`],
    ["SoftwareApplication", `PCC — ${PCC_NAME}`], ["Service", `PCC — ${PCC_BRAND}`],
  ]) equal(`${type} name`, nodes.filter((n) => n["@type"] === type).map((n) => n.name), expected);
  equal("Organization alternateName", nodes.filter((n) => n["@type"] === "Organization").map((n) => n.alternateName),
    PCC_BRAND[0].toUpperCase() + PCC_BRAND.slice(1));
  equal("hero h1", blocks(hero(html), "h1").map((m) => text(m[2])), "From agents to atoms");
  const sub = /<\/h1>\s*<p\b([^>]*)>([\s\S]*?)<\/p>/i.exec(hero(html));
  equal("hero sub", sub && hasClass(` ${sub[1]}`, "sub") ? [text(sub[2])] : [],
    "A network where people, machines, and AI agents turn what they can do into capabilities others can build on.");
  return messages;
}

// The public-beta sentence has fixed counts and placements.
function checkBeta(html: string): string[] {
  const messages: string[] = [];
  if (count(html, PCC_BETA_STATUS) !== 7) messages.push(`public-beta count: expected 7, got ${count(html, PCC_BETA_STATUS)}`);
  for (const key of ["description", "og:description", "twitter:description"]) {
    const values = meta(html, key);
    if (values.length !== 1 || !values[0]?.includes(PCC_BETA_STATUS)) messages.push(`${key}: public-beta placement`);
  }
  const nodes = graph(html, messages);
  for (const type of ["WebSite", "SoftwareApplication", "Service"]) {
    const values = nodes.filter((n) => n["@type"] === type).map((n) => n.description);
    if (values.length !== 1 || typeof values[0] !== "string" || !values[0].includes(PCC_BETA_STATUS)) messages.push(`${type}: public-beta placement`);
  }
  const support = blocks(html, "p").filter((m) => hasClass(` ${m[1]}`, "support") && text(m[2]) === PCC_BETA_STATUS);
  const h1 = blocks(html, "h1")[0];
  const ideas = tags(html).find((tag) => attrs(tag).id === "ideas-heading");
  if (support.length !== 1 || !h1 || !ideas || !hero(html).includes(support[0][0]) ||
      support[0].index! < h1.index! + h1[0].length || support[0].index! >= html.indexOf(ideas)) {
    messages.push("hero public-beta paragraph: missing or misplaced");
  }
  const beta = "Beta payments settle on a test network.";
  const offer = blocks(html, "article").filter((m) => attrs(` ${m[1]}`).id === "offer");
  if (count(html, beta) !== 1 || offer.length !== 1 || count(offer[0][2], beta) !== 1) messages.push("offer: beta sentence count or placement");
  if (count(html, "Public beta · capability.network") !== 1) messages.push("public-beta badge: expected once");
  return messages;
}

// The landing page is published and checked.
function checkSurfaces(_html: string, published: readonly string[], unchecked: Readonly<Record<string, string>>): string[] {
  const messages: string[] = [];
  if (!published.includes(LANDING)) messages.push(`${LANDING}: missing from published surfaces`);
  if (Object.hasOwn(unchecked, LANDING)) messages.push(`${LANDING}: listed as unchecked`);
  return messages;
}

type Evidence = readonly [string, ...string[]];
type Manifest = Readonly<Record<string, readonly Evidence[]>>;
const MANIFEST: Manifest = {
  "/": [["packages/gateway/src/server.ts", "landing.html"]],
  "/llms.txt": [["apps/dashboard/public/llms.txt"]],
  "/agent-package.json": [["apps/dashboard/public/agent-package.json"]],
  "/landing/og-image.jpg": [["apps/dashboard/public/landing/og-image.jpg"]],
  "/landing/fact.jpg": [["apps/dashboard/public/landing/fact.jpg"]],
  "/landing/robot.jpg": [["apps/dashboard/public/landing/robot.jpg"]],
  "/landing/p3d.jpg": [["apps/dashboard/public/landing/p3d.jpg"]],
  "/landing/chip.jpg": [["apps/dashboard/public/landing/chip.jpg"]],
  "/docs": [["packages/gateway/src/routes/docs.ts", 'app.get("/docs"']],
  "/docs/csd-spec": [["packages/gateway/src/routes/docs.ts", '"csd-spec":',
    "for (const [slug, meta] of Object.entries(DOCS))", 'app.get(`/docs/${slug}`']],
  "/start": [["packages/gateway/src/routes/start.ts", 'app.get("/start"']],
  "/dashboard": [["apps/dashboard/src/App.tsx", 'path="/dashboard"']],
  "/onboard/chat": [["apps/dashboard/src/App.tsx", 'location.pathname === "/onboard/chat"']],
  "/api/feedback": [
    ["packages/gateway/src/routes/feedback.ts", 'app.post("/api/feedback"'],
    ["packages/gateway/src/middleware/api-gate.ts", 'path: "/api/feedback"'],
  ],
};
const HOSTS = new Set(["github.com", "discord.gg", "fonts.googleapis.com", "fonts.gstatic.com",
  "cdn.jsdelivr.net", "us.i.posthog.com", "schema.org", "www.w3.org"]);
type Deps = { exists(path: string): boolean; read(path: string): string };
const deps: Deps = { exists: (path) => existsSync(join(REPO_ROOT, path)), read };
function links(html: string): string[] {
  const values: string[] = [];
  for (const tag of tags(html)) {
    for (const [key, value] of Object.entries(attrs(tag))) {
      if (["href", "src", "action"].includes(key) || (key === "content" && value.startsWith("https://capability.network"))) values.push(value);
      if (key === "srcset") {
        for (const m of value.trim().matchAll(/(?:^|,\s*)(data:\S*?(?=,\s|\s|$)|[^\s,]+)(?:\s+[^,]*)?/gi)) values.push(m[1]);
      }
    }
  }
  for (const script of blocks(html, "script").filter((m) => !Object.hasOwn(attrs(` ${m[1]}`), "src"))) {
    for (const m of script[2].matchAll(/"(\/api\/[^"]*)"|'(\/api\/[^']*)'|`(\/api\/[^`]*)`/g)) values.push(m[1] ?? m[2] ?? m[3]);
  }
  return values.filter((value) => !/^data:/i.test(value));
}

// Links resolve to fragments or declared paths with serving evidence; hosts and asset origins are allowed.
function checkLinks(html: string, io: Deps, manifest: Manifest = MANIFEST): string[] {
  const messages: string[] = [];
  const used = new Set<string>();
  const ids = new Set(tags(html).map((tag) => attrs(tag).id));
  for (const value of links(html)) {
    if (value.startsWith("#") && !ids.has(value.slice(1))) messages.push(`missing fragment: ${value}`);
    const local = value.replace(/^https:\/\/capability\.network(?=[/?#]|$)/i, "");
    if (/^\/(?!\/)/.test(local) || /^https:\/\/capability\.network(?:[?#]|$)/i.test(value)) {
      const path = local.split(/[?#]/)[0] || "/";
      used.add(path);
      if (!Object.hasOwn(manifest, path)) messages.push(`unlisted path: ${path}`);
    }
  }
  const evidence = (path: string, file: string, needles: readonly string[]) => {
    try {
      if (!io.exists(file) || (needles.length && needles.some((needle) => !io.read(file).includes(needle)))) {
        messages.push(`failed evidence: ${path} in ${file}`);
      }
    } catch { messages.push(`failed evidence: ${path} in ${file}`); }
  };
  for (const [path, pieces] of Object.entries(manifest)) {
    if (!used.has(path)) messages.push(`stale manifest key: ${path}`);
    for (const [file, ...needles] of pieces) evidence(path, file, needles);
  }
  for (const m of html.matchAll(/https?:\/\/([^/\s"'<>?#`\\]+)/gi)) {
    const host = m[1].replace(/^.*@/, "").replace(/:\d+$/, "").toLowerCase();
    if (host !== "capability.network" && !HOSTS.has(host)) messages.push(`outside host: ${host}`);
  }
  for (const tag of tags(html)) {
    const a = attrs(tag);
    if (/^<script\b/i.test(tag) && a.src !== undefined && !/^(?:\/(?!\/)|https:\/\/cdn\.jsdelivr\.net(?:[/?#]|$))/i.test(a.src)) {
      messages.push(`script origin: ${a.src}`);
    }
    if (/^<link\b/i.test(tag) && /\b(stylesheet|preconnect)\b/i.test(a.rel ?? "") &&
        !/^https:\/\/(fonts\.googleapis\.com|fonts\.gstatic\.com)(?:[/?#]|$)/i.test(a.href ?? "")) messages.push(`style origin: ${a.href}`);
  }
  return messages;
}

// Conformance text and links to conformance material are absent.
function checkConformance(html: string): string[] {
  const messages: string[] = [];
  if (/conformance/i.test(html)) messages.push("conformance text present");
  for (const value of links(html)) if (/conformance|challenge|test-?suite/i.test(value)) messages.push(`conformance link: ${value}`);
  return messages;
}

function change(pattern: RegExp, replace: (match: string) => string): string {
  const changed = page.replace(pattern, replace);
  expect(changed).not.toBe(page);
  return changed;
}
const add = (markup: string) => change(/<\/body>/i, (end) => markup + end);

describe("static landing HTML", () => {
  it("satisfies all five checks on the served page", () => {
    expect(checkNames(page)).toEqual([]);
    expect(checkBeta(page)).toEqual([]);
    expect(checkSurfaces(page, PUBLISHED_SURFACES, UNCHECKED_SURFACES)).toEqual([]);
    expect(checkLinks(page, deps)).toEqual([]);
    expect(checkConformance(page)).toEqual([]);
  });
  it("detects a changed hero h1", () => {
    const changed = change(/<h1\b[^>]*>[\s\S]*?<\/h1>/i, (m) => m.replace(/>[\s\S]*<\//, ">Changed</"));
    expect(checkNames(changed)).toContain("hero h1: literal changed");
  });
  it("detects a changed og:title", () => {
    const changed = change(/<meta\b[^>]*property="og:title"[^>]*>/i, (m) => m.replace(/content="[^"]*"/, 'content="Changed"'));
    expect(checkNames(changed)).toContain("og:title: literal changed");
  });
  it("detects a changed Organization name", () => {
    const changed = change(/"@type"\s*:\s*"Organization"[\s\S]*?"name"\s*:\s*"[^"]*"/, (m) => m.replace(/"name"\s*:\s*"[^"]*"/, '"name": "Changed"'));
    expect(checkNames(changed)).toContain("Organization name: literal changed");
  });
  it("detects a changed beta sentence in og:description", () => {
    const changed = change(/<meta\b[^>]*property="og:description"[^>]*>/i, (m) => m.replace(PCC_BETA_STATUS, "Changed beta status."));
    expect(checkBeta(changed)).toEqual(expect.arrayContaining(["public-beta count: expected 7, got 6", "og:description: public-beta placement"]));
  });
  it("detects removal of the hero beta paragraph", () => {
    const changed = change(/<p\b[^>]*>[\s\S]*?<\/p>/gi, (m) => text(m) === PCC_BETA_STATUS ? "" : m);
    expect(checkBeta(changed)).toContain("hero public-beta paragraph: missing or misplaced");
  });
  it("detects missing published membership and unchecked membership separately", () => {
    expect(checkSurfaces(page, PUBLISHED_SURFACES.filter((p) => p !== LANDING), UNCHECKED_SURFACES))
      .toContain(`${LANDING}: missing from published surfaces`);
    expect(checkSurfaces(page, PUBLISHED_SURFACES, { ...UNCHECKED_SURFACES, [LANDING]: "Changed" })).toContain(`${LANDING}: listed as unchecked`);
  });
  it("detects an unlisted path", () => {
    expect(checkLinks(add('<a href="/nowhere"></a>'), deps)).toContain("unlisted path: /nowhere");
  });
  it("detects a stale manifest key and missing public file separately", () => {
    expect(checkLinks(page, deps, { ...MANIFEST, "/unused": MANIFEST["/"] })).toContain("stale manifest key: /unused");
    const missing = "apps/dashboard/public/llms.txt";
    expect(checkLinks(page, { ...deps, exists: (path) => path !== missing && deps.exists(path) }))
      .toContain(`failed evidence: /llms.txt in ${missing}`);
  });
  it("detects a missing fragment", () => {
    expect(checkLinks(change(/href="#do"/, () => 'href="#missing-id"'), deps)).toContain("missing fragment: #missing-id");
  });
  it("detects an outside script host", () => {
    expect(checkLinks(add('<script src="https://example.org/x.js"></script>'), deps)).toContain("outside host: example.org");
  });
  it("detects a conformance link in both checks", () => {
    const changed = add('<a href="/docs/conformance"></a>');
    expect(checkConformance(changed)).toEqual(expect.arrayContaining(["conformance text present", "conformance link: /docs/conformance"]));
    expect(checkLinks(changed, deps)).toContain("unlisted path: /docs/conformance");
  });
});
