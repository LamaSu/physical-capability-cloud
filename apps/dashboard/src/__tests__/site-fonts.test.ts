// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dashboard = fileURLToPath(new URL("../../", import.meta.url));
const fontDir = join(dashboard, "public/fonts");
const manifest: {
  packages: Record<string, { name: string; version: string; license: string; family: string }>;
  files: Record<string, string>;
} = JSON.parse(readFileSync(new URL("./site-fonts.manifest.json", import.meta.url), "utf8"));
const hosts = [["fonts", "googleapis", "com"], ["fonts", "gstatic", "com"]].map((parts) => parts.join("."));
const shell = () => readFileSync(join(dashboard, "index.html"), "utf8");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)).map((name) => `${entry.name}/${name}`) : [entry.name],
  ).sort();
}

function links(html: string): Record<string, string>[] {
  return [...html.matchAll(/<link\b[^>]*>/gi)].map(([tag]) => {
    const attrs: Record<string, string> = {};
    for (const match of tag.slice(5, -1).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
    }
    return attrs;
  });
}

const hasRel = (link: Record<string, string>, value: string) => (link.rel ?? "").toLowerCase().split(/\s+/).includes(value);

function references(html: string): string[] {
  const found: string[] = [];
  const cssReferences = (text: string) => {
    const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi)) {
      found.push(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]);
    }
  };
  const tags = /<!--[^]*?-->|<([a-z][a-z0-9:-]*)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(html))) {
    if (!match[1]) continue;
    const tag = match[1].toLowerCase();
    const attrs: Record<string, string> = {};
    for (const attr of match[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const name = attr[1].toLowerCase();
      const text = attr[2] ?? attr[3] ?? attr[4] ?? "";
      attrs[name] = text;
      if (["src", "poster", "data", "background"].includes(name)
        || (!["a", "area"].includes(tag) && ["href", "xlink:href"].includes(name))) found.push(text);
      if (["srcset", "imagesrcset"].includes(name)) {
        found.push(...text.split(/\s+/).map((part) => part.replace(/^,+|,+$/g, ""))
          .filter((part) => part && !/^(?:\d+(?:\.\d*)?|\.\d+)[wx]$/i.test(part)));
      }
      if (name === "style") cssReferences(text);
    }
    if (tag === "style" || tag === "script") {
      const end = new RegExp(`</${tag}\\s*>`, "gi");
      end.lastIndex = tags.lastIndex;
      const close = end.exec(html);
      const text = html.slice(tags.lastIndex, close?.index ?? html.length);
      if (tag === "style") cssReferences(text);
      if (tag === "script" && attrs.type?.trim().toLowerCase() === "importmap") {
        const map = JSON.parse(text) as { imports?: Record<string, unknown>; scopes?: Record<string, Record<string, unknown>> };
        for (const entries of [map.imports, ...Object.values(map.scopes ?? {})]) {
          for (const entry of Object.values(entries ?? {})) if (typeof entry === "string") found.push(entry);
        }
      }
      tags.lastIndex = close ? end.lastIndex : html.length;
    }
  }
  return found;
}

const local = (reference: string) => reference.startsWith("data:") || /^\/(?![/\\])[^\s\\&]*$/.test(reference);

function addresses(html: string): string[] {
  return [...html.matchAll(/(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/[^\s"'<>()]+/g)].map(([address]) => address);
}

function weightProblems(text: string, name: string): string[] {
  const problems: string[] = [];
  const file = name.split("/").at(-1) ?? "";
  const weight = /^(\d{3})\.css$/.exec(file)?.[1];
  if (!weight) problems.push("file name");
  const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const faces = [...css.matchAll(/@font-face\s*\{[^}]*\}/gi)];
  const weights = [...css.matchAll(/\bfont-weight\s*:\s*([^;{}]+)/gi)];
  if (faces.length === 0 || weights.length !== faces.length) problems.push("declaration count");
  if (weights.some((match) => match[1].trim() !== weight)) problems.push("declared weight");
  for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
    const fileName = (match[1] ?? match[2] ?? match[3]).split("/").at(-1) ?? "";
    if (!weight || !fileName.includes(`-${weight}-normal.`)) problems.push("file weight");
  }
  return problems;
}

describe("site fonts", () => {
  it("1 keeps shell requests local", () => {
    const html = shell();
    for (const host of hosts) expect(html).not.toContain(host);
    const rels = ["stylesheet", "preconnect", "dns-prefetch", "preload", "prefetch", "modulepreload"];
    for (const link of links(html)) {
      if (rels.some((rel) => hasRel(link, rel))) expect(link.href).toMatch(/^\/(?!\/)/);
    }
    const collected = references(html);
    expect(collected).toHaveLength(25);
    expect(collected).toEqual([...links(html).map((link) => link.href), "/src/main.tsx"]);
    expect(collected.filter((reference) => !local(reference))).toEqual([]);
    const probes: [string, string[]][] = [
      ['<img src="https://tracker.example.test/p.gif" alt="">', ["https://tracker.example.test/p.gif"]],
      ['<script src="//cdn.example.net/a.js"></script>', ["//cdn.example.net/a.js"]],
      [String.raw`<SCRIPT SRC='/\cdn.example.net/b.js'></SCRIPT>`, [String.raw`/\cdn.example.net/b.js`]],
      ['<link rel="icon" href="https://cdn.example.net/icon.png">', ["https://cdn.example.net/icon.png"]],
      [String.raw`<link rel=apple-touch-icon href=/\cdn.example.net/touch.png>`, [String.raw`/\cdn.example.net/touch.png`]],
      [String.raw`<base href="/\cdn.example.net/">`, [String.raw`/\cdn.example.net/`]],
      ['<script src="/&#47;cdn.example.net/c.js"></script>', ["/&#47;cdn.example.net/c.js"]],
      ['<style>@import url("https://type.example.net/x.css");</style>', ["https://type.example.net/x.css"]],
      [String.raw`<style>@import '/\type.example.net/y.css';</style>`, [String.raw`/\type.example.net/y.css`]],
      ['<style>body { background: url(https://img.example.net/x.png); }</style>', ["https://img.example.net/x.png"]],
      [String.raw`<div style="background-image:url('/\img.example.net/y.png')"></div>`, [String.raw`/\img.example.net/y.png`]],
      ['<img srcset="/landing/a.png 1x, /&#47;img.example.net/s.png 2x" alt="">', ["/&#47;img.example.net/s.png"]],
      ['<link rel="preload" as="image" href="/landing/a.png" imagesrcset="http:img.example.net/t.png 2x">', ["http:img.example.net/t.png"]],
      ['<video poster="https:img.example.net/p.png"></video>', ["https:img.example.net/p.png"]],
      ['<object data="//cdn.example.net/o.svg"></object>', ["//cdn.example.net/o.svg"]],
      ['<table background="//img.example.net/b.png"></table>', ["//img.example.net/b.png"]],
      ['<svg><image href="//img.example.net/z.png"></image></svg>', ["//img.example.net/z.png"]],
      [String.raw`<svg><use xlink:href="/\img.example.net/u.svg#a"></use></svg>`, [String.raw`/\img.example.net/u.svg#a`]],
      [String.raw`<script type="importmap">{"imports":{"x":"https://cdn.example.net/x.js"},"scopes":{"/":{"y":"/\\cdn.example.net/y.js"}}}</script>`,
        ["https://cdn.example.net/x.js", String.raw`/\cdn.example.net/y.js`]],
    ];
    for (const [line, outside] of probes) {
      expect(references(html.replace("</head>", `${line}</head>`)).filter((reference) => !local(reference)), line).toEqual(outside);
    }
    for (const line of [
      '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""><link rel="icon" href="/favicon.ico">',
      '<style>body { background: url(/landing/robot.jpg); }</style>',
    ]) expect(references(html.replace("</head>", `${line}</head>`)).filter((reference) => !local(reference)), line).toEqual([]);
    expect(html).not.toContain("\\");
    expect(addresses(html)).toEqual([
      "https://capability.network",
      "https://capability.network/pcc-og.png",
      "https://schema.org",
      "https://capability.network/#website",
      "https://capability.network",
      "https://capability.network/api/capabilities/search?q={query}",
      "https://capability.network/#api",
      "https://capability.network/agent-package.json",
    ]);
  });

  it("2 lists shell sheets in order", () => {
    const wanted = [
      "/fonts/bricolage-grotesque/500.css",
      "/fonts/bricolage-grotesque/700.css",
      "/fonts/bricolage-grotesque/800.css",
      "/fonts/inter/400.css",
      "/fonts/inter/500.css",
      "/fonts/inter/600.css",
      "/fonts/inter/700.css",
      "/fonts/instrument-sans/400.css",
      "/fonts/instrument-sans/500.css",
      "/fonts/instrument-sans/600.css",
      "/fonts/jetbrains-mono/400.css",
      "/fonts/jetbrains-mono/500.css",
      "/fonts/jetbrains-mono/600.css",
      "/fonts/jetbrains-mono/700.css",
      "/fonts/space-grotesk/400.css",
      "/fonts/space-grotesk/500.css",
      "/fonts/space-grotesk/600.css",
      "/fonts/space-grotesk/700.css",
      "/fonts/space-mono/400.css",
      "/fonts/space-mono/700.css",
    ];
    expect(links(shell()).filter((link) => hasRel(link, "stylesheet")).map((link) => link.href)).toEqual(wanted);
    for (const href of wanted) expect(existsSync(join(dashboard, "public", href.slice(1))), href).toBe(true);
  });

  it("3 verifies every file digest", () => {
    const names = walk(fontDir);
    expect(names).toHaveLength(211);
    expect(names).toEqual(Object.keys(manifest.files).sort());
    for (const name of names) {
      expect(createHash("sha256").update(readFileSync(join(fontDir, name))).digest("hex"), name).toBe(manifest.files[name]);
    }
  });

  it("4 checks sheet declarations", () => {
    const sheets = walk(fontDir).filter((path) => path.endsWith(".css"));
    expect(sheets).toHaveLength(21);
    for (const name of sheets) {
      const css = readFileSync(join(fontDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(weightProblems(css, name), name).toEqual([]);
      expect(css, name).not.toMatch(/@import\b/i);
      const urls = [...css.matchAll(/url\(\s*([^)]*?)\s*\)/gi)];
      expect(urls.length, name).toBeGreaterThan(0);
      for (const match of urls) {
        const url = match[1].replace(/^(['"])([\s\S]*)\1$/, "$2");
        expect(url, name).toMatch(/^\.\/files\/[^/]+$/);
        expect(existsSync(join(fontDir, name.split("/")[0], url)), url).toBe(true);
      }
      const families = [...css.matchAll(/font-family\s*:\s*([^;{}]+)/gi)];
      expect(families.length, name).toBeGreaterThan(0);
      for (const match of families) {
        expect(match[1].trim().replace(/^(['"])([\s\S]*)\1$/, "$2"), name).toBe(manifest.packages[name.split("/")[0]].family);
      }
      const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/gi)];
      expect(faces.length, name).toBeGreaterThan(0);
      for (const face of faces) expect(face[1], name).toMatch(/font-display\s*:\s*swap\s*(?:;|$)/i);
    }
    const heavy = readFileSync(join(fontDir, "space-mono/700.css"), "utf8");
    expect(weightProblems(heavy.replaceAll("-700-normal.", "-400-normal."), "space-mono/700.css")).not.toEqual([]);
    expect(weightProblems(heavy.replaceAll("font-weight: 700", "font-weight: 400"), "space-mono/700.css")).not.toEqual([]);
  });

  it("5 checks package licenses", () => {
    const wanted = ["bricolage-grotesque", "instrument-sans", "inter", "jetbrains-mono", "space-grotesk", "space-mono"];
    expect(Object.keys(manifest.packages).sort()).toEqual(wanted);
    expect(readdirSync(fontDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()).toEqual(wanted);
    for (const name of wanted) {
      const info = manifest.packages[name];
      expect(info.license).toBe("OFL-1.1");
      expect(info.name).toBe(`@fontsource/${name}`);
      expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
      const text = readFileSync(join(fontDir, name, "LICENSE"), "utf8");
      expect(text).toMatch(/^Copyright/);
      expect(text.split(/\r?\n/)).toContain("SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007");
    }
  });

  it("6 limits source requests", () => {
    const src = join(dashboard, "src");
    const found = walk(src).filter((name) => !name.split("/").includes("__tests__"))
      .filter((name) => hosts.some((host) => readFileSync(join(src, name), "utf8").includes(host)));
    for (const name of found) expect(["pages/LandingPage.tsx", "pages/EarnFromYourWorkPage.tsx"]).toContain(name);
  });
});
