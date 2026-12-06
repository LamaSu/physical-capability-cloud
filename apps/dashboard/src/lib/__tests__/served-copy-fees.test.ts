import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLISHED_SURFACES, UNCHECKED_SURFACES } from "../public-claims.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const FEE_WORDING =
  /\bplatform (?:fees?|tax(?:es)?)\b|\bprotocol fees?\b|\bpcc(?:['\u2019]s)? (?:cut|fees?)\b|\bfee (?:rate|collection|recipient|flows?)\b/i;
const AMOUNT = String.raw`(?<![\w.])\d+(?:\.\d+)?\s?(?:%|percent\b|basis points?\b|bps\b)`;
const MONEY_WORD = String.raw`\b(?:fees?|settle\w*|charges?|protocol|treasury|commission|share|cut|network)\b`;
const FEE_FIGURE = new RegExp(`${AMOUNT}[^.\\n]{0,60}${MONEY_WORD}|${MONEY_WORD}[^.\\n]{0,60}${AMOUNT}`, "i");
const NEW_FEE = /\bfees?\b|pccfee|treasury|feebps|protocol-fee|\btax(?:es)?\b/i;
const NESTING = /\bnested transactions?\b|pays? the network twice|\btake a cut\b/i;
const PLACEHOLDER = String.raw`(?!<|\$|%|\{|\[|(?:your?|yourname|your-name|username|user|me|example|name|someone)(?:[\\/]|\b))`;
const LOCAL_PATH = new RegExp(
  String.raw`[A-Za-z]:\\{1,2}(?:Users|Documents and Settings)\\{1,2}${PLACEHOLDER}[A-Za-z0-9._-]+`
  + String.raw`|/(?:home|Users)/${PLACEHOLDER}[A-Za-z0-9._-]+/|/mnt/[A-Za-z0-9._-]+`, "i");
const ALLOWED: Array<{ file: string; text: string; owner: string; reason: string }> = [
  { file: "apps/dashboard/public/whitepaper.md", text: "The Coordination Tax", owner: "kept", reason: "about other platforms" },
  { file: "apps/dashboard/public/whitepaper.md", text: "takes a license fee", owner: "kept", reason: "about other platforms" },
  { file: "apps/dashboard/public/whitepaper.md", text: "Treasury balance, soulbound certificate registry", owner: "operator", reason: "vision text" },
  { file: "apps/dashboard/public/FOUR_SLOTS.md", text: "rush fee", owner: "kept", reason: "an operator's own price" },
  { file: "docs/FOUR_SLOTS.md", text: "rush fee", owner: "kept", reason: "an operator's own price" },
  { file: "docs/ADAPTER_BOUNTIES.md", text: "Tax treatment?", owner: "kept", reason: "a recipient's own taxes" },
  { file: "docs/ADAPTER_BOUNTIES.md", text: "consult a local tax advisor", owner: "kept", reason: "a recipient's own taxes" },
  { file: "docs/ADAPTER_BOUNTIES.md", text: "vendor-API fees", owner: "kept", reason: "a third party's fee" },
  { file: "apps/dashboard/public/.well-known/mcp/server-card.json", text: "certificates, and treasury balance.", owner: "adk", reason: "adk's copy row" },
  { file: "apps/dashboard/public/.well-known/mcp/server-card.json", text: "residual share", owner: "adk", reason: "an operator's own split" },
  { file: "apps/dashboard/public/agent-package.json", text: "routing and fee estimates", owner: "kept", reason: "a third party's fee" },
  { file: "apps/dashboard/public/agent-package.json", text: "network-treasury", owner: "api-enum", reason: "a role the API defines" },
  { file: "packages/onboard-kit/AGENT_INSTRUCTIONS.md", text: "flat fee per job", owner: "kept", reason: "an operator's own price" },
  { file: "docs/SETUP_AGENT_SPEC.md", text: "`/api/treasury`", owner: "gateway", reason: "gateway's served docs" },
  { file: "docs/AGENT_INTEGRATION.md", text: "`network-treasury`", owner: "api-enum", reason: "a role the API defines" },
  { file: "docs/AGENT_INTEGRATION.md", text: "DePIN epochs, certificates, claims, treasury.", owner: "adk", reason: "adk's copy row" },
  { file: "docs/AGENT_INTEGRATION.md", text: "DePIN rewards, certificates, treasury", owner: "adk", reason: "adk's copy row" },
  { file: "packages/mcp-server/README.md", text: "kernel certificates + treasury balance", owner: "adk", reason: "adk's copy row" },
];

type N203Class = "fee" | "nesting" | "local-path";
// Lines in the checked files that the 10/20 copy ruling (N203) bars, which their owners still have to remove. Listed by file, class and count only, so this file carries none of their text. The list only shrinks: an owner's fix lowers or removes its entry in the same change.
const KNOWN_BREACHES: ReadonlyArray<{ file: string; cls: N203Class; count: number; owner: string; row: string }> = [
  { file: "README.md", cls: "fee", count: 1, owner: "genui (#689)", row: "N203" },
  { file: "PCC-NETWORK.md", cls: "fee", count: 1, owner: "genui (#689)", row: "N203" },
  { file: "docs/STORY_PROTOCOL_INTEGRATION_PLAN.md", cls: "fee", count: 3, owner: "economics", row: "N203" },
  { file: "docs/AGENT_INTEGRATION.md", cls: "fee", count: 1, owner: "adk", row: "N203" },
  { file: "apps/dashboard/public/MCP_INSTALL.md", cls: "local-path", count: 4, owner: "adk", row: "N203" },
  { file: "docs/MCP_INSTALL.md", cls: "local-path", count: 4, owner: "adk", row: "N203" },
  { file: "apps/dashboard/public/FOUR_SLOTS.md", cls: "local-path", count: 1, owner: "adk", row: "N203" },
  { file: "docs/FOUR_SLOTS.md", cls: "local-path", count: 1, owner: "adk", row: "N203" },
  { file: "docs/SETUP_AGENT_SPEC.md", cls: "local-path", count: 1, owner: "genui (#689)", row: "N203" },
];

const FILES = [...new Set([
  ...PUBLISHED_SURFACES,
  ...Object.keys(UNCHECKED_SURFACES),
  "packages/onboard-kit/AGENT_INSTRUCTIONS.md",
  "docs/CAPABILITY_PROFILES.md",
  "docs/SETUP_AGENT_SPEC.md",
  "docs/STORY_PROTOCOL_INTEGRATION_PLAN.md",
  "docs/AGENT_INTEGRATION.md",
  "docs/quickstart/README.md",
  "apps/dashboard/public/api/agent/tools.json",
  "packages/mcp-server/README.md",
])].filter((file) => /\.(md|html|json)$/.test(file)
  && !/^apps\/dashboard\/public\/(?:pizza-|pcc-agent-package-pizza\.json$|(?:order|driver|operator|operator-capture)\.html$)/.test(file));

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(strings);
  }
  return [];
}

function linesOf(file: string, source: string): Array<{ text: string; line: number }> {
  if (!file.endsWith(".json")) {
    return source.split("\n").map((text, index) => ({ text, line: index + 1 }));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`${file}: not valid JSON`);
  }
  let offset = 0;
  return strings(parsed).flatMap((value) => {
    const encoded = JSON.stringify(value);
    const start = source.indexOf(encoded, offset);
    if (start >= 0) offset = start + encoded.length;
    const line = start < 0 ? 0 : source.slice(0, start).split("\n").length;
    return value.split("\n").map((text) => ({ text, line }));
  });
}

function lines(file: string): Array<{ text: string; line: number }> {
  return linesOf(file, readFileSync(join(REPO_ROOT, file), "utf8"));
}

function docsPaths(source: string): string[] {
  const body = source.match(/const DOCS\b[^=]*=\s*\{([\s\S]*?)\n\};/)?.[1];
  if (body === undefined) throw new Error("DOCS block not found");
  if (body.includes("...")) throw new Error("DOCS spread is unreadable");
  const paths = [...body.matchAll(/\bpath\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  const keys = [...body.matchAll(/\bpath\s*:/g)];
  if (keys.length !== paths.length) throw new Error("DOCS path keys are unreadable");
  if (paths.length === 0) throw new Error("DOCS has no path literals");
  return paths;
}

function allowlistTextProblem(text: string): boolean {
  return FEE_FIGURE.test(text) || LOCAL_PATH.test(text) || /\d%/.test(text);
}

function knownBreachProblems(
  entries: typeof KNOWN_BREACHES,
  files: readonly string[],
): Array<{ file: string; cls: N203Class }> {
  return entries.filter((entry, index) => !files.includes(entry.file)
    || entry.count < 1 || !entry.owner.trim() || !/^N\d+$/.test(entry.row)
    || entries.findIndex(({ file, cls }) => file === entry.file && cls === entry.cls) !== index)
    .map(({ file, cls }) => ({ file, cls }));
}

function breachesIn(
  file: string,
  sourceLines: Array<{ text: string; line: number }>,
  allowed = ALLOWED,
): Array<{ line: number; cls: N203Class }> {
  return sourceLines.flatMap(({ text, line }) => {
    const breaches: Array<{ line: number; cls: N203Class }> = [];
    const covered = allowed.some((entry) => entry.file === file
      && text.toLowerCase().includes(entry.text.toLowerCase()));
    if (!covered && [FEE_WORDING, FEE_FIGURE, NEW_FEE].some((pattern) => pattern.test(text))) {
      breaches.push({ line, cls: "fee" });
    }
    if (!covered && NESTING.test(text)) breaches.push({ line, cls: "nesting" });
    if (LOCAL_PATH.test(text)) breaches.push({ line, cls: "local-path" });
    return breaches;
  });
}

type CountMismatch = { file: string; cls: N203Class; lines: number[] };

function countMismatches(
  breaches: ReadonlyArray<{ file: string; line: number; cls: N203Class }>,
  known: ReadonlyArray<{ file: string; cls: N203Class; count: number }> = KNOWN_BREACHES,
): CountMismatch[] {
  const pairs = new Map([...known, ...breaches].map(({ file, cls }) => [`${file}:${cls}`, { file, cls }]));
  return [...pairs.values()].flatMap(({ file, cls }) => {
    const hits = breaches.filter((breach) => breach.file === file && breach.cls === cls);
    const count = known.find((entry) => entry.file === file && entry.cls === cls)?.count ?? 0;
    return hits.length === count ? [] : [{ file, cls, lines: hits.map(({ line }) => line) }];
  });
}

function mismatchMessage(mismatches: CountMismatch[]): string {
  return mismatches.flatMap(({ file, cls, lines: lineNumbers }) =>
    lineNumbers.map((line) => `${file}:${line} ${cls}`)).join("\n");
}

describe("served copy outside the pizza demo", () => {
  it("served breaches equal the known counts for each file and class", () => {
    const breaches = FILES.flatMap((file) => breachesIn(file, lines(file)).map((breach) => ({ file, ...breach })));
    const mismatches = countMismatches(breaches);
    expect(mismatches, mismatchMessage(mismatches)).toEqual([]);
  });

  it("every allowlist entry still matches a served line", () => {
    const stale = ALLOWED.filter((entry) => !FILES.includes(entry.file)
      || !lines(entry.file).some(({ text }) => text.toLowerCase().includes(entry.text.toLowerCase())))
      .map(({ file }) => file);
    expect(stale).toEqual([]);

    expect(knownBreachProblems(KNOWN_BREACHES, FILES)).toEqual([]);
  });

  it("allowlist text contains no amount wording or machine path", () => {
    const invalid = ALLOWED.filter(({ text }) => allowlistTextProblem(text))
      .map(({ file }) => file);
    expect(invalid).toEqual([]);
  });

  it("allowlist text checks catch each clause", () => {
    const texts = [
      ["7", "%"].join(""),
      ["7", " per", "cent char", "ge"].join(""),
      "/" + ["home", "fixture-owner", "repo", ""].join("/"),
    ];
    for (const text of texts) expect(allowlistTextProblem(text)).toBe(true);
    expect(allowlistTextProblem(["clean", " text"].join(""))).toBe(false);
  });

  it("known breach entries are validated", () => {
    const file = ["fixture", ".md"].join("");
    const clean = { file, cls: "fee" as const, count: 1, owner: ["fix", "ture"].join(""), row: ["N", "42"].join("") };
    const badEntries = [
      [{ ...clean, row: ["N", "bad"].join("") }],
      [{ ...clean, count: 0 }],
      [{ ...clean, owner: ["", ""].join("") }],
      [clean, { ...clean }],
      [{ ...clean, file: ["unlisted", ".md"].join("") }],
    ];
    for (const entries of badEntries) {
      expect(knownBreachProblems(entries, [file])).toEqual([{ file: entries[0].file, cls: clean.cls }]);
    }
    expect(knownBreachProblems([clean], [file])).toEqual([]);
  });

  it.each([
    { label: "platform wording (CL-27a)", cls: "fee", text: ["An illustrative plat", "form fe", "e applies."].join("") },
    { label: "amount", cls: "fee", text: ["A ", "7", "%", " charge on every settle", "ment."].join("") },
    { label: "network amount", cls: "fee", text: ["The net", "work receives ", "7", "%", "."].join("") },
    { label: "platform name with cut", cls: "fee", text: ["P", "CC", " cu", "t"].join("") },
    { label: "nesting", cls: "nesting", text: ["nested", " transac", "tions"].join("") },
    { label: "Windows user folder", cls: "local-path", text: ["C:", "Users", "fixture-owner", "repo"].join("\\") },
    { label: "two-backslash Windows path", cls: "local-path", text: ["C:", "Users", "fixture-owner", "repo"].join("\\\\") },
    { label: "older Windows profile path", cls: "local-path", text: ["C:", "Documents and Settings", "fixture-owner", "repo"].join("\\") },
    { label: "home folder", cls: "local-path", text: "/" + ["home", "fixture-owner", "repo", ""].join("/") },
    { label: "mounted volume", cls: "local-path", text: "/" + ["mnt", "fixture-volume", "x"].join("/") },
  ] as const)("flags the $label fixture", ({ cls, text }) => {
    expect(breachesIn("fixture.md", [{ text, line: 1 }])).toContainEqual({ line: 1, cls });
  });

  it.each([
    "/Users/<you>/Library/Application Support/x",
    "C:\\\\Users\\\\%USERNAME%\\\\x",
    "/home/$USER/x",
    "/home/username/x",
    "~/x",
  ])("accepts placeholder or relative path case %#", (text) => {
    expect(breachesIn("fixture.md", [{ text, line: 1 }])).toEqual([]);
  });

  it("an allowlist entry cannot cover a machine path", () => {
    const text = ["C:", "Users", "fixture-owner", "repo"].join("\\");
    const allowed = [{ file: "fixture.md", text: "fixture-owner", owner: "fixture", reason: "fixture" }];
    expect(breachesIn("fixture.md", [{ text, line: 1 }], allowed)).toEqual([{ line: 1, cls: "local-path" }]);
  });

  it("an allowlist entry covers only its own file", () => {
    const text = ["An illustrative plat", "form fe", "e applies."].join("");
    const allowed = [{ file: ["fixture-a", ".md"].join(""), text, owner: ["fix", "ture"].join(""), reason: ["fix", "ture"].join("") }];
    expect(breachesIn(["fixture-b", ".md"].join(""), [{ text, line: 1 }], allowed)).toEqual([{ line: 1, cls: "fee" }]);
  });

  it("a participant's own price needs its allowlist entry (CL-27b)", () => {
    const text = ["Operators set their own price per job, plus a fl", "at f", "ee."].join("");
    const allowed = [{ file: "fixture.md", text: "own price per job", owner: "fixture", reason: "own price" }];
    expect(breachesIn("fixture.md", [{ text, line: 1 }], allowed)).toEqual([]);
    expect(breachesIn("fixture.md", [{ text, line: 1 }], [])).toEqual([{ line: 1, cls: "fee" }]);
  });

  it("amount wording respects order, sentence and distance boundaries", () => {
    const amount = ["7", "%"].join("");
    const word = ["char", "ge"].join("");
    expect(FEE_FIGURE.test(`${amount} ${word}`)).toBe(true);
    expect(FEE_FIGURE.test(`${word} ${amount}`)).toBe(true);
    expect(FEE_FIGURE.test(`${word}${" ".repeat(60)}${amount}`)).toBe(true);
    expect(FEE_FIGURE.test(`${word}${" ".repeat(61)}${amount}`)).toBe(false);
    expect(FEE_FIGURE.test(`${word}. ${amount}`)).toBe(false);
    expect(FEE_FIGURE.test(`${amount}${" ".repeat(60)}${word}`)).toBe(true);
    expect(FEE_FIGURE.test(`${amount}${" ".repeat(61)}${word}`)).toBe(false);
    expect(FEE_FIGURE.test(`${amount}. ${word}`)).toBe(false);
    expect(FEE_FIGURE.test(`${amount}\n${word}`)).toBe(false);
    const decimal = ["7", ".", "5", " basis points"].join("");
    expect(FEE_FIGURE.test(`${word} ${decimal}`)).toBe(true);
  });

  it("a reduced count requires updating the known entry", () => {
    expect(countMismatches(
      [{ file: "fixture.md", line: 3, cls: "fee" }],
      [{ file: "fixture.md", cls: "fee", count: 2 }],
    )).toEqual([{ file: "fixture.md", cls: "fee", lines: [3] }]);
  });

  it("mismatch messages contain only file, line and class", () => {
    const file = ["fixture", ".md"].join("");
    const text = ["An illustrative plat", "form fe", "e applies."].join("");
    const line = 1;
    const mismatches = countMismatches([{ file, line, cls: "fee" }], []);
    const message = mismatchMessage(mismatches);
    expect(message).toContain(file);
    expect(message).toContain(`:${line} `);
    expect(message).toContain("fee");
    expect(message.includes(text)).toBe(false);
    expect(message).toBe(`${file}:${line} fee`);
  });

  it("every document served by the gateway docs route is checked", () => {
    const source = readFileSync(join(REPO_ROOT, "packages/gateway/src/routes/docs.ts"), "utf8");
    const paths = docsPaths(source);
    expect(paths.filter((file) => !FILES.includes(file))).toEqual([]);
  });

  it("the docs list parse refuses entries it cannot read", () => {
    const marker = ["docs", "Marker"].join("");
    const readable = ["const DOCS = {\n readable: { path: \"", "fixture", ".md\" },\n"].join("");
    const sources = [
      [readable, " entry: { path: '", marker, ".md' },\n};"].join(""),
      [readable, " ...", marker, ",\n};"].join(""),
      [readable, " entry: { path: ", marker, " },\n};"].join(""),
      ["const DOCS = {\n title: \"", marker, "\",\n};"].join(""),
      ["const DOCS = {\n entry: { path: \"", marker, ".md\" },\n} as const;"].join(""),
    ];
    for (const source of sources) {
      let error: unknown;
      try {
        docsPaths(source);
      } catch (caught) {
        error = caught;
      }
      expect(error instanceof Error).toBe(true);
      expect(error instanceof Error && error.message.includes(marker)).toBe(false);
    }
  });

  it("a JSON parse error names the file only", () => {
    const marker = ["json", "Marker"].join("");
    const source = ["{\"value\": ", "stray", marker, "}"].join("");
    let error: unknown;
    try {
      linesOf(["fixture", ".json"].join(""), source);
    } catch (caught) {
      error = caught;
    }
    expect(error instanceof Error).toBe(true);
    expect(error instanceof Error && error.message === "fixture.json: not valid JSON").toBe(true);
    expect(error instanceof Error && error.message.includes(marker)).toBe(false);
    expect(error instanceof Error && "cause" in error).toBe(false);
  });

  it("JSON sub-lines report the value's start line", () => {
    const source = ["{\n  \"value\": \"", "first", "\\n", "second", "\\n", "third", "\"\n}"].join("");
    const result = linesOf(["fixture", ".json"].join(""), source);
    expect(result.map(({ line }) => line)).toEqual([2, 2, 2]);
  });

  it("a JSON value the source escapes differently reports line 0", () => {
    const source = ["{\n  \"first\": \"", "\\", "u0061", "\",\n  \"second\": \"", "plain", "\"\n}"].join("");
    const result = linesOf(["fixture", ".json"].join(""), source);
    expect(result.map(({ line }) => line)).toEqual([0, 3]);
  });
});
