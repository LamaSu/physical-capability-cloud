// @vitest-environment node

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PUBLIC = fileURLToPath(new URL("../../../public/", import.meta.url));
const LANDING_DIR = join(PUBLIC, "landing");
const CREDITS_PATH = "/landing/credits.html";

// Images in landing/ that are the site's own work, not a photo from outside: the
// social card is a screenshot of the home page itself. Every other image needs a row.
const OWN_IMAGES = new Set(["og-image.jpg"]);
const IMAGE_FILE = /\.(jpe?g|png|webp|avif|gif|tiff?|heic)$/i;

const live = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[\s\S]*?<\/script\s*>/gi, "");
const text = (html: string) => html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)]
  .map((m) => ({ href: m[1], label: text(m[2]), tag: m[0] }));

type Credit = { file: string; fileLinked: boolean; original?: string; author: string; licence?: string; changes: string };

function credits(html: string): Credit[] {
  return [...live(html).matchAll(/<section\b[^>]*\bclass="credit"[^>]*\bdata-file="([^"]*)"[^>]*>([\s\S]*?)<\/section>/gi)]
    .map((m) => {
      const body = m[2];
      const links = hrefs(body);
      const byClass = (name: string) => links.find((l) => new RegExp(`class="${name}"`).test(l.tag))?.href;
      const cell = (name: string) => text(body.match(new RegExp(`<dd\\b[^>]*class="${name}"[^>]*>([\\s\\S]*?)</dd>`, "i"))?.[1] ?? "");
      return {
        file: m[1],
        fileLinked: links.some((l) => l.href === `/${m[1]}`),
        original: byClass("original"),
        author: cell("author"),
        licence: byClass("licence"),
        changes: cell("changes"),
      };
    });
}

const creditsHtml = readFileSync(join(PUBLIC, CREDITS_PATH), "utf8");
const rows = credits(creditsHtml);

function missingCredits(dirFiles: string[], credited: Credit[]): string[] {
  return dirFiles
    .filter((name) => IMAGE_FILE.test(name) && !OWN_IMAGES.has(name))
    .filter((name) => !credited.some((c) => c.file === `landing/${name}`))
    .map((name) => `landing/${name}: no row on the credits page`);
}

describe("home page photo credits", () => {
  it("links the credits page from the home page's footer, without a script", () => {
    const landing = live(readFileSync(join(PUBLIC, "landing.html"), "utf8"));
    const footer = landing.match(/<footer\b[\s\S]*?<\/footer\s*>/i)?.[0] ?? "";
    const link = hrefs(footer).find((l) => l.href === CREDITS_PATH);
    expect(link?.label).toBe("credits");
    expect(text(footer)).toMatch(/Photos: [^·]+· credits/);
    expect(existsSync(join(PUBLIC, CREDITS_PATH))).toBe(true);
  });

  it("gives every photo in landing/ a complete row: its file, original, author, licence and changes", () => {
    expect(missingCredits(readdirSync(LANDING_DIR), rows)).toEqual([]);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(existsSync(join(PUBLIC, row.file)), row.file).toBe(true);
      expect(row.fileLinked, row.file).toBe(true);
      expect(row.original ?? "", row.file).toMatch(/^https:\/\/commons\.wikimedia\.org\/wiki\/File:\S+$/);
      expect(row.author, row.file).not.toBe("");
      expect(row.licence ?? "", row.file).toMatch(/^https:\/\/creativecommons\.org\/licenses\/[a-z-]+\/\d\.\d$/);
      expect(row.changes, row.file).toBe("cropped and recoloured");
    }
  });

  it("credits every photo the home page shows from landing/", () => {
    const landing = live(readFileSync(join(PUBLIC, "landing.html"), "utf8"));
    const shown = [...landing.matchAll(/<img\b[^>]*\bsrc="\/(landing\/[^"]+)"/gi)].map((m) => m[1]);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.filter((file) => !rows.some((c) => c.file === file))).toEqual([]);
  });

  it("refuses a photo that has no row, by its file name", () => {
    expect(missingCredits(["TEST_new-photo.jpg", "og-image.jpg", "notes.txt"], rows))
      .toEqual(["landing/TEST_new-photo.jpg: no row on the credits page"]);
  });

  it("says that the changed pictures may be used under their originals' licence", () => {
    expect(rows.some((r) => /\/by-sa\//.test(r.licence ?? ""))).toBe(true);
    expect(text(live(creditsHtml))).toContain("may be used under the same licence as their originals");
  });
});
