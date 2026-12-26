import { afterEach, describe, expect, it, vi } from "vitest";
import { pccFetch } from "../api.js";

function STAND_IN_fetch(status: number, body: string, headers: Record<string, string> = {}) {
  return vi.fn(async () => new Response(body, { status, headers }));
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("a gateway refusal tells the agent when to try again", () => {
  it("a 429 with Retry-After: 8 ends with the time to wait", async () => {
    vi.stubGlobal("fetch", STAND_IN_fetch(429, '{"error":"rate_limited","message":"TEST_too many"}', { "Retry-After": "8" }));
    await expect(pccFetch("/api/jobs")).rejects.toThrow(
      /^PCC API 429: \{"error":"rate_limited","message":"TEST_too many"\} Try again in 8 seconds \(Retry-After\)\.$/,
    );
  });

  it("a Retry-After given as a date 8 s ahead ends with the same time to wait", async () => {
    const STAND_IN_now = Date.parse("2030-01-01T00:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(STAND_IN_now);
    vi.stubGlobal("fetch", STAND_IN_fetch(503, '{"error":"TEST_off"}', { "Retry-After": new Date(STAND_IN_now + 8_000).toUTCString() }));
    await expect(pccFetch("/api/jobs")).rejects.toThrow(/^PCC API 503: \{"error":"TEST_off"\} Try again in 8 seconds \(Retry-After\)\.$/);
  });

  it("a Retry-After of 0 adds no time to wait", async () => {
    vi.stubGlobal("fetch", STAND_IN_fetch(429, '{"error":"TEST_busy"}', { "Retry-After": "0" }));
    await expect(pccFetch("/api/jobs")).rejects.toThrow(/^PCC API 429: \{"error":"TEST_busy"\}$/);
  });

  it("a 400 without the header is unchanged", async () => {
    vi.stubGlobal("fetch", STAND_IN_fetch(400, '{"error":"TEST_bad"}'));
    await expect(pccFetch("/api/jobs")).rejects.toThrow(/^PCC API 400: \{"error":"TEST_bad"\}$/);
  });
});
