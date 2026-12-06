import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

export { generate, randomGroups, needsHash, rfcNumbers, rfcSamples, edges } from "./generate.mjs";
export { reference, parseInput, canonicalText } from "./reference.mjs";

export const conformanceDir = fileURLToPath(new URL("./", import.meta.url));
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const names = [
  "spec-canonicalize", "spec-primordials", "workflow-canonical-json",
  "verifier-capture", "touchstone-verifier-exact", "pcc-node-log-capture",
  "pcc-node-announcement", "npm-canonicalize", "dashboard-operator-capture",
  "dashboard-pcc-ui",
];

export function loadVectors() {
  return readFileSync(new URL("vectors.jsonl", import.meta.url), "ascii")
    .trimEnd().split("\n").map((line) => JSON.parse(line));
}

export function loadDepartures(name, first = false) {
  if (!names.includes(name)) throw new Error("Unknown copy: " + name);
  const text = readFileSync(new URL("departures/" + (first ? "first/" : "") + name + ".txt", import.meta.url), "ascii");
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

export function parseVector(vector) {
  return JSON.parse("hex" in vector ? Buffer.from(vector.hex, "hex").toString("utf8") : vector.text);
}

export function isDeparture(vector, implementation) {
  let output;
  try {
    output = implementation(parseVector(vector));
  } catch {
    return "canonical" in vector;
  }
  // Keep encoding outside the refusal catch. An output with no UTF-8 form,
  // or a non-string output, is a departure even for a refused vector.
  if (typeof output !== "string" || !output.isWellFormed()) return true;
  const bytes = Buffer.from(output, "utf8");
  if ("refused" in vector) return true;
  return !bytes.equals(Buffer.from(vector.canonical, "utf8"));
}

export function compareVectors(vectors, implementation) {
  return vectors.filter((vector) => isDeparture(vector, implementation)).map((vector) => vector.id).sort();
}

export function assertDepartures(name, implementation, vectors = loadVectors()) {
  const actual = compareVectors(vectors, implementation);
  const expected = loadDepartures(name);
  const known = new Set(vectors.map((vector) => vector.id));
  if (expected.some((id) => !known.has(id)) || new Set(expected).size !== expected.length
    || expected.some((id, i) => i > 0 && expected[i - 1] >= id)) {
    throw new Error(name + ": list must contain sorted, unique, known vector ids");
  }
  const want = new Set(expected);
  const got = new Set(actual);
  const unlisted = actual.filter((id) => !want.has(id));
  const stale = expected.filter((id) => !got.has(id));
  if (unlisted.length || stale.length) {
    throw new Error(name + ": unlisted departures=" + JSON.stringify(unlisted)
      + "; listed but passing=" + JSON.stringify(stale));
  }
  return actual;
}

// Extract complete function declarations from the shipped sources verbatim.
// dataAt must share the caller's Object/Array intrinsics, since the mandated
// JSON.parse creates the values in the caller's realm.
export function dashboardCopy(name) {
  const ui = name === "dashboard-pcc-ui";
  if (!ui && name !== "dashboard-operator-capture") throw new Error("Unknown dashboard copy");
  const source = readFileSync(repoRoot + (ui ? "apps/dashboard/public/ui-kit/v1/pcc-ui.js"
    : "apps/dashboard/public/operator-capture.html"), "utf8");
  const extract = (fn) => {
    const found = source.match(new RegExp("^  function " + fn + "\\([^\\n]*\\)\\s*\\{[\\s\\S]*?^  \\}", "m"));
    if (!found) throw new Error("Cannot find shipped function " + fn);
    return found[0];
  };
  const fn = ui ? "canonicalJson" : "canonicalJSON";
  return runInNewContext((ui ? extract("dataAt") + "\n" : "") + extract(fn) + "\n" + fn,
    { Object, Array, JSON, TypeError }, { filename: ui ? "pcc-ui.js" : "operator-capture.html" });
}
