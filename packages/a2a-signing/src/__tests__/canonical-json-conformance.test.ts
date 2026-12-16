import { describe, it } from "vitest";
import * as canonicalizeModule from "canonicalize";
import { compare } from "../../../spec/conformance/compare.mjs";

// Use the same CJS export as sign-card.ts and verify-card.ts.
const canonicalize = (canonicalizeModule as unknown as {
  default: (input: unknown) => string | undefined;
}).default;

describe("canonical JSON conformance", () => {
  it("runs the npm canonicalize package against the shared vectors", () => {
    compare("npm-canonicalize", canonicalize);
  });
});
