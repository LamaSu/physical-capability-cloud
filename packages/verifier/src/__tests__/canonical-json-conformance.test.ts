import { it } from "vitest";
import { canonicalJSON } from "../capture/verifier.js";
import { assertDepartures } from "../../../spec/conformance/compare.mjs";

it("copy 4 verifier-capture runs every vector with exactly its pinned departures", () => {
  assertDepartures("verifier-capture", canonicalJSON);
});
