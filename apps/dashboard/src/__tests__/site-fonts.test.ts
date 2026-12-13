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

describe("site fonts", () => {
  it("1 keeps shell requests local", () => {
    const html = shell();
    for (const host of hosts) expect(html).not.toContain(host);
    const rels = ["stylesheet", "preconnect", "dns-prefetch", "preload", "prefetch", "modulepreload"];
    for (const link of links(html)) {
      if (rels.some((rel) => hasRel(link, rel))) expect(link.href).toMatch(/^\/(?!\/)/);
    }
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
    for (const name of walk(fontDir).filter((path) => path.endsWith(".css"))) {
      const css = readFileSync(join(fontDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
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
