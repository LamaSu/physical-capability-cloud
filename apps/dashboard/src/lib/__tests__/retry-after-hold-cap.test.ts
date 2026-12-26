/**
 * The hold that a 429 starts covers every call of the page, so it lasts at most a minute, the
 * window of the gateway's general limit. A route's own longer wait (an hourly budget, say) stays
 * with that route's answer and doesn't stop the whole page for an hour.
 */
import { describe, expect, it } from "vitest";
import { askAgainAfter, noteRetryAfter } from "../api.js";

const STAND_IN_429 = (retryAfter: string) => new Response("{}", { status: 429, headers: { "Retry-After": retryAfter } });

describe("the page-wide hold after a 429", () => {
  it("Retry-After 30 holds 30 s; Retry-After 3600 holds the page for 60 s, not an hour", () => {
    const t0 = Date.UTC(2026, 0, 1, 10);
    noteRetryAfter(STAND_IN_429("30"), t0);
    expect(askAgainAfter(t0 + 29_000)?.getTime()).toBe(t0 + 30_000);
    expect(askAgainAfter(t0 + 30_000)).toBeNull();

    const t1 = t0 + 3_600_000;
    noteRetryAfter(STAND_IN_429("3600"), t1);
    expect(askAgainAfter(t1 + 59_000)?.getTime()).toBe(t1 + 60_000);
    expect(askAgainAfter(t1 + 60_000)).toBeNull();
  });
});
