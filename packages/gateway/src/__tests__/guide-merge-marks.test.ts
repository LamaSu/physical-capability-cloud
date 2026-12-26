import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const GUIDE = "docs/OPERATOR_UPDATE.md";

// Built from parts so that this file never holds such a line itself.
const OURS = "<".repeat(7) + " ";
const MIDDLE = "=".repeat(7);
const THEIRS = ">".repeat(7) + " ";

/** Guides and texts that people or agents read: docs, every Markdown file, public pages, agent packages. */
function isGuide(name: string): boolean {
  return name.startsWith("docs/") || name.endsWith(".md") || name.startsWith("apps/dashboard/public/")
    || name.endsWith("/agent-package.json") || name === "agent-package.json";
}

function trackedGuides(): string[] {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  return output.split("\0").filter((name) => {
    if (!name || !isGuide(name)) return false;
    try { return lstatSync(join(ROOT, name)).isFile(); } catch { return false; }
  });
}

/** Names each line that an unfinished merge left, by file and line. */
function mergeMarks(root: string, files: string[]): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const buf = readFileSync(join(root, file));
    if (buf.subarray(0, 8000).includes(0)) continue;
    buf.toString("utf8").split("\n").forEach((raw, index) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.startsWith(OURS) || line === MIDDLE || line.startsWith(THEIRS)) hits.push(`${file}:${index + 1}`);
    });
  }
  return hits;
}

/** Problems with the numbered table under "Before the update": numbers out of order, a setting twice. */
function settingsTableProblems(text: string): string[] {
  const start = text.indexOf("\n## Before the update");
  if (start < 0) return ["no_before_the_update_section"];
  const rest = text.slice(start + 1);
  const next = rest.slice(3).search(/\n#{2,3} /);
  const section = next < 0 ? rest : rest.slice(0, next + 3);
  const rows = section.split("\n").filter((line) => /^\|\s*\d+\s*\|/.test(line));
  if (rows.length === 0) return ["no_settings_rows"];
  const problems: string[] = [];
  const seen = new Map<string, number>();
  rows.forEach((row, index) => {
    const cells = row.split("|").map((cell) => cell.trim());
    const number = Number(cells[1]);
    if (number !== index + 1) problems.push(`row ${index + 1} is numbered ${cells[1]}`);
    for (const match of (cells[2] ?? "").matchAll(/`([A-Z][A-Z0-9_]+)`/g)) {
      seen.set(match[1]!, (seen.get(match[1]!) ?? 0) + 1);
    }
  });
  for (const [setting, count] of seen) if (count !== 1) problems.push(`${setting} stands ${count} times`);
  return problems;
}

describe("guides carry no unfinished merge", () => {
  it("no tracked guide, page or agent package holds a line an unfinished merge left", () => {
    const files = trackedGuides();
    expect(files).toContain(GUIDE);
    expect(files).toContain("apps/dashboard/public/agent-package.json");
    expect(files.length).toBeGreaterThan(100);
    expect(mergeMarks(ROOT, files)).toEqual([]);
  }, 120_000);

  it("the guide for whoever updates the server names each setting exactly once, numbered in order", () => {
    const text = readFileSync(join(ROOT, GUIDE), "utf8");
    expect(settingsTableProblems(text)).toEqual([]);
  });

  it("a file with the three merge lines is named at each of them, and a doubled settings table is refused", () => {
    const guide = readFileSync(join(ROOT, GUIDE), "utf8");
    const rows = guide.split("\n");
    const third = rows.findIndex((line) => /^\|\s*3\s*\|/.test(line));
    const fifth = rows.findIndex((line) => /^\|\s*5\s*\|/.test(line));
    expect(third).toBeGreaterThan(0);
    expect(fifth).toBeGreaterThan(third);
    // The shape an unfinished merge leaves: two versions of settings 3 to 5.
    const merged = [
      ...rows.slice(0, third),
      OURS + "TEST_ours",
      ...rows.slice(third, fifth + 1),
      MIDDLE,
      ...rows.slice(third, fifth + 1),
      THEIRS + "TEST_theirs",
      ...rows.slice(fifth + 1),
    ].join("\n");
    const folder = mkdtempSync(join(tmpdir(), "guide-merge-marks-"));
    let hits: string[];
    try {
      writeFileSync(join(folder, "TEST_guide.md"), merged);
      writeFileSync(join(folder, "TEST_clean.md"), [`a line ${MIDDLE} inside`, `  ${OURS}indented`, "=".repeat(8)].join("\n"));
      hits = mergeMarks(folder, ["TEST_guide.md", "TEST_clean.md"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    const span = fifth - third + 1;
    expect(hits).toEqual([
      `TEST_guide.md:${third + 1}`,
      `TEST_guide.md:${third + 2 + span}`,
      `TEST_guide.md:${third + 3 + 2 * span}`,
    ]);
    const problems = settingsTableProblems(merged);
    expect(problems).toContain("row 6 is numbered 3");
    expect(problems).toContain("PCC_OUTER_PROXY stands 2 times");
    expect(problems).toContain("PCC_TREASURY_ADDRESS stands 2 times");
  });
});
