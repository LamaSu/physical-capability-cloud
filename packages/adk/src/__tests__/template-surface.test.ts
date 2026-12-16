import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as templates from "../templates/index.js";

describe("the public adapter examples surface", () => {
  it("exports exactly the reviewed template values", () => {
    expect(Object.keys(templates).sort()).toEqual([
      "GenericCameraAdapter",
      "GenericHttpAdapter",
      "GenericSensorAdapter",
      "OutstandingWork",
    ]);
  });

  it("exposes exactly the reviewed package entry points", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(Object.keys(manifest.exports).sort()).toEqual([".", "./templates"]);
  });
});
