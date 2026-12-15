import { it } from "vitest";
import { canonicalize } from "../verifier-exact.js";
import { assertDepartures } from "../../../spec/conformance/compare.mjs";

it("copy 5 touchstone-verifier-exact runs every vector with exactly its pinned departures", () => {
  assertDepartures("touchstone-verifier-exact", canonicalize);
});
