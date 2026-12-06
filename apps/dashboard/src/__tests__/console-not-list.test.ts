/**
 * What the console must not do, pinned by a static scan of its browser code:
 * src (tests excluded), index.html, and the .js, .mjs and .html under public.
 * Paths match with or without the /api prefix that fetchAPI, apiGet and
 * apiPost add. Comments are scanned too. Move a pin only in a reviewed change.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, sep } from "node:path";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const DASHBOARD = join(SRC, "..");

interface BrowserFile {
  file: string;
  lines: string[];
}

function files(dir: string, source: boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return source && name === "__tests__" ? [] : files(full, source);
    const included = source
      ? /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)
      : /\.(js|mjs|html)$/.test(name);
    return included ? [full] : [];
  });
}

function readFiles(dir: string, source: boolean): BrowserFile[] {
  return files(dir, source).map((full) => ({
    file: relative(DASHBOARD, full).split(sep).join("/"),
    lines: readFileSync(full, "utf-8").split("\n"),
  }));
}

const SOURCE = readFiles(SRC, true);
const PUBLIC = [
  ...readFiles(join(DASHBOARD, "public"), false),
  {
    file: "index.html",
    lines: readFileSync(join(DASHBOARD, "index.html"), "utf-8").split("\n"),
  },
];
const BROWSER = [...SOURCE, ...PUBLIC];
const OPERATOR_API = "src/lib/operator-api.ts";
const OPERATOR_PAGE = "src/pages/OperatorDashboardPage.tsx";

function outside(...owners: string[]): BrowserFile[] {
  return SOURCE.filter(({ file }) => !owners.includes(file));
}

function offences(scanned: BrowserFile[], pattern: RegExp): string[] {
  return scanned.flatMap(({ file, lines }) => lines.flatMap((line, i) => {
    const match = line.match(pattern);
    return match ? [`${file}:${i + 1} ${match[0]}`] : [];
  }));
}

function expectNoOffences(hits: string[]): void {
  expect(hits, hits.join("\n")).toEqual([]);
}

describe("console boundaries", () => {
  it("the browser holds no admin key", () => {
    expectNoOffences(offences(BROWSER, /x-admin-(?:key|token)|admin[-_]?(?:key|token)/i));
  });

  it("the browser calls no admin route and the app has no admin page", () => {
    expectNoOffences([
      ...offences(BROWSER, /\/api\/admin/),
      ...offences(SOURCE, /["'`}]\/admin(?:[\/?#"'`]|$)/i),
    ]);
  });

  it("the browser calls no device relay route", () => {
    expectNoOffences(offences(BROWSER, /\/api\/relay|["'`}]\/relay(?:[\/?#"'`]|$)/i));
  });

  it("the browser calls no aggregator receipt lookup", () => {
    expectNoOffences(offences(BROWSER, /aggregator\/receipts/i));
  });

  it("the console has one stop path", () => {
    expectNoOffences([
      ...offences(outside(OPERATOR_API), /emergency-stop|emergency-resume/),
      ...offences(outside(OPERATOR_API, OPERATOR_PAGE), /emergencyStop|emergencyResume/),
      ...offences(PUBLIC, /emergency-stop|emergency-resume/),
    ]);
  });

  it("the console imports no print-host journal", () => {
    expectNoOffences(offences(SOURCE, /\/print-host(?:[\/"'`]|$)|@pcc\/print-host|JOURNAL_STATES|JournalState\b/));
  });
});
