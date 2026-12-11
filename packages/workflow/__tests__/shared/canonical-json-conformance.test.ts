import { it } from "vitest";
import { canonicalJSON } from "../../src/shared/canonical-json.js";
import { assertDepartures } from "../../../spec/conformance/compare.mjs";

it("copy 3 workflow-canonical-json runs every vector with exactly its pinned departures", () => {
  assertDepartures("workflow-canonical-json", canonicalJSON);
});
