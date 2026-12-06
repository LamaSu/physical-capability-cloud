import { it } from "vitest";
import * as canonicalizeModule from "canonicalize";
import { assertDepartures } from "../../../spec/conformance/compare.mjs";

// The same namespace/default interop used by sign-card.ts and verify-card.ts.
const canonicalize = (canonicalizeModule as unknown as {
  default: (input: unknown) => string | undefined;
}).default;

it("copy 8 npm-canonicalize runs every vector with exactly its pinned departures", () => {
  assertDepartures("npm-canonicalize", canonicalize);
});
