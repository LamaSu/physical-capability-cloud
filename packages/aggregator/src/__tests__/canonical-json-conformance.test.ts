import { describe, it } from "vitest";
import { compare } from "../../../spec/conformance/compare.mjs";
import { canonicalReceiptBody } from "../receipt-signer.js";

describe("canonical JSON conformance", () => {
  it("runs the receipt body serializer against the shared vectors", () => {
    compare("aggregator-receipt", (value) =>
      canonicalReceiptBody(value as Parameters<typeof canonicalReceiptBody>[0]));
  });
});
