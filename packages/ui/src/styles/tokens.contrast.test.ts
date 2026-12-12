// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Block = { header: string; body: string };
type Entry = [string, string];
type Theme = "day" | "night";
type Themes = Record<Theme, Record<string, string>>;
type Pair = { foreground: string; background: string; theme?: Theme };
type Failure = Pair & { theme: Theme; ratio: number; minimum: number };

const source = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const tones = ["positive", "info", "caution", "critical", "neutral", "example"];
const names = [
  "canvas", "surface", "surface-sunken", "surface-hover", "overlay",
  "ink", "ink-2", "ink-3", "ink-inverse", "line", "line-strong",
  "accent", "accent-hover", "accent-press", "highlight", "highlight-ink", "focus",
  ...tones.flatMap((tone) => ["", "-fill", "-line"].map((suffix) => `tone-${tone}${suffix}`)),
  ...Array.from({ length: 6 }, (_, index) => `series-${index + 1}`),
];
const backgrounds = ["canvas", "surface", "surface-sunken", "surface-hover"];

function blocks(css: string): Block[] {
  let rest = css.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  const result: Block[] = [];
  while (rest) {
    const opening = /^([^{};]+)\{/.exec(rest);
    if (!opening) throw new Error(`Invalid token block: ${rest.slice(0, 60)}`);
    const start = opening[0].length;
    let depth = 1;
    let end = start;
    for (; end < rest.length && depth; end++) {
      if (rest[end] === "{") depth++;
      if (rest[end] === "}") depth--;
    }
    if (depth) throw new Error(`Unclosed token block: ${opening[1].trim()}`);
    result.push({ header: opening[1].trim(), body: rest.slice(start, end - 1) });
    rest = rest.slice(end).trim();
  }
  return result;
}

function declarations(body: string): Entry[] {
  const result: Entry[] = [];
  let rest = body.trim();
  while (rest) {
    const match = /^([\w-]+)\s*:\s*([^;{}]+);/.exec(rest);
    if (!match) throw new Error(`Invalid token declaration: ${rest.slice(0, 60)}`);
    result.push([match[1], match[2].trim()]);
    rest = rest.slice(match[0].length).trim();
  }
  return result;
}

const parsed = blocks(source);
const media = blocks(parsed[3].body);
const entries = [parsed[0], parsed[1], parsed[2], media[0]].map((block) => declarations(block.body));
const themes: Themes = {
  day: Object.fromEntries(entries[0].map(([name, value]) => [name.replace(/^--pcc-/, ""), value])),
  night: Object.fromEntries(entries[2].map(([name, value]) => [name.replace(/^--pcc-/, ""), value])),
};

function pairs(foregrounds: string[], surfaces: string[], theme?: Theme): Pair[] {
  return foregrounds.flatMap((foreground) => surfaces.map((background) => ({ foreground, background, theme })));
}

const mutedPairs = pairs(["ink-2", "ink-3"], backgrounds);
const textPairs: Pair[] = [
  ...pairs(["ink", "ink-2", "ink-3", "accent"], backgrounds),
  ...pairs(["ink-inverse"], ["accent", "accent-hover", "accent-press", "tone-critical"]),
  ...pairs(["highlight-ink"], ["highlight"]),
  ...tones.map((tone) => ({ foreground: `tone-${tone}`, background: `tone-${tone}-fill` })),
  ...pairs(["highlight"], backgrounds, "night"),
];
const nonTextPairs: Pair[] = [
  ...pairs(["line-strong", "focus"], backgrounds),
  ...pairs(Array.from({ length: 6 }, (_, index) => `series-${index + 1}`), ["canvas", "surface"]),
];
const decorative = ["overlay", "line", ...tones.map((tone) => `tone-${tone}-line`)];

function rgb(hex: string): number[] {
  if (!/^#[0-9A-F]{6}$/.test(hex)) throw new Error(`Invalid token colour: ${hex}`);
  return [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255);
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function failures(values: Themes, checks: Pair[], minimum: number): Failure[] {
  const result: Failure[] = [];
  for (const theme of ["day", "night"] as const) {
    for (const pair of checks) {
      if (pair.theme && pair.theme !== theme) continue;
      const ratio = contrast(values[theme][pair.foreground], values[theme][pair.background]);
      if (ratio < minimum) result.push({ ...pair, theme, ratio, minimum });
    }
  }
  return result;
}

function checkContrast(values: Themes, checks: Pair[], minimum: number): void {
  const found = failures(values, checks, minimum);
  const message = found.map(({ foreground, background, theme, ratio, minimum }) =>
    `${foreground} on ${background} in ${theme}: ${ratio.toFixed(2)}:1 < ${minimum}:1`).join("\n");
  expect(found, message).toEqual([]);
}

function hsl(hex: string): { hue: number; saturation: number } {
  const [r, g, b] = rgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return { hue: 0, saturation: 0 };
  const lightness = (max + min) / 2;
  const sector = max === r ? (g - b) / delta : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { hue: (sector * 60 + 360) % 360, saturation: delta / (1 - Math.abs(2 * lightness - 1)) };
}

function greenFailures(values: Themes): string[] {
  const result: string[] = [];
  for (const theme of ["day", "night"] as const) {
    const checks = [
      ...["", "-fill", "-line"].map((suffix) => `tone-positive${suffix}`),
      ...tones.filter((tone) => tone !== "positive").map((tone) => `tone-${tone}`),
    ];
    for (const name of checks) {
      const { hue, saturation } = hsl(values[theme][name]);
      const green = hue >= 100 && hue <= 170 && saturation >= 0.2;
      if (green !== name.startsWith("tone-positive")) {
        result.push(`${name} in ${theme}: hue ${hue.toFixed(2)}, saturation ${saturation.toFixed(2)}`);
      }
    }
  }
  return result;
}

describe("token contrast", () => {
  it("keeps the theme block order", () => {
    expect(parsed.map((block) => block.header)).toEqual([
      ":root", '[data-theme="light"]', '[data-theme="dark"]',
      "@media (prefers-color-scheme: dark)", "@theme inline",
    ]);
    expect(media.map((block) => block.header)).toEqual([":root:not([data-theme])"]);
  });

  it("keeps token names aligned", () => {
    for (const theme of entries) {
      const actual = theme.map(([name]) => name);
      expect(actual.every((name) => name.startsWith("--pcc-"))).toBe(true);
      expect(new Set(actual).size).toBe(actual.length);
      expect(actual).toEqual(names.map((name) => `--pcc-${name}`));
    }
    expect(entries[0]).toEqual(entries[1]);
    expect(entries[2]).toEqual(entries[3]);
  });

  it("uses colour values in each theme", () => {
    for (const theme of entries) {
      for (const [name, value] of theme) {
        expect(value, name).toMatch(name === "--pcc-overlay"
          ? /^rgba\(\d{1,3},\d{1,3},\d{1,3},\.\d+\)$/
          : /^#[0-9A-F]{6}$/);
      }
    }
  });

  it("maps every token to a utility", () => {
    const aliases: Record<string, string> = { "surface-sunken": "sunken", "surface-hover": "hover" };
    expect(declarations(parsed[4].body)).toEqual(names.map((name) => [
      `--color-${aliases[name] ?? name}`, `var(--pcc-${name})`,
    ]));
  });

  it("keeps text contrast", () => {
    checkContrast(themes, textPairs, 4.5);
  });

  it("keeps non-text contrast", () => {
    checkContrast(themes, nonTextPairs, 3);
  });

  it("accounts for every token", () => {
    const covered = new Set([
      ...[...textPairs, ...nonTextPairs].flatMap(({ foreground, background }) => [foreground, background]),
      ...decorative,
    ]);
    for (const theme of entries) {
      expect([...covered].sort()).toEqual(theme.map(([name]) => name.replace(/^--pcc-/, "")).sort());
    }
  });

  it("keeps muted text readable", () => {
    checkContrast(themes, mutedPairs, 4.5);
  });

  it("keeps the positive tone green", () => {
    const found = greenFailures(themes);
    expect(found, found.join("\n")).toEqual([]);
  });

  it("detects weaker muted contrast", () => {
    const changed: Themes = { ...themes, day: { ...themes.day, "ink-3": "#8A8D94" } };
    expect(failures(changed, textPairs, 4.5).map(({ foreground, background, theme }) =>
      `${foreground} on ${background} in ${theme}`)).toEqual(backgrounds.map((background) =>
      `ink-3 on ${background} in day`));
  });

  it("detects a blue positive tone", () => {
    const changed: Themes = { ...themes, night: { ...themes.night, "tone-positive": "#3B82F6" } };
    const found = greenFailures(changed);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("tone-positive in night");
  });
});
