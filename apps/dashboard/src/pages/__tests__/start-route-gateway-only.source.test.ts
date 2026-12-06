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

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : sourceFiles(path);
    }
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)
      ? [path]
      : [];
  });
}

const routerStart = /\b(?:to\s*=\s*(?:\{\s*)?|navigate\s*\(\s*|path\s*=\s*(?:\{\s*)?)(["'`])\/start(?:\1|[?#/])/;

describe("gateway-only /start route", () => {
  it("S1: App.tsx has no StartPage or /start page branch or public path", () => {
    const app = readSource("App.tsx");
    expect(app.includes("StartPage"), "StartPage reference").toBe(false);
    expect(app.includes('pathname === "/start"'), "/start page branch").toBe(false);

    const publicPaths = app.match(/\bconst\s+publicPaths\s*=\s*(\[[\s\S]*?\])/);
    expect(publicPaths, "publicPaths array literal").not.toBeNull();
    expect(/(["'`])\/start\1/.test(publicPaths?.[1] ?? ""), "/start public path").toBe(false);
  });

  it("S2: StartPage.tsx does not exist", () => {
    expect(existsSync(resolve(sourceRoot, "pages/StartPage.tsx"))).toBe(false);
  });

  it("S3: dashboard source has no router link to /start", () => {
    for (const fixture of [
      '<Link to="/start">',
      'navigate("/start")',
      "<Link to={'/start?mode=chat'}>",
      "<Route path='/start/details'>",
      "navigate(`/start#intro`)",
    ]) {
      expect(routerStart.test(fixture), fixture).toBe(true);
    }
    for (const fixture of ['<a href="/start">', '<Link to="/starter">']) {
      expect(routerStart.test(fixture), fixture).toBe(false);
    }

    for (const { path, call } of [
      {
        path: "routes/onboard/chat/index.tsx",
        call: 'callOnboard<Started>("/start",',
      },
      {
        path: "routes/orchestrator/[slug]/chat/index.tsx",
        call: 'post("/start",',
      },
    ]) {
      const apiCall = readSource(path).split("\n").find((line) => line.includes(call));
      expect(apiCall, `${path} API call`).toBeDefined();
      expect(routerStart.test(apiCall ?? ""), `${path} API call`).toBe(false);
    }

    const links = sourceFiles(sourceRoot)
      .filter((path) => routerStart.test(readFileSync(path, "utf8")))
      .map((path) => relative(sourceRoot, path));
    expect(links).toEqual([]);
  });
});
