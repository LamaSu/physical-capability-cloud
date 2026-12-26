// @vitest-environment node

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const config = JSON.parse(readFileSync(join(REPO_ROOT, "nanoclaw-config.json"), "utf8"));

// The example ranges reserved for documentation (RFC 5737).
const EXAMPLE_RANGES = ["192.0.2.", "198.51.100.", "203.0.113."];
const ipv4 = (value: string) => value.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];

function placesOutsideExamples(options: Array<Record<string, unknown>>): string[] {
  return options.flatMap((option) => Object.values(option).filter((v): v is string => typeof v === "string")
    .flatMap(ipv4)
    .filter((ip) => !EXAMPLE_RANGES.some((range) => ip.startsWith(range)))
    .map((ip) => `deployment option ${String(option.platform)}: address ${ip} is not an example address`));
}

describe("nanoclaw-config.json deployment examples", () => {
  const options: Array<Record<string, unknown>> = config.deployment.options;

  it("still offers places to run the kernel, each with a platform, notes and requirements", () => {
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      for (const key of ["platform", "notes", "requirements"]) expect(typeof option[key], key).toBe("string");
    }
  });

  it("offers running on a machine of your own reached by SSH, at a reserved example address only", () => {
    expect(options.filter((o) => /\bSSH\b/.test(String(o.requirements)))).toHaveLength(1);
    expect(placesOutsideExamples(options)).toEqual([]);
  });

  it("names the option and the address when an address is not an example", () => {
    expect(placesOutsideExamples([{ platform: "TEST_box", notes: "at 10.1.2.3" }]))
      .toEqual(["deployment option TEST_box: address 10.1.2.3 is not an example address"]);
  });
});
