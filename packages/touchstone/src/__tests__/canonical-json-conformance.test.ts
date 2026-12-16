import { describe, it } from "vitest";
import { compare } from "../../../spec/conformance/compare.mjs";
import { canonicalize } from "../verifier-exact.js";

describe("canonical JSON conformance", () => {
  it("runs the exact verifier against the shared vectors", () => {
    compare("touchstone-exact", canonicalize);
  });
});
