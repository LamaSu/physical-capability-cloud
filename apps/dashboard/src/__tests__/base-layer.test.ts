// @vitest-environment node

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface CssRule {
  selector: string;
  body: string;
  children: CssRule[];
  parent?: CssRule;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function parseRules(source: string, parent?: CssRule): CssRule[] {
  const rules: CssRule[] = [];
  let start = 0;
  let quote = "";
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ";") {
      start = i + 1;
      continue;
    }
    if (char !== "{") continue;
    const opening = i;
    let depth = 1;
    while (depth > 0 && ++i < source.length) {
      const next = source[i];
      if (quote) {
        if (next === "\\") i += 1;
        else if (next === quote) quote = "";
      } else if (next === '"' || next === "'") {
        quote = next;
      } else if (next === "{") {
        depth += 1;
      } else if (next === "}") {
        depth -= 1;
      }
    }
    if (depth !== 0) throw new Error("Unclosed CSS rule");
    const rule: CssRule = {
      selector: source.slice(start, opening).trim().replace(/\s+/g, " "),
      body: source.slice(opening + 1, i),
      children: [],
      parent,
    };
    rule.children = parseRules(rule.body, rule);
    rules.push(rule);
    start = i + 1;
  }
  return rules;
}

function flatten(rules: CssRule[]): CssRule[] {
  return rules.flatMap((rule) => [rule, ...flatten(rule.children)]);
}

function declarations(rule: CssRule): Record<string, string> {
  const entries = rule.body.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const colon = part.indexOf(":");
    if (colon < 0) throw new Error("Missing CSS declaration");
    return [part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, " ")] as const;
  });
  expect(new Set(entries.map(([name]) => name)).size).toBe(entries.length);
  return Object.fromEntries(entries);
}

function oneRule(rules: CssRule[], selector: string): CssRule {
  const found = rules.filter((rule) => rule.selector === selector);
  expect(found, selector).toHaveLength(1);
  return found[0];
}

const css = stripComments(readFileSync(new URL("../index.css", import.meta.url), "utf8"));
const tokens = stripComments(readFileSync(new URL("../../../../packages/ui/src/styles/tokens.css", import.meta.url), "utf8"));
const app = stripComments(readFileSync(new URL("../App.tsx", import.meta.url), "utf8"));
const rules = parseRules(css);
const allRules = flatten(rules);

describe("base colours and motion", () => {
  it("uses canvas and ink on html", () => {
    expect(declarations(oneRule(rules, "html"))).toEqual({
      "background-color": "var(--pcc-canvas)",
      color: "var(--pcc-ink)",
      "font-family": "var(--font-sans)",
    });
  });

  it("places keyboard focus in the base layer", () => {
    const focusRules = allRules.filter((rule) => rule.selector.includes(":focus-visible"));
    expect(focusRules).toHaveLength(1);
    const focus = oneRule(focusRules, ":focus-visible");
    expect(focus.parent).toBeDefined();
    expect(focus.parent?.selector).toBe("@layer base");
    expect(focus.parent?.parent).toBeUndefined();
    expect(rules).toContain(focus.parent);
    expect(declarations(focus)).toEqual({
      outline: "2px solid var(--pcc-focus)",
      "outline-offset": "2px",
    });
  });

  it("uses highlight colours for selected text", () => {
    const focus = oneRule(allRules, ":focus-visible");
    const selection = oneRule(allRules, "::selection");
    expect(selection.parent).toBe(focus.parent);
    expect(selection.parent?.selector).toBe("@layer base");
    expect(selection.parent?.parent).toBeUndefined();
    expect(declarations(selection)).toEqual({
      "background-color": "var(--pcc-highlight)",
      color: "var(--pcc-highlight-ink)",
    });
  });

  it("uses line colours for the scrollbar", () => {
    expect(declarations(oneRule(rules, "::-webkit-scrollbar-thumb"))).toMatchObject({
      background: "var(--pcc-line-strong)",
    });
    expect(declarations(oneRule(rules, "::-webkit-scrollbar-thumb:hover"))).toMatchObject({
      background: "var(--pcc-ink-3)",
    });
  });

  it("reduces motion outside layers", () => {
    expect(css.match(/prefers-reduced-motion/g)).toHaveLength(1);
    const media = oneRule(allRules, "@media (prefers-reduced-motion: reduce)");
    expect(media.parent).toBeUndefined();
    expect(rules).toContain(media);
    const universal = media.children.filter((rule) => {
      const selectors = rule.selector.split(",").map((selector) => selector.trim());
      return selectors.length === 3 && ["*", "*::before", "*::after"].every((selector) => selectors.includes(selector));
    });
    expect(universal).toHaveLength(1);
    expect(declarations(universal[0])).toEqual({
      "animation-duration": "0.01ms !important",
      "animation-iteration-count": "1 !important",
      "transition-duration": "0.01ms !important",
    });
    expect(declarations(oneRule(media.children, ".holo-card"))).toMatchObject({ transform: "none !important" });
    oneRule(media.children, "@keyframes holo-drift");
    oneRule(media.children, "@keyframes cursor-blink");
  });

  it("holds reduced motion frames constant", () => {
    const media = oneRule(allRules, "@media (prefers-reduced-motion: reduce)");
    const drift = oneRule(media.children, "@keyframes holo-drift");
    expect(drift.children).toHaveLength(1);
    expect(drift.children[0].selector).toBe("0%, 100%");
    expect(declarations(drift.children[0])).toEqual({ "background-position": "50% 50%" });
    const blink = oneRule(media.children, "@keyframes cursor-blink");
    expect(blink.children).toHaveLength(1);
    expect(blink.children[0].selector).toBe("0%, 100%");
    expect(declarations(blink.children[0])).toEqual({ opacity: "1" });
  });

  it("defines every base colour variable", () => {
    const rootNames = new Set(Object.keys(declarations(oneRule(parseRules(tokens), ":root"))));
    const used = [...css.matchAll(/var\((--pcc-[a-z0-9-]+)\)/g)].map((match) => match[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(rootNames.has(name), name).toBe(true);
  });

  it("follows the visitor motion setting", () => {
    expect(app).toMatch(/import\s*\{\s*MotionConfig\s*\}\s*from\s*"framer-motion"\s*;/);
    const returned = app.match(/export function App\(\)\s*\{\s*return\s*\(([\s\S]*?)\);\s*\}/);
    expect(returned).not.toBeNull();
    const tree = returned![1].trim();
    expect(tree).toMatch(/^<MotionConfig reducedMotion="user">\s*<Sentry\.ErrorBoundary\b/);
    expect(tree).toMatch(/<\/Sentry\.ErrorBoundary>\s*<\/MotionConfig>$/);
  });
});
