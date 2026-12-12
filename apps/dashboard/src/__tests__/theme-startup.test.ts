// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
const lines = source.split("\n");

describe("theme startup", () => {
  it("imports theme helpers once", () => {
    const themeImport = 'import { applyTheme, readStoredTheme } from "@pcc/ui";';
    expect(lines.reduce((count, line) => count + Number(line === themeImport), 0)).toBe(1);
  });

  it("applies the saved theme once", () => {
    const themeCall = "applyTheme(readStoredTheme());";
    expect(lines.reduce((count, line) => count + Number(line === themeCall), 0)).toBe(1);
    expect(source.split("applyTheme(").length).toBe(2);
  });

  it("applies the theme before render", () => {
    const telemetryIndex = lines.indexOf("initTelemetry();");
    const themeIndex = lines.indexOf("applyTheme(readStoredTheme());");
    const renderIndex = lines.findIndex((line) => line.includes("createRoot("));
    expect(telemetryIndex).toBeGreaterThanOrEqual(0);
    expect(themeIndex).toBeGreaterThan(telemetryIndex);
    expect(renderIndex).toBeGreaterThan(themeIndex);
  });

  it("does not force a theme", () => {
    expect(source).not.toContain("data-theme");
    expect(source).not.toContain("setAttribute");
  });
});
