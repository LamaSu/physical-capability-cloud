// @vitest-environment node

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = resolve(here, "../..");

function readSource(path: string): string {
  return readFileSync(resolve(sourceRoot, path), "utf8");
}

function isScanned(name: string): boolean {
  return /\.[jt]sx?$/.test(name) && !/\.(?:test|spec)\./.test(name);
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : sourceFiles(path);
    }
    return entry.isFile() && isScanned(entry.name)
      ? [path]
      : [];
  });
}

const startLiteral = /(["'`])\/start(?:\1|[?#/]|\$\{)/;

function routerStart(source: string): number[] {
  const offsets = [...source.matchAll(new RegExp(startLiteral.source, "g"))]
    .filter((match) => {
      const before = source.slice(0, match.index);
      return !/(?:\bhref\s*=\s*|(?:^|[^\w$.])(?:window\.)?location\.(?:(?:assign|replace)\s*\(\s*|href\s*=\s*))$/.test(before);
    })
    .map((match) => match.index);

  for (const match of source.matchAll(/\b(?:path|to)\s*[=:]\s*\{?\s*(["'`])start(?:\1|[?#/]|\$\{)/g)) {
    offsets.push(match.index + match[0].search(/["'`]/));
  }
  return offsets.sort((a, b) => a - b);
}

describe("gateway-only /start route", () => {
  it("S1: App.tsx has no StartPage or /start page branch or public path", () => {
    const app = readSource("App.tsx");
    expect(app.includes("StartPage"), "StartPage reference").toBe(false);
    expect(app.includes('pathname === "/start"'), "/start page branch").toBe(false);

    const publicPaths = app.match(/\bconst\s+publicPaths\s*=\s*(\[[\s\S]*?\])/);
    expect(publicPaths, "publicPaths array literal").not.toBeNull();
    expect(/(["'`])\/start\1/.test(publicPaths?.[1] ?? ""), "/start public path").toBe(false);

    expect(startLiteral.test(app), "/start literal").toBe(false);
  });

  it("S2: StartPage.tsx does not exist", () => {
    expect(existsSync(resolve(sourceRoot, "pages/StartPage.tsx"))).toBe(false);
  });

  it("S3: dashboard source has no router link to /start", () => {
    for (const name of ["a.ts", "a.tsx", "a.js", "a.jsx", "latest.ts", "a.testing.ts"]) {
      expect(isScanned(name), name).toBe(true);
    }
    for (const name of ["a.test.tsx", "a.spec.js", "a.css", "a.json"]) {
      expect(isScanned(name), name).toBe(false);
    }

    const listed: string[] = [];
    function visit(directory: string): void {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, item.name);
        if (item.isDirectory()) {
          if (item.name !== "__tests__") visit(path);
        } else if (item.isFile() && isScanned(item.name)) {
          listed.push(path);
        }
      }
    }
    visit(sourceRoot);
    expect(sourceFiles(sourceRoot).sort()).toEqual(listed.sort());

    for (const fixture of [
      '<Link to="/start">',
      'navigate("/start")',
      "<Link to={'/start?mode=chat'}>",
      "<Route path='/start/details'>",
      "navigate(`/start#intro`)",
      'if (location.pathname.startsWith("/start")) {',
      'navigate({ pathname: "/start" })',
      '<Link to={{ pathname: "/start" }}>',
      'go("/start")',
      'navigate(`/start${window.location.search}`)',
      'const START_PATH = "/start";',
      '{ label: "Dashboard", path: "/start", icon: <DashboardIcon /> },',
      '<Route path="start" element={<SettingsPage />} />',
      '<a href="/start" onClick={() => navigate("/start")}>',
      'history.pushState({}, "", "/start")',
    ]) {
      expect(routerStart(fixture).length > 0, fixture).toBe(true);
    }
    for (const fixture of [
      '<a href="/start">',
      '<Link to="/starter">',
      'window.location.assign("/start")',
      'window.location.href = "/start"',
      'location.replace("/start")',
    ]) {
      expect(routerStart(fixture).length > 0, fixture).toBe(false);
    }

    for (const [fixture, count] of [
      ['<NavLink to="start">', 1],
      ['{ path: "start" }', 1],
      ['{ to: "start" }', 1],
      ['<Route path={"start"} />', 1],
      ["<Route path='start/details' />", 1],
      ['<Route path={`start`} />', 1],
      ['<Link to="start?mode=chat">', 1],
      ['{ to: "start#intro" }', 1],
      ['<Link to={`start${search}`}>', 1],
      ['{ path : "start" }', 1],
      ['<Route path= {"start"} />', 1],
      ['<Route path={ "start" } />', 1],
      ['<Route path="starter" />', 0],
      ['{ to: "start-here" }', 0],
    ] as const) {
      expect(routerStart(fixture).length, fixture).toBe(count);
    }

    const apiLines = [
      {
        path: "routes/onboard/chat/index.tsx",
        call: 'callOnboard<Started>("/start",',
      },
      {
        path: "routes/orchestrator/[slug]/chat/index.tsx",
        call: 'post("/start",',
      },
    ].map(({ path, call }) => {
      const lines = readSource(path).split("\n");
      const index = lines.findIndex((line) => line.includes(call));
      expect(index, `${path} API call`).toBeGreaterThanOrEqual(0);
      return { path, line: index + 1, text: lines[index] };
    });

    const links = sourceFiles(sourceRoot)
      .sort()
      .flatMap((path) => {
        const source = readFileSync(path, "utf8");
        const lines = source.split("\n");
        const hitLines = new Set(routerStart(source).map((offset) => source.slice(0, offset).split("\n").length));
        return [...hitLines].map((line) => ({ path: relative(sourceRoot, path), line, text: lines[line - 1] }));
      });
    expect(links).toEqual(apiLines);
  });
});
