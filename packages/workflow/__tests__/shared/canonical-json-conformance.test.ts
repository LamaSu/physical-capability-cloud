import { describe, it } from "vitest";
import { compare } from "../../../spec/conformance/compare.mjs";
import { canonicalJSON } from "../../src/shared/canonical-json.js";

describe("canonical JSON conformance", () => {
  it("runs the workflow serializer against the shared vectors", () => {
    compare("workflow", (value) => canonicalJSON(value as Parameters<typeof canonicalJSON>[0]));
  });
});
