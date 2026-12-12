// @vitest-environment node

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

const tokenPath = fileURLToPath(new URL("../../../../packages/ui/src/styles/tokens.css", import.meta.url));
const tokens = readFileSync(tokenPath, "utf8");
const dashboard = readFileSync(new URL("../index.css", import.meta.url), "utf8");
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

function themeBody(css: string): string {
  const blocks = [...stripComments(css).matchAll(/@theme(?:\s+inline)?\s*\{([^{}]*)\}/g)];
  expect(blocks).toHaveLength(1);
  return blocks[0][1];
}

function tokenMap(): Array<[string, string]> {
  const entries = [...themeBody(tokens).matchAll(/--color-([a-z0-9-]+):\s*var\(--pcc-([a-z0-9-]+)\);/g)];
  expect(entries.length).toBeGreaterThan(0);
  return entries.map((entry) => [entry[1], entry[2]]);
}

describe("token wiring", () => {
  it("imports tokens after Tailwind", () => {
    const lines = dashboard.split("\n");
    const tokenImport = '@import "@pcc/ui/tokens.css";';
    expect(lines.filter((line) => line === tokenImport)).toHaveLength(1);
    expect(lines[lines.indexOf(tokenImport) - 1]).toBe('@import "tailwindcss";');
  });

  it("resolves the token source", () => {
    const resolved = createRequire(import.meta.url).resolve("@pcc/ui/tokens.css");
    expect(existsSync(resolved)).toBe(true);
    expect(realpathSync(resolved)).toBe(realpathSync(tokenPath));
  });

  it("keeps theme names distinct", () => {
    const names = new Set([...themeBody(dashboard).matchAll(/(--color-[a-z0-9-]+)\s*:/g)].map((entry) => entry[1]));
    const clashes = tokenMap().map(([name]) => `--color-${name}`).filter((name) => names.has(name));
    expect(clashes).toEqual([]);
  });

  it("uses runtime variables in utilities", async () => {
    const candidates: Array<[string, string]> = tokenMap().map(([name, token]) => [`bg-${name}`, token]);
    for (const [utility, token] of [
      ["text", "ink"],
      ["text", "ink-3"],
      ["border", "line"],
      ["border", "line-strong"],
      ["outline", "focus"],
    ]) candidates.push([`${utility}-${token}`, token]);
    const compiler = await compile(`${tokens}\n@tailwind utilities;`);
    const output = compiler.build(candidates.map(([candidate]) => candidate));
    for (const [candidate, token] of candidates) {
      const rules = [...output.matchAll(new RegExp(`\\.${candidate}\\s*\\{([^{}]*)\\}`, "g"))];
      expect(rules, candidate).toHaveLength(1);
      expect(rules[0][1], candidate).toContain(`var(--pcc-${token})`);
    }
    expect(output).not.toContain("var(--color-");
  });
});
