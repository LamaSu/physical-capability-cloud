// PCC sections 2-3 and RFC 8785 sections 3.2.2-3.2.3.
// Parsing is separate from serialization: repeated names must not be lost.
export class Refusal extends Error {
  constructor(rule) {
    super(rule);
    this.rule = rule;
  }
}

const refuse = (rule) => { throw new Refusal(rule); };

function checkString(value) {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) refuse("lone-surrogate");
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      refuse("lone-surrogate");
    }
  }
}

function checkNumber(value) {
  if (!Number.isFinite(value)) refuse("number-not-finite");
  if (Math.abs(value) >= 9007199254740992) refuse("number-too-large");
}

export function parseInput(input) {
  let text;
  if (typeof input === "string") {
    text = input;
  } else {
    if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
      refuse("byte-order-mark");
    }
    try {
      // ignoreBOM keeps the decoded BOM visible; it does not permit it.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      refuse("utf8-malformed");
    }
  }
  if (text.charCodeAt(0) === 0xfeff) refuse("byte-order-mark");
  let at = 0;
  const whitespace = () => {
    while (at < text.length && /[\x20\x09\x0a\x0d]/.test(text[at])) at++;
  };
  const string = () => {
    const start = at++;
    while (at < text.length) {
      const c = text.charCodeAt(at++);
      if (c === 0x22) {
        let value;
        try { value = JSON.parse(text.slice(start, at)); }
        catch { refuse("not-json"); }
        checkString(value);
        return value;
      }
      if (c < 0x20) refuse("not-json");
      if (c === 0x5c) {
        const escape = text[at++];
        if (escape === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at, at + 4))) refuse("not-json");
          at += 4;
        } else if (!escape || !'"\\/bfnrt'.includes(escape)) {
          refuse("not-json");
        }
      }
    }
    refuse("not-json");
  };
  const value = () => {
    whitespace();
    const c = text[at];
    if (c === '"') return string();
    if (c === "{") {
      at++;
      const out = Object.create(null);
      const names = new Set();
      whitespace();
      if (text[at] === "}") { at++; return out; }
      while (true) {
        whitespace();
        if (text[at] !== '"') refuse("not-json");
        const key = string();
        if (names.has(key)) refuse("repeated-name");
        names.add(key);
        whitespace();
        if (text[at++] !== ":") refuse("not-json");
        out[key] = value();
        whitespace();
        const end = text[at++];
        if (end === "}") return out;
        if (end !== ",") refuse("not-json");
      }
    }
    if (c === "[") {
      at++;
      const out = [];
      whitespace();
      if (text[at] === "]") { at++; return out; }
      while (true) {
        out.push(value());
        whitespace();
        const end = text[at++];
        if (end === "]") return out;
        if (end !== ",") refuse("not-json");
      }
    }
    for (const [token, result] of [["null", null], ["true", true], ["false", false]]) {
      if (text.startsWith(token, at)) { at += token.length; return result; }
    }
    const token = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(at));
    if (!token) refuse("not-json");
    at += token[0].length;
    const result = Number(token[0]);
    checkNumber(result);
    return result;
  };
  const result = value();
  whitespace();
  if (at !== text.length) refuse("not-json");
  return result;
}

export function canonicalText(value) {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") {
    checkString(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    checkNumber(value);
    // RFC 8785 requires ECMAScript's shortest round-tripping number text.
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalText).join(",") + "]";
  // Array#sort compares UTF-16 code units, including surrogate pairs.
  return "{" + Object.keys(value).sort().map((key) => {
    checkString(key);
    return JSON.stringify(key) + ":" + canonicalText(value[key]);
  }).join(",") + "}";
}

// Input nested deeply enough throws RangeError from the stack instead of returning a refusal.
export function reference(input) {
  try {
    return { canonical: canonicalText(parseInput(input)) };
  } catch (error) {
    if (error instanceof Refusal) return { refused: error.rule };
    throw error;
  }
}
