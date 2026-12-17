import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as templates from "../templates/index.js";

describe("the reviewed adapter example surface", () => {
  it("exports exactly the worked adapters and their evidence work tracker", () => {
    expect(Object.keys(templates).sort()).toEqual([
      "GenericCameraAdapter",
      "GenericHttpAdapter",
      "GenericSensorAdapter",
      "OutstandingWork",
    ]);
  });

  it("exposes exactly the root and templates package entries", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(Object.keys(manifest.exports).sort()).toEqual([".", "./templates"]);
    expect(manifest.exports).toEqual({
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
        default: "./dist/index.js",
      },
      "./templates": {
        types: "./dist/templates/index.d.ts",
        import: "./dist/templates/index.js",
        default: "./dist/templates/index.js",
      },
    });
  });
});
