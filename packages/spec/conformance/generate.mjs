import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reference } from "./reference.mjs";

export const randomGroups = [
  "random-doubles", "measurement-like", "integers-safe", "integers-unsafe",
  "text", "objects-plain-keys", "objects-any-keys",
];
export const seed = 20261259;

// RFC 8785 Appendix B: all 24 rows with a finite JSON input. The two
// non-finite bit patterns have no JSON text; section 6 covers them separately.
export const rfcNumbers = [
  ["0000000000000000", "0"],
  ["8000000000000000", "0"],
  ["0000000000000001", "5e-324"],
  ["8000000000000001", "-5e-324"],
  ["7fefffffffffffff", "1.7976931348623157e+308"],
  ["ffefffffffffffff", "-1.7976931348623157e+308"],
  ["4340000000000000", "9007199254740992"],
  ["c340000000000000", "-9007199254740992"],
  ["4430000000000000", "295147905179352830000"],
  ["44b52d02c7e14af5", "9.999999999999997e+22"],
  ["44b52d02c7e14af6", "1e+23"],
  ["44b52d02c7e14af7", "1.0000000000000001e+23"],
  ["444b1ae4d6e2ef4e", "999999999999999700000"],
  ["444b1ae4d6e2ef4f", "999999999999999900000"],
  ["444b1ae4d6e2ef50", "1e+21"],
  ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
  ["3eb0c6f7a0b5ed8d", "0.000001"],
  ["41b3de4355555553", "333333333.3333332"],
  ["41b3de4355555554", "333333333.33333325"],
  ["41b3de4355555555", "333333333.3333333"],
  ["41b3de4355555556", "333333333.3333334"],
  ["41b3de4355555557", "333333333.33333343"],
  ["becbf647612f3696", "-0.0000033333333333333333"],
  ["43143ff3c1cb0959", "1424953923781206.2"],
];

// RFC 8785 sections 3.2.2 and 3.2.3, including the printed output.
export const rfcSamples = [
  {
    text: '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],'
      + '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    printed: '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],'
      + '"string":"\u20ac$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
  },
  {
    text: '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh",'
      + '"1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}',
    printed: '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis",'
      + '"\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}',
  },
];

// The earlier experiment's 32 edge inputs, in its original order.
export const edges = [
  "-0", "-0.0", "0.0", "1.0", "1e0", "100000000000000000000.0", "1e21", "1e-6", "1e-7", "0.00001", "5e-05",
  "9007199254740991", "9007199254740992", "9007199254740993", "-9007199254740992", "9007199254740992.0", "1e400", "-1e400",
  '"\\ud800"', '"\\udc00x"', '{"\\ud800":1}', '{"a":1,"a":2}', "[]", "{}", '""', '"\\u2028\\u2029"', '"\\u007f"', '"/"', '"\\/"',
  '{"__proto__":1,"a":2}', '{"10":1,"9":2,"a":3}', '{"\\ue000":1,"\\ud83d\\ude00":2}',
];

export const asciiJSON = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g,
  (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

export function needsHash(vector) {
  return "canonical" in vector && (!randomGroups.includes(vector.group)
    || Number(vector.id.slice(vector.group.length + 1)) % 10 === 0);
}

export function generate({ full = false } = {}) {
  // xorshift32: fixed unsigned 32-bit operations, no host random generator.
  let state = seed;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const unit = () => next() / 4294967296;
  const integer = (lo, hi) => lo + Math.floor(unit() * (hi - lo + 1));
  const bigInteger = (lo, hi) => {
    const span = hi - lo + 1n;
    const bits = span.toString(2).length;
    let n;
    do {
      n = 0n;
      for (let i = 0; i < bits; i += 32) n = (n << 32n) | BigInt(next());
      n &= (1n << BigInt(bits)) - 1n;
    } while (n >= span);
    return lo + n;
  };
  const choose = (values) => values[integer(0, values.length - 1)];
  const rows = [];
  const counts = new Map();
  const add = (group, input) => {
    const index = (counts.get(group) ?? 0) + 1;
    counts.set(group, index);
    const vector = {
      id: group + "-" + String(index).padStart(4, "0"), group,
      ...input, ...reference("hex" in input ? Buffer.from(input.hex, "hex") : input.text),
    };
    if (needsHash(vector)) {
      vector.sha256 = createHash("sha256").update(vector.canonical, "utf8").digest("hex");
    }
    rows.push(vector);
  };
  const text = (group, input) => add(group, { text: input });
  for (const [bits] of rfcNumbers) {
    const n = Buffer.from(bits, "hex").readDoubleBE();
    text("rfc-number", Object.is(n, -0) ? "-0" : String(n));
  }
  for (const sample of rfcSamples) text("rfc-samples", sample.text);

  const sizes = full ? [20000, 20000, 5000, 2000, 5000, 5000, 5000]
    : [2000, 2000, 500, 200, 500, 500, 500];
  const bits = Buffer.alloc(8);
  for (let i = 0; i < sizes[0];) {
    bits.writeUInt32BE(next(), 0);
    bits.writeUInt32BE(next(), 4);
    const n = bits.readDoubleBE();
    if (!Number.isFinite(n)) continue;
    text("random-doubles", String(n));
    i++;
  }
  const measurement = () => {
    const e = integer(-9, 5);
    const n = Number((1 + unit() * 9).toFixed(integer(0, 5))) * Number("1e" + e);
    return Number(n.toPrecision(integer(1, 6)));
  };
  for (let i = 0; i < sizes[1]; i++) text("measurement-like", String(measurement() * (unit() < 0.9 ? 1 : -1)));
  for (let i = 0; i < sizes[2]; i++) text("integers-safe", String(bigInteger(-9007199254740991n, 9007199254740991n)));
  for (let i = 0; i < sizes[3]; i++) text("integers-unsafe", String(bigInteger(9007199254740992n, 2n ** 70n) * choose([1n, -1n])));

  const char = () => {
    const r = unit();
    if (r < 0.5) return String.fromCodePoint(integer(0x20, 0x7e));
    if (r < 0.6) return String.fromCodePoint(integer(0, 0x1f));
    if (r < 0.7) return String.fromCodePoint(integer(0x80, 0x2ff));
    if (r < 0.85) {
      const c = integer(0x300, 0xfffd);
      return String.fromCodePoint(c >= 0xd800 && c <= 0xdfff ? 0xe000 + (c & 0xff) : c);
    }
    return String.fromCodePoint(integer(0x10000, 0x10ffff));
  };
  const string = (max) => Array.from({ length: integer(0, max) }, char).join("");
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
  const plainKey = () => Array.from({ length: integer(1, 12) }, () => choose(alphabet)).join("");
  const object = (count, depth, key) => {
    const out = Object.create(null);
    for (let i = 0; i < count; i++) out[key()] = value(depth, key);
    return out;
  };
  const value = (depth, key) => {
    const r = unit();
    if (depth > 0 && r < 0.35) return object(integer(0, 6), depth - 1, key);
    if (depth > 0 && r < 0.5) return Array.from({ length: integer(0, 5) }, () => value(depth - 1, key));
    if (r < 0.7) return string(12);
    if (r < 0.8) return Number(bigInteger(-9007199254740991n, 9007199254740991n));
    if (r < 0.93) return Number(((1 + unit() * 9) * Number("1e" + integer(-9, 5))).toPrecision(integer(1, 6)));
    return choose([true, false, null]);
  };
  for (let i = 0; i < sizes[4]; i++) text("text", asciiJSON(string(20)));
  for (let i = 0; i < sizes[5]; i++) text("objects-plain-keys", asciiJSON(object(integer(1, 8), 3, plainKey)));
  for (let i = 0; i < sizes[6]; i++) text("objects-any-keys", asciiJSON(object(integer(1, 8), 2, () => string(6))));
  for (const edge of edges) text("edge", edge);

  for (const n of ["9007199254740991", "-9007199254740991", "9007199254740992", "-9007199254740992", "1e21", "-1e21", "1e-7", "-0", "5e-324", "-5e-324"]) text("range", n);
  for (const n of ["NaN", "Infinity", "-Infinity", "[NaN]", '{"n":Infinity}', '{"n":1e400}', "[1e400]", "-1e400"]) text("non-finite", n);
  for (const s of ["\ud800", "\udc00", "\udc00\ud800"]) {
    for (const encoded of [asciiJSON(s), '"' + s + '"']) {
      text("lone-surrogates", encoded);
      text("lone-surrogates", "{" + encoded + ":1}");
    }
  }
  for (const s of ['"\\ud800\\udc00"', '"\ud800\udc00"', '{"\\ud800\\udc00":1}', '{"\ud800\udc00":1}']) text("surrogate-pairs", s);
  // Invalid continuation, truncation, overlong forms, encoded surrogates,
  // values above U+10FFFF, and disallowed five/six-byte sequences.
  for (const hex of ["228022", "22c022", "22c0af22", "22e080af22", "22f08080af22", "22eda08022", "22edb08022", "22f490808022", "22f88880808022", "22fc848080808022", "22e282", "22f09f9822", "7b22ff223a317d"]) add("utf8-malformed", { hex });
  for (const s of ['{"a":1,"a":2}', '{"outer":{"a":1,"a":2}}', '[{"a":1,"\\u0061":2}]', '{"\\ud800\\udc00":1,"\ud800\udc00":2}', '{"__proto__":1,"__proto__":2}', '{"constructor":1,"constructor":2}']) text("repeated-names", s);
  for (const s of ['{"__proto__":1,"constructor":2,"a":3}', '{"nested":{"__proto__":{"constructor":4}}}', '{"constructor":{"prototype":1},"__proto__":null}']) text("data-keys", s);
  const noncharacters = [];
  for (let c = 0xfdd0; c <= 0xfdef; c++) noncharacters.push(c);
  for (let plane = 0; plane <= 16; plane++) noncharacters.push(plane * 0x10000 + 0xfffe, plane * 0x10000 + 0xffff);
  for (const code of noncharacters) {
    const s = String.fromCodePoint(code);
    for (const encoded of ['"' + s + '"', asciiJSON(s)]) {
      text("noncharacters", encoded);
      text("noncharacters", "{" + encoded + ":1}");
    }
  }
  text("key-order", '{"\uffff":1,"\ud800\udc00":2}');
  for (const hex of ["efbbbf30", "efbbbf7b7d", "30efbbbf", "20efbbbf30"]) add("byte-order-marks", { hex });
  for (const s of ["\ufeff0", " \ufeff0", "0\ufeff", '"\ufeff"', '"\\ufeff"', '{"\ufeff":1}']) text("byte-order-marks", s);
  for (const s of ["", " ", "01", "+1", ".1", "1.", "1e", "[1,]", '{"a":1,}', "true false", "null\u00a0", '"\n"', '"\\x20"', '"\\u12"']) text("not-json", s);
  const card = { name: "mill", url: "https://example.test/agent", version: "1.0", skills: [{ id: "cut", name: "Cut" }] };
  for (const extra of [{}, { name: "mill\ud800" }, { version: 9007199254740992 }, { version: 1e30 }]) text("agent-cards", asciiJSON({ ...card, ...extra }));
  return rows.map(asciiJSON).join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let full = false;
  let out = fileURLToPath(new URL("vectors.jsonl", import.meta.url));
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--full") full = true;
    else if (args[i] === "--out" && args[i + 1]) out = args[++i];
    else throw new Error("Usage: node generate.mjs [--full] [--out <file>]");
  }
  writeFileSync(out, generate({ full }), "ascii");
}
