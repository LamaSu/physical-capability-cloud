// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dashboard = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(dashboard, path), "utf8");
const css = read("src/pages/LoginPage.css");
const page = read("src/pages/LoginPage.tsx");
const index = read("src/index.css");
const landing = read("public/landing.html");
const picture = read("public/login/mirror.svg");
type Rule = { head: string; body: string; children: Rule[]; block: boolean };

function split(text: string, delimiter: string): string[] {
  const result: string[] = [];
  let start = 0, depth = 0, quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === delimiter && depth === 0) { result.push(text.slice(start, i).trim()); start = i + 1; }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

function parse(text: string): Rule[] {
  text = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const result: Rule[] = [];
  let start = 0, depth = 0, opening = -1, quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "{") { if (depth++ === 0) opening = i; }
    else if (ch === "}") {
      if (--depth < 0) throw new Error("Unexpected closing brace");
      if (depth === 0) {
        const head = text.slice(start, opening).trim();
        const body = text.slice(opening + 1, i).trim();
        result.push({ head, body, children: head.startsWith("@") ? parse(body) : [], block: true });
        start = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      result.push({ head: text.slice(start, i).trim(), body: "", children: [], block: false });
      start = i + 1;
    }
  }
  if (depth !== 0 || text.slice(start).trim()) throw new Error("Unfinished stylesheet");
  return result;
}

const styles = (items: Rule[]): Rule[] => items.flatMap((entry) => !entry.head.startsWith("@") ? [entry]
  : /^@media\s/.test(entry.head) ? entry.children.filter((child) => !child.head.startsWith("@")) : []);
const selectors = (entry: Rule) => split(entry.head, ",");
const declarations = (entry: Rule) => split(entry.body, ";").map((item) => {
  const colon = item.indexOf(":");
  if (colon < 1) throw new Error("Invalid declaration");
  return [item.slice(0, colon).trim().toLowerCase(), item.slice(colon + 1).trim()] as const;
});
const norm = (text: string) => text.toLowerCase().replace(/\s*!important\s*$/, "").trim();
const rawValue = (entry: Rule, name: string) => declarations(entry).filter(([key]) => key === name).at(-1)?.[1];
const value = (entry: Rule, name: string) => {
  const found = rawValue(entry, name);
  return found === undefined ? undefined : norm(found);
};
const compact = (text: string) => text.replace(/\s/g, "");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const effective = (entry: Rule) => [...new Map(declarations(entry).map(([key, text]) => [key, norm(text)])).entries()];
const flatten = (items: Rule[]): Rule[] => items.flatMap((entry) => [entry, ...flatten(entry.children)]);
const root = ".login-page";
const prefix = root + " ";
const wallet = prefix + ".login-wallet > div > button";

function sheet(text: string) {
  const rules = parse(text);
  const top = rules.filter((entry) => !entry.head.startsWith("@"));
  const media = rules.filter((entry) => /^@media\s/.test(entry.head));
  const frames = rules.filter((entry) => /^@keyframes\s/.test(entry.head));
  const styled = styles(rules);
  const getValue = (wanted: string | string[], name: string, entries = top) => {
    const list = typeof wanted === "string" ? [wanted] : wanted;
    return entries.filter((entry) => same(selectors(entry), list) && value(entry, name) !== undefined)
      .map((entry) => value(entry, name)!).at(-1);
  };
  const vars = Object.fromEntries(top.filter((entry) => same(selectors(entry), [root]))
    .flatMap((entry) => effective(entry).filter(([key]) => key.startsWith("--"))));
  return { rules, top, media, frames, styled, getValue, vars };
}

function parts(text: string): string[] {
  const result: string[] = [];
  let start = 0, depth = 0, quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (/\s/.test(ch) && depth === 0) { if (i > start) result.push(text.slice(start, i)); start = i + 1; }
  }
  if (text.length > start) result.push(text.slice(start));
  return result;
}

const number = (text: string) => {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([a-z%]*)$/i.exec(text);
  return match ? { amount: Number(match[1]), unit: match[2].toLowerCase() } : undefined;
};
type Colour = [number, number, number, number];
function colour(text: string | undefined, vars: Record<string, string>, visited: string[] = []): Colour {
  if (text === undefined) throw new Error("Missing colour");
  text = text.trim().toLowerCase();
  const variable = /^var\(\s*(--[\w-]+)\s*\)$/.exec(text);
  if (variable) {
    const name = variable[1];
    if (visited.includes(name) || !(name in vars)) throw new Error("Unknown colour property: " + name);
    return colour(vars[name], vars, [...visited, name]);
  }
  if (/^#[\da-f]{3}$/.test(text)) return [...text.slice(1)].map((ch) => parseInt(ch + ch, 16)).concat(1) as Colour;
  if (/^#[\da-f]{6}$/.test(text)) return [parseInt(text.slice(1, 3), 16), parseInt(text.slice(3, 5), 16), parseInt(text.slice(5, 7), 16), 1];
  const match = /^(rgb|rgba)\(([^)]*)\)$/.exec(text);
  if (match) {
    const tokens = match[2].split(",").map((token) => token.trim());
    if (tokens.length !== (match[1] === "rgba" ? 4 : 3) || tokens.some((token) => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token))) {
      throw new Error("Invalid colour channels");
    }
    const channels = tokens.map(Number);
    const alpha = channels[3] ?? 1;
    if (channels.slice(0, 3).some((channel) => channel < 0 || channel > 255) || alpha < 0 || alpha > 1) throw new Error("Colour out of range");
    return [channels[0], channels[1], channels[2], alpha];
  }
  throw new Error("Unsupported colour: " + text);
}
const over = (top: Colour, bottom: Colour): Colour => [
  top[0] * top[3] + bottom[0] * (1 - top[3]),
  top[1] * top[3] + bottom[1] * (1 - top[3]),
  top[2] * top[3] + bottom[2] * (1 - top[3]), 1,
];
const luminance = (c: Colour) => {
  const channel = (value: number) => { const s = value / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4; };
  return .2126 * channel(c[0]) + .7152 * channel(c[1]) + .0722 * channel(c[2]);
};
const contrast = (a: Colour, b: Colour) => {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
};

function scoped(selector: string): boolean {
  if (!selector.startsWith(root)) return false;
  let i = root.length;
  while (selector[i] === ":") {
    const pseudo = /^::?[A-Za-z-]+/.exec(selector.slice(i));
    if (!pseudo) return false;
    i += pseudo[0].length;
    if (selector[i] === "(") {
      let depth = 0, quote = "";
      do {
        const ch = selector[i++];
        if (ch === "\\") { i++; continue; }
        if (quote) { if (ch === quote) quote = ""; continue; }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
      } while (i < selector.length && depth > 0);
      if (depth !== 0 || quote) return false;
    }
  }
  const rest = selector.slice(i);
  if (!rest) return true;
  const next = rest.trimStart()[0];
  if (!next || "+~|,".includes(next)) return false;
  return next === ">" || /^\s/.test(rest);
}

function scopeProblems(text: string): string[] {
  const s = sheet(text), problems: string[] = [];
  for (const entry of s.rules.filter((rule) => rule.head.startsWith("@"))) {
    if (!/^@(media|keyframes)\s/.test(entry.head) || !entry.block) problems.push("Invalid at-rule: " + entry.head);
  }
  for (const media of s.media) for (const child of media.children) {
    if (child.head.startsWith("@")) problems.push("Nested at-rule: " + child.head);
  }
  if (!s.styled.length) problems.push("Missing style rules");
  for (const entry of s.styled) for (const selector of selectors(entry)) {
    if (!scoped(selector)) problems.push("Unconfined selector: " + selector);
  }
  return problems;
}

const transforms = ["none", "translatey(-3px)", "translatex(5px)", "rotate(90deg)", "rotate(45deg)"];
const frameTransforms = ["none", "rotate(360deg)", "translatey(18px)"];
const overlays = [[root + "::after"], [prefix + ".login-side::after"], [prefix + ".login-stage::after"]];
const noPlacement = ["position", "z-index", "width", "height", "top", "right", "bottom", "left"];
const forbidden = ["clip", "clip-path", "mask", "mask-image", "content-visibility", "text-indent", "zoom", "scale", "translate", "rotate",
  "contain", "font-size-adjust", "text-size-adjust", "-webkit-text-size-adjust"];
function leastSize(text: string, vars: Record<string, string>, depth = 0): number | undefined {
  const n = number(text);
  if (n?.unit === "rem") return n.amount;
  if (n?.unit === "px") return n.amount / 16;
  const variable = /^var\(\s*(--[\w-]+)\s*\)$/.exec(text);
  if (variable) return depth < 8 && variable[1] in vars ? leastSize(norm(vars[variable[1]]), vars, depth + 1) : undefined;
  const call = /^(clamp|max)\(([\s\S]*)\)$/.exec(text);
  if (!call) return undefined;
  const args = split(call[2], ",");
  if (call[1] === "clamp") return args.length === 3 ? leastSize(args[0], vars, depth) : undefined;
  const known = args.map((arg) => leastSize(arg, vars, depth)).filter((size): size is number => size !== undefined);
  return known.length ? Math.max(...known) : undefined;
}
function controlProblems(text: string): string[] {
  const s = sheet(text), problems: string[] = [];
  for (const entry of s.styled) {
    const list = selectors(entry), props = declarations(entry).map(([key, val]) => [key, norm(val)] as const);
    const add = (reason: string) => problems.push(entry.head + ": " + reason);
    for (const [key, val] of props) {
      if (key === "font-size") {
        const least = leastSize(val, s.vars);
        if (least === undefined || least < .66) add("Small text size");
      }
      if (same(list, overlays[0]) && key === "opacity") {
        const opacity = number(val);
        if (!opacity || opacity.unit !== "" || opacity.amount > .1) add("Grain opacity");
      }
      if (overlays.some((overlay) => same(overlay, list)) && key === "pointer-events" && val !== "none") add("Overlay pointer");
    }
    if (list.includes(overlays[2][0])) for (const [key, val] of props) {
      if (key === "height") {
        const height = number(val);
        if (!height || height.unit !== "%" || height.amount <= 0 || height.amount > 10) add("Stage veil height");
      }
      if (key === "inset" && val !== "auto 0 0") add("Stage veil inset");
      if (["top", "right", "bottom", "left", "width"].includes(key)) add("Stage veil placement");
    }
    if (list.every((selector) => parts(selector).at(-1)!.includes("::"))) {
      if (!overlays.some((overlay) => same(overlay, list)) && props.some(([key]) => noPlacement.includes(key) || key.startsWith("inset"))) add("Placed pseudo-element");
      if (same(list, overlays[0])) {
        const opacity = number(value(entry, "opacity") ?? "");
        if (!opacity || opacity.unit !== "" || opacity.amount > .1) add("Grain opacity");
      }
      if (same(list, overlays[1]) && props.some(([key]) => key.startsWith("background"))) add("Frame background");
      continue;
    }
    for (const [key, val] of props) {
      const n = number(val);
      if (key === "display" && val === "none") add("Removed display");
      else if (key === "visibility" && ["hidden", "collapse"].includes(val)) add("Removed visibility");
      else if (key === "opacity" && (!n || !["", "%"].includes(n.unit) || n.amount / (n.unit === "%" ? 100 : 1) < .5)) add("Low opacity");
      else if (key === "pointer-events" && val === "none") add("Lost pointer");
      else if (["top", "right", "bottom", "left"].includes(key) || key.startsWith("inset")) {
        if (val.includes("(")) add("Computed offset");
        for (const part of parts(val)) {
          const offset = number(part);
          if (!(part === "auto" || (offset && ((offset.unit === "" && offset.amount === 0)
            || (offset.unit === "px" && offset.amount >= -4 && offset.amount <= 4))))) add("Remote offset");
        }
      } else if (key === "transform" && !transforms.includes(val)) add("Unlisted transform");
      else if (key === "position" && !["relative", "absolute"].includes(val)) add("Unlisted position");
      else if (forbidden.includes(key)) add("Forbidden property: " + key);
      else if (["width", "height", "max-width", "max-height"].includes(key) && n?.amount === 0) add("Zero dimension");
      else if (key === "z-index" && n && n.amount < 0) add("Negative layer");
      else if (key.startsWith("margin")) {
        const rest = val.replace(/var\(\s*--[\w-]+\s*\)/g, "");
        if (/[-(]/.test(rest)) add("Computed or negative margin");
        for (const part of parts(rest)) {
          const margin = number(part);
          if (!(part === "auto" || (margin && ((margin.unit === "" && margin.amount === 0)
            || (margin.unit === "px" && margin.amount <= 32)
            || (["rem", "em"].includes(margin.unit) && margin.amount <= 2))))) add("Large margin");
        }
      } else if (key.startsWith("overflow") && key !== "overflow-wrap" && /\b(hidden|clip)\b/.test(val)
        && ![[prefix + ".login-side"], [prefix + ".login-stage"]].some((allowed) => same(list, allowed))) add("Cut content");
    }
  }
  for (const overlay of overlays) {
    const entry = s.top.filter((rule) => same(selectors(rule), overlay)).at(-1);
    if (!entry || value(entry, "pointer-events") !== "none") problems.push("Overlay pointer: " + overlay[0]);
  }
  return problems;
}

function fontProblems(text: string): string[] {
  const s = sheet(text), problems: string[] = [];
  const arrow = prefix + ".login-arr";
  const own = s.styled.filter((entry) => same(selectors(entry), [arrow]));
  if (own.length !== 1 || !s.top.includes(own[0])) problems.push("Arrow rule count or level");
  for (const entry of s.styled) {
    const props = declarations(entry);
    const add = (reason: string) => problems.push(entry.head + ": " + reason);
    for (const [key, val] of props) {
      if (key === "font") add("Font shorthand");
      if (key === "font-family" && !["var(--display)", "var(--sans)", "var(--mono)"].includes(val)) add("Unlisted family");
      if (key === "content" && !['""', '"+"'].includes(val)) add("Generated text");
    }
    if (!selectors(entry).some((selector) => selector.includes(".login-arr"))) continue;
    if (!same(selectors(entry), [arrow])) {
      if (!props.length || props.some(([key]) => key !== "transform")) add("Arrow properties");
      continue;
    }
    for (const key of ["width", "height", "background"]) {
      const values = props.filter(([name]) => name === key).map(([, val]) => val);
      if (values.length !== 1) { add("Arrow declaration count: " + key); continue; }
      if (key === "background") {
        const background = values[0].toLowerCase();
        if (!background.includes("currentcolor") || background.includes("url(")) add("Arrow drawing");
      } else {
        const size = number(values[0]);
        if (!size || size.amount <= 0) add("Arrow dimension");
      }
    }
    if (props.some(([key]) => key.startsWith("background") && key !== "background")) add("Arrow background property");
  }
  return problems;
}

const classNames = `login-agent login-arr login-box login-brand login-btn login-btn-do login-code login-col login-copy
login-copy-btn login-copy-for login-door login-door-alt login-door-btn login-door-do login-door-name login-door-note
login-door-text login-doors login-error login-field login-field-label login-form login-help login-input login-label login-lead
login-lost-back login-lost-code login-lost-title login-main login-mirror login-mirror-img login-notice login-page login-paused
login-quiet login-quiet-line login-side login-signin login-spin login-stage
login-step login-tag login-title login-top login-wallet login-y`.split(/\s+/).sort();
const colourRules = [root, root + "::after", prefix + "::selection", prefix + ".login-brand", prefix + ".login-brand i",
  ...["label", "door-do", "door-alt", "door-alt:hover", "arr", "agent", "paused", "tag", "step", "copy", "copy-for", "code", "copy-btn", "copy-btn:hover", "help", "quiet-line", "quiet-line:hover", "lead", "field-label", "input", "input::placeholder", "input:disabled", "input:-webkit-autofill", "error", "btn-do", "btn-do[disabled]", "notice"].map((name) => prefix + ".login-" + name),
  wallet, wallet + ":hover", wallet + "[disabled]",
  ...["side", "stage::after", "title", "title .login-y", "lost-code", "lost-code i", "lost-title"].map((name) => prefix + ".login-" + name)];
const qualified = (names: string) => names.split(";").map((name) => prefix + name.trim());
const colourOwners: Record<string, string[]> = {
  color: [root, prefix + "::selection", ...qualified(`.login-brand; .login-brand i; .login-label; .login-door-do;
.login-door-alt; .login-paused; .login-tag; .login-step; .login-copy-for; .login-code; .login-copy-btn; .login-help;
.login-quiet-line; .login-quiet-line:hover; .login-lead; .login-field-label; .login-input; .login-input::placeholder;
.login-error; .login-btn-do; .login-btn-do[disabled]; .login-notice`), wallet, wallet + ":hover",
  ...qualified(".login-title; .login-title .login-y; .login-lost-code; .login-lost-code i; .login-lost-title")],
  background: [root, prefix + "::selection", ...qualified(`.login-door-do; .login-door-alt; .login-door-alt:hover; .login-arr; .login-agent;
.login-copy; .login-copy-btn; .login-copy-btn:hover; .login-input; .login-btn-do; .login-btn-do[disabled]`), wallet, wallet + ":hover",
  ...qualified(".login-side; .login-stage::after; .login-title")],
  "background-color": [],
  "background-image": [root + "::after"],
  "-webkit-text-fill-color": [prefix + ".login-input:-webkit-autofill"],
  opacity: [root + "::after", prefix + ".login-input::placeholder", prefix + ".login-input:disabled", wallet + "[disabled]"],
  filter: [],
  "mix-blend-mode": [root + "::after"],
};
type TextRow = [string, string, string[]];
const textRows: TextRow[] = [
  ["page", root, []], ["label", prefix + ".login-label", []],
  ["first door", prefix + ".login-door-do", [prefix + ".login-door-do"]],
  ["second door", prefix + ".login-door-alt", [prefix + ".login-door-alt"]],
  ["second hover", prefix + ".login-door-alt", [prefix + ".login-door-alt:hover"]],
  ["pause", prefix + ".login-paused", [prefix + ".login-agent"]],
  ["tag", prefix + ".login-tag", [prefix + ".login-agent"]],
  ["step", prefix + ".login-step", [prefix + ".login-agent"]],
  ["tool", prefix + ".login-copy-for", [prefix + ".login-agent", prefix + ".login-copy"]],
  ["code", prefix + ".login-code", [prefix + ".login-agent", prefix + ".login-copy"]],
  ["copy", prefix + ".login-copy-btn", [prefix + ".login-agent", prefix + ".login-copy", prefix + ".login-copy-btn"]],
  ["copy hover", prefix + ".login-copy-btn", [prefix + ".login-agent", prefix + ".login-copy", prefix + ".login-copy-btn:hover"]],
  ["agent help", prefix + ".login-help", [prefix + ".login-agent"]],
  ["form help", prefix + ".login-help", []], ["quiet", prefix + ".login-quiet-line", []],
  ["quiet hover", prefix + ".login-quiet-line:hover", []], ["lead", prefix + ".login-lead", []],
  ["field label", prefix + ".login-field-label", []],
  ["input", prefix + ".login-input", [prefix + ".login-input"]], ["error", prefix + ".login-error", []],
  ["connect", prefix + ".login-btn-do", [prefix + ".login-btn-do"]],
  ["resting connect", prefix + ".login-btn-do[disabled]", [prefix + ".login-btn-do[disabled]"]],
  ["notice", prefix + ".login-notice", []], ["wallet", wallet, [wallet]],
  ["wallet hover", wallet + ":hover", [wallet + ":hover"]],
  ["name", prefix + ".login-title", [prefix + ".login-title"]],
  ["middle word", prefix + ".login-title .login-y", [prefix + ".login-title"]],
  ["digits", prefix + ".login-lost-code", []], ["middle digit", prefix + ".login-lost-code i", []],
  ["missing page", prefix + ".login-lost-title", []], ["brand", prefix + ".login-brand", []],
  ["dot", prefix + ".login-brand i", []], ["selection", prefix + "::selection", [prefix + "::selection"]],
];

function textProblems(text: string): string[] {
  const s = sheet(text), problems: string[] = [], seen: string[] = [];
  const properties = Object.keys(colourOwners);
  for (const entry of s.styled) {
    const coloured = declarations(entry).filter(([key]) => properties.includes(key));
    if (!coloured.length) continue;
    const list = selectors(entry);
    if (!s.top.includes(entry) || list.length !== 1 || !colourRules.includes(list[0])) problems.push("Unlisted colour rule: " + entry.head);
    else if (seen.includes(list[0])) problems.push("Repeated colour rule: " + list[0]);
    else seen.push(list[0]);
    if (coloured.some(([, val]) => /!important/i.test(val))) problems.push("Forced colour: " + entry.head);
  }
  for (const selector of colourRules) if (!seen.includes(selector)) problems.push("Missing colour rule: " + selector);
  for (const property of properties) {
    const owners = s.top.filter((entry) => selectors(entry).length === 1 && value(entry, property) !== undefined).map((entry) => selectors(entry)[0]);
    if (!same(owners, colourOwners[property])) problems.push("Colour owners: " + property);
  }
  if (compact(s.getValue(prefix + ".login-input:-webkit-autofill", "-webkit-text-fill-color") ?? "") !== compact(s.getValue(prefix + ".login-input", "color") ?? "missing")) problems.push("Autofill colour");
  try {
    const ground = colour(s.getValue(root, "background"), s.vars);
    if (ground[3] !== 1) problems.push("Ground alpha");
    for (const [name, selector, layers] of textRows) {
      let behind = ground;
      for (const layer of layers) behind = over(colour(s.getValue(layer, "background"), s.vars), behind);
      if (contrast(over(colour(s.getValue(selector, "color"), s.vars), behind), behind) < 4.5) problems.push("Text contrast: " + name);
    }
    const fill = over(colour(s.getValue(prefix + ".login-input", "background"), s.vars), ground);
    const placeholder = colour(s.getValue(prefix + ".login-input::placeholder", "color"), s.vars);
    const opacity = number(s.getValue(prefix + ".login-input::placeholder", "opacity") ?? "1");
    if (!opacity || !["", "%"].includes(opacity.unit)) throw new Error("Invalid placeholder opacity");
    placeholder[3] *= opacity.amount / (opacity.unit === "%" ? 100 : 1);
    if (contrast(over(placeholder, fill), fill) < 4.5) problems.push("Placeholder contrast");
  } catch (error) { problems.push(String(error)); }
  return problems;
}

const time = (token: string) => {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(ms|s)$/.exec(token);
  return match ? Number(match[1]) / (match[2] === "ms" ? 1000 : 1) : undefined;
};
const animationOf = (text: string) => {
  const tokens = parts(text);
  return { name: tokens[0], times: tokens.map(time).filter((entry): entry is number => entry !== undefined), others: tokens.slice(1) };
};
const animations: [string, string[]][] = [
  ["login-ground", [root]], ["login-spin", [prefix + ".login-spin"]],
  ["login-rise", qualified(".login-label; .login-doors; .login-quiet; .login-title; .login-lost-code; .login-lost-title; .login-lost-back; .login-mirror-img")],
];
function entranceProblems(text: string): string[] {
  const s = sheet(text), problems: string[] = [];
  const declared = new Map<string, Set<string>>();
  for (const frame of s.frames) {
    const name = frame.head.slice("@keyframes".length).trim(), seen = new Map<string, Map<string, string>>();
    for (const stop of frame.children) {
      if (!["from", "to"].includes(stop.head) || seen.has(stop.head)) problems.push("Invalid stop: " + name);
      const props = new Map(effective(stop));
      seen.set(stop.head, props);
      for (const [key, val] of props) {
        if (!["opacity", "transform", "background-color"].includes(key)) problems.push("Stop property: " + key);
        if (key === "transform" && !frameTransforms.includes(val)) problems.push("Stop transform: " + name);
        if (key === "background-color" && (name !== "login-ground" || stop.head !== "from")) problems.push("Stop background: " + name);
      }
    }
    const names = new Set([...seen.values()].flatMap((props) => [...props.keys()]));
    declared.set(name, names);
    if (names.has("opacity") && (!seen.get("from")?.has("opacity") || seen.get("to")?.get("opacity") !== "1")) problems.push("Unfinished opacity: " + name);
  }
  for (const entry of s.styled) for (const [key, val] of effective(entry)) {
    if (key === "animation") {
      if (val === "none") continue;
      if (split(val, ",").length !== 1) { problems.push("Multiple animations: " + entry.head); continue; }
      const { name, times, others } = animationOf(val);
      if (times.length < 1 || times.length > 2) problems.push("Animation times: " + entry.head);
      if (others.some((token) => ["reverse", "alternate-reverse", "paused"].includes(token))) problems.push("Animation direction: " + entry.head);
      if (name !== "login-spin" && others.some((token) => ["infinite", "alternate"].includes(token) || number(token)?.unit === "")) problems.push("Animation repetition: " + entry.head);
      const props = declared.get(name);
      if ((props?.has("opacity") || props?.has("background-color")) && (times[0] > 2 || (times[1] ?? 0) > 1)) problems.push("Long entrance: " + entry.head);
    } else if (key === "animation-delay") {
      const delay = time(val);
      if (delay === undefined || delay > 1) problems.push("Entrance delay: " + entry.head);
    } else if (key.startsWith("animation-")) problems.push("Animation property: " + key);
  }
  const animated = s.top.filter((entry) => value(entry, "animation") !== undefined)
    .map((entry) => [animationOf(value(entry, "animation")!).name, selectors(entry)]);
  if (!same(animated, animations)) problems.push("Animation owners");
  for (const entry of s.styled.filter((rule) => !s.top.includes(rule))) {
    if (value(entry, "animation") !== undefined && value(entry, "animation") !== "none") problems.push("Media animation");
  }
  return problems;
}

const s = sheet(css);
describe("login appearance", () => {
  it("a confines selectors", () => {
    expect(scopeProblems(css)).toEqual([]);
    for (const selector of [root, root + "::after", prefix + ".login-wallet > div > button", prefix + "> main", root + ":not(.x) .y", prefix + ".a + .b", prefix + ".a ~ .b", prefix + "::selection", prefix + "a:focus-visible", prefix + "*::before"]) expect(scoped(selector), selector).toBe(true);
    for (const selector of [prefix + "+ *", prefix + "~ div", root + ":not(.x) + div", root + ":not(.x)~div", root + "::after + div", root + ":is(.a, .b) ~ p", root + "x .a", root + ".x .a", root + "[data-x] .a", "html " + root, ".login-box", "* " + root]) expect(scoped(selector), selector).toBe(false);
    for (const extra of ["@import 'other.css';", "@supports (display: grid) { .login-page p { color: red; } }", "@media (max-width: 900px) { @keyframes login-extra { to { opacity: 1; } } }"])
      expect(scopeProblems(css + "\n" + extra), extra).not.toEqual([]);
  });

  it("b pairs animation names", () => {
    const names = s.frames.map((entry) => entry.head.slice("@keyframes".length).trim());
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^login-/);
    const used: string[] = [];
    for (const entry of s.styled) {
      const val = value(entry, "animation");
      if (val === undefined) continue;
      for (const animation of split(val, ",")) {
        const name = parts(animation)[0];
        if (name !== "none") { expect(names).toContain(name); used.push(name); }
      }
    }
    for (const name of names) expect(used).toContain(name);
  });

  it("c matches homepage values", () => {
    const owners = s.styled.filter((entry) => declarations(entry).some(([key]) => key.startsWith("--")));
    expect(owners).toHaveLength(1);
    expect(selectors(owners[0])).toEqual([root]);
    const properties = effective(owners[0]).filter(([key]) => key.startsWith("--"));
    expect(properties.length).toBeGreaterThan(0);
    const home = parse(landing.match(/<style\b[^>]*>([\s\S]*?)<\/style>/i)![1]).find((entry) => entry.head === ":root")!;
    for (const [key, text] of properties) expect(compact(text), key).toBe(compact(value(home, key) ?? ""));
    for (const match of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/var\(\s*(--[\w-]+)/g)) expect(properties.map(([key]) => key)).toContain(match[1]);
  });

  it("d provides focus cues", () => {
    const outlined = s.styled.filter((entry) => value(entry, "outline") !== undefined && value(entry, "outline") !== "none");
    expect(outlined).toHaveLength(1);
    expect(s.top).toContain(outlined[0]);
    expect(selectors(outlined[0])).toEqual([prefix + "a:focus-visible", prefix + "button:focus-visible", prefix + "summary:focus-visible"]);
    expect(value(outlined[0], "outline")).toBe("2px solid var(--yellow)");
    expect(value(outlined[0], "outline-offset")).toBe("3px");
    const cleared = s.styled.filter((entry) => value(entry, "outline") === "none");
    expect(cleared).toHaveLength(1);
    expect(s.top).toContain(cleared[0]);
    expect(selectors(cleared[0])).toEqual([prefix + ".login-input:focus"]);
    const border = value(cleared[0], "border-color")!;
    expect(compact(border)).not.toBe(compact(parts(s.getValue(prefix + ".login-input", "border")!).at(-1)!));
    const edge = colour(border, s.vars);
    expect(edge[3]).toBe(1);
    expect(contrast(edge, colour(s.getValue(root, "background"), s.vars))).toBeGreaterThanOrEqual(3);
    const shadow = value(cleared[0], "box-shadow")!;
    expect(split(shadow, ",")).toHaveLength(1);
    const tokens = parts(shadow), lengths = tokens.filter((token) => /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:px|rem|em)?$/.test(token));
    const others = tokens.filter((token) => !lengths.includes(token));
    expect(lengths).toHaveLength(4);
    expect(others).toHaveLength(1);
    expect(number(lengths[3])!.amount).toBeGreaterThan(0);
    expect(colour(others[0], s.vars)[3]).toBeGreaterThanOrEqual(.25);
  });

  it("e honors motion preference", () => {
    const media = flatten(s.rules).filter((entry) => /^@media\s*\(prefers-reduced-motion\s*:\s*reduce\)$/.test(entry.head));
    expect(media).toHaveLength(1);
    expect(s.rules).toContain(media[0]);
    expect(media[0].children).toHaveLength(1);
    const entry = media[0].children[0];
    expect(selectors(entry)).toEqual([root, prefix + "*", prefix + "*::before", prefix + "*::after"]);
    expect(rawValue(entry, "animation")?.toLowerCase()).toBe("none !important");
    expect(rawValue(entry, "transition-duration")?.toLowerCase()).toBe(".01ms !important");
  });

  it("f pairs markup and selectors", () => {
    const sheetNames = new Set(s.styled.flatMap((entry) => [...entry.head.matchAll(/\.(login-[a-z0-9-]+)/g)].map((match) => match[1])));
    expect([...sheetNames].sort()).toEqual(classNames);
    const attrs = [...page.matchAll(/\bclassName\s*=\s*("[^"]*"|[^\s>]+)/g)];
    expect(attrs.length).toBeGreaterThan(0);
    const names = new Set<string>();
    for (const [, attr] of attrs) {
      expect(attr).toMatch(/^"login-[a-z0-9-]+(?: login-[a-z0-9-]+)*"$/);
      for (const name of attr.slice(1, -1).split(" ")) names.add(name);
    }
    expect([...names].sort()).toEqual(classNames);
    expect(page.split('import "./LoginPage.css";')).toHaveLength(2);
  });

  it("g shows no photograph and no arm", () => {
    expect(page).not.toContain("/landing/");
    expect(css).not.toContain("/landing/");
    expect(page.match(/<img\b/g)).toHaveLength(1);
    expect(page).toMatch(/<img\b[^>]*src="\/login\/mirror\.svg"/);
    expect(page.match(/<HoloSkills\b/g)).toHaveLength(1);
    expect(page).toContain('<HoloSkills without="ROBOTIC_ASSEMBLY" />');
  });

  it("h retains the shared utility", () => {
    const name = ["border", "t", "green", "400"].join("-");
    expect(index.split(/\r?\n/).filter((line) => line.startsWith("@source"))).toEqual([`@source inline("${name}");`]);
  });

  it("i preserves usable controls", () => {
    expect(controlProblems(css)).toEqual([]);
    const rejected = [
      '.login-page summary { display: none; }', '.login-page * { visibility: hidden; }',
      '.login-page::after { pointer-events: auto; }', '.login-page .login-doors { left: -99vw; }',
      '.login-page .login-doors { top: -5rem; position: relative; }', '.login-page .login-doors { inset: calc(-1 * 100vh) 0 0 0; }',
      '.login-page::before { content: ""; position: absolute; inset: 0; }',
      '.login-page .login-doors { position: absolute; left: 100vw; }',
      '.login-page .login-doors { left: 40px; position: relative; }',
      '.login-page .login-doors { top: 10%; position: relative; }',
      '.login-page .login-lead { margin-left: 200vw; }',
      '.login-page .login-lead { margin-top: 3rem; }',
      '.login-page .login-lead { margin: 0 50%; }',
      '.login-page .login-lead { font-size: 1px; }',
      '.login-page .login-lead { font-size: .01rem; }',
      '.login-page .login-lead { font-size: 60%; }',
      '.login-page .login-lead { font-size: clamp(.2rem, 1vw, 1rem); }',
      '.login-page .login-lead { font-size: max(.2rem, 3vw); }',
      '.login-page .login-lead { font-size: var(--nope); }',
      '.login-page .login-lead { font-size-adjust: .01; }',
      '.login-page .login-lead { -webkit-text-size-adjust: 1%; }',
      '.login-page .login-input::placeholder { font-size: 1px; }',
      '.login-page .login-code { white-space: nowrap; overflow: hidden; }',
      '.login-page .login-code { overflow-x: clip; }',
      '.login-page .login-code { contain: paint; }',
      '.login-page .login-lead { font-size: 1px !important; font-size: 1rem; }',
      '.login-page .login-doors { display: none !important; display: grid; }',
      '.login-page .login-doors { opacity: .2; }', '.login-page .login-doors { pointer-events: none; }',
      '.login-page .login-doors { font-size: 0rem; }', '.login-page .login-doors { transform: scale(.2); }',
      '.login-page .login-doors { position: fixed; }', '.login-page .login-doors { clip-path: circle(0); }',
      '.login-page .login-doors { width: 0px; }', '.login-page .login-doors { z-index: -1; }',
      '.login-page .login-doors { margin-left: -1px; }', '.login-page::after { opacity: .2; pointer-events: none; }',
      '.login-page .login-side::after { background: #000; pointer-events: none; }',
      '.login-page .login-stage::after { pointer-events: auto; }',
      '.login-page .login-stage::after { height: 100%; pointer-events: none; }',
      '.login-page .login-stage::after { height: 2rem; pointer-events: none; }',
      '.login-page .login-stage::after { inset: 0; pointer-events: none; }',
      '.login-page .login-stage::after { top: 0; pointer-events: none; }',
      '.login-page .login-stage > div { display: none; }',
      '.login-page .login-stage { pointer-events: none; }',
      '.login-page .login-doors { transform: scale(1.06); }',
    ];
    for (const extra of rejected) expect(controlProblems(css + "\n" + extra), extra).not.toEqual([]);
    for (const extra of [
      '.login-page .login-doors { left: -2px; position: relative; }', '.login-page .login-doors { opacity: .55; }',
      '.login-page .login-lead { font-size: .7rem; margin: 1rem auto 0; }',
      '.login-page .login-lead { font-size: max(.7rem, 2vw); }',
      '.login-page .login-stage::after { height: 10%; pointer-events: none; }',
    ]) expect(controlProblems(css + "\n" + extra), extra).toEqual([]);
  });

  it("j checks text contrast", () => {
    expect(textProblems(css)).toEqual([]);
    expect(Math.abs(contrast([255, 255, 255, 1], [0, 0, 0, 1]) - 21)).toBeLessThan(.01);
    expect(Math.abs(contrast([72, 99, 121, 1], [72, 99, 121, 1]) - 1)).toBeLessThan(.01);
    for (const extra of [
      '@media (max-width: 900px) { .login-page .login-help { color: #222; } }',
      '.login-page .login-box .login-help { color: #222; }', '.login-page .login-help, .login-page .login-top { color: #222; }',
      '.login-page * { color: #222; }', '.login-page p { color: #222; }', '.login-page .login-doors { opacity: .55; }',
    ]) expect(textProblems(css + "\n" + extra), extra).not.toEqual([]);
  });

  it("k stacks the narrow layout", () => {
    const media = s.media.filter((entry) => compact(entry.head.slice("@media".length)) === "(max-width:900px)");
    expect(media).toHaveLength(1);
    for (const block of flatten(s.rules).filter((entry) => /^@media\s/.test(entry.head))) {
      for (const match of block.head.matchAll(/max-width\s*:\s*([^)]*)\)/g)) {
        const width = number(match[1].trim());
        expect(width?.unit).toBe("px");
        expect(width!.amount).toBeGreaterThanOrEqual(900);
      }
    }
    const inside = (selector: string, property: string) => s.getValue(selector, property, media[0].children);
    expect(parts(inside(prefix + ".login-main", "grid-template-columns")!)).toHaveLength(1);
    expect(inside(prefix + ".login-side", "grid-row")).toBe("1");
    expect(inside(prefix + ".login-side", "grid-column")).toBe("1");
    expect(inside(prefix + ".login-col", "grid-row")).toBe("2");
    expect(inside(prefix + ".login-col", "grid-column")).toBe("1");
    for (const selector of [prefix + ".login-stage", prefix + ".login-mirror"]) {
      const height = inside(selector, "height");
      expect(height).toBeTruthy();
      expect(height).not.toBe("auto");
      expect(height).not.toMatch(/%$/);
      expect(number(height!)?.amount).not.toBe(0);
    }
    const stageRules = s.styled.filter((entry) => selectors(entry).some((selector) => selector.includes(".login-stage")));
    expect(stageRules.map(selectors)).toEqual([
      [prefix + ".login-stage"], [prefix + ".login-stage > div"], [prefix + ".login-stage::after"], [prefix + ".login-stage"],
    ]);
    for (const entry of stageRules.slice(0, 3)) expect(s.top).toContain(entry);
    expect(media[0].children).toContain(stageRules[3]);
    expect(value(stageRules[0], "position")).toBe("relative");
    expect(value(stageRules[0], "overflow")).toBe("hidden");
    expect(declarations(stageRules[1]).map(([key, val]) => [key, norm(val)]).sort()).toEqual([
      ["display", "block"], ["height", "auto"], ["inset", "0"], ["width", "auto"],
    ]);
    const owners = s.styled.filter((entry) => value(entry, "grid-template-columns") !== undefined);
    expect(owners).toHaveLength(2);
    expect(s.top).toContain(owners[0]);
    expect(selectors(owners[0])).toEqual([prefix + ".login-main"]);
    expect(parts(value(owners[0], "grid-template-columns")!)).toHaveLength(2);
    expect(media[0].children).toContain(owners[1]);
  });

  it("l finishes each entrance", () => {
    expect(entranceProblems(css)).toEqual([]);
    for (const extra of [
      '.login-page .login-doors { animation: login-rise 1s both; }',
      '@media (max-width: 900px) { .login-page .login-doors { animation: login-rise 1s both; } }',
      '@keyframes login-out { from { opacity: 1; } to { opacity: 0; } } .login-page .login-doors { animation: login-out 1s both; }',
      '@keyframes login-hide { to { visibility: hidden; } } .login-page .login-doors { animation: login-hide 1s both; }',
    ]) expect(entranceProblems(css + "\n" + extra), extra).not.toEqual([]);
  });

  it("m starts with the shell ground", () => {
    const clean = index.replace(/\/\*[\s\S]*?\*\//g, "");
    const forest = /--color-forest-900\s*:\s*([^;]+);/.exec(clean);
    expect(forest).not.toBeNull();
    const html = parse(clean).filter((entry) => same(selectors(entry), ["html"]));
    expect(html.length).toBeGreaterThan(0);
    expect(html.filter((entry) => value(entry, "background-color") !== undefined).map((entry) => value(entry, "background-color")).at(-1)).toBe("var(--color-forest-900)");
    const frames = s.frames.filter((entry) => entry.head.slice("@keyframes".length).trim() === "login-ground");
    expect(frames).toHaveLength(1);
    expect(frames[0].children.map((entry) => entry.head)).toEqual(["from"]);
    expect(effective(frames[0].children[0])).toEqual([["background-color", forest![1].trim().toLowerCase()]]);
    const animation = animationOf(s.getValue(root, "animation")!);
    expect(animation.name).toBe("login-ground");
    expect(animation.times).toHaveLength(1);
    expect(animation.times[0]).toBeLessThanOrEqual(1);
  });

  it("n keeps a plain local picture", () => {
    expect(picture.startsWith("<svg ")).toBe(true);
    expect(picture).toMatch(/^[\x00-\x7f]*$/);
    const lower = picture.toLowerCase();
    for (const word of ["<script", "<foreignobject", "<image", "<use", "href", "@import", "<style", "<!doctype", "<!entity", "javascript:", "<animate", "<set", "<animatetransform", "<animatemotion"]) expect(lower).not.toContain(word);
    expect(lower).not.toMatch(/\son[a-z]+\s*=/);
    const ids = new Set([...picture.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((match) => match[1]));
    for (const match of picture.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
      const target = (match[1] ?? match[2] ?? match[3]).trim();
      expect(target.startsWith("#")).toBe(true);
      expect(ids.has(target.slice(1))).toBe(true);
    }
    const title = "A person looks into a mirror. The mirror shows a cave man.";
    expect([...picture.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1])).toEqual([title]);
    const opening = picture.slice(0, picture.indexOf(">") + 1);
    expect(opening).toMatch(/\bwidth="512"[\s\S]*\bheight="452"/);
    expect(opening).toContain('viewBox="100 32 512 452"');
    expect(page.split("/login/mirror.svg")).toHaveLength(2);
    expect(page.split(title)).toHaveLength(2);
  });

  it("o checks fonts and drawing", () => {
    expect(fontProblems(css)).toEqual([]);
    for (const extra of [
      '.login-page .login-label { font-family: serif !important; }',
      '.login-page .login-label { font-family: serif; }',
      '.login-page .login-code { font-family: monospace; }',
      '.login-page .login-lead { font-family: Arial; }',
      '.login-page .login-lead { font-family: var(--sans), serif; }',
      '.login-page .login-lead { font-family: var(--mono) !important; }',
      '.login-page .login-lead { font-family: serif !important; font-family: var(--sans); }',
      '.login-page .login-lead { font: 700 1rem serif; }',
      '.login-page .login-arr::before { content: "\\2192"; }',
      '.login-page .login-lead::after { content: "x"; }',
      '.login-page .login-lead::before { content: attr(title); }',
      '.login-page .login-arr { background: none; }',
      '.login-page .login-arr { background-size: 0 0; }',
      '.login-page .login-door-btn .login-arr { background-size: 0 0; }',
      '@media (max-width: 900px) { .login-page .login-arr { height: .5rem; } }',
    ]) expect(fontProblems(css + "\n" + extra), extra).not.toEqual([]);
    for (const extra of [
      '.login-page .login-lead { font-family: var(--sans); }',
      '.login-page .login-door-alt:hover .login-arr { transform: translateX(5px); }',
    ]) expect(fontProblems(css + "\n" + extra), extra).toEqual([]);
  });
});
