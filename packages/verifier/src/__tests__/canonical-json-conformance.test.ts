import { describe, it } from "vitest";
import { compare } from "../../../spec/conformance/compare.mjs";
import { canonicalJSON } from "../capture/verifier.js";

describe("canonical JSON conformance", () => {
  it("runs the capture verifier against the shared vectors", () => {
    compare("verifier-capture", canonicalJSON);
  });
});
