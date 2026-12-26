/**
 * The invite check sends a caller's code to the configured identity service as one path segment.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { onboardRoutes } from "../routes/onboard.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/onboard/check/:code", () => {
  it("answers a code with a dot, slash or query as an invalid code and asks the service nothing", async () => {
    const STAND_IN_FETCH = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    const app = Fastify({ logger: false });
    await app.register(onboardRoutes);
    const res = await app.inject({ method: "GET", url: "/api/onboard/check/..%2F..%2Fv1%2Fauth%2FTEST_me%3Fx%3D1" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ valid: false });
    expect(STAND_IN_FETCH).not.toHaveBeenCalled();
    await app.close();
  });

  it("sends a valid code as one path segment of the configured service", async () => {
    const STAND_IN_FETCH = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    const app = Fastify({ logger: false });
    await app.register(onboardRoutes);
    const res = await app.inject({ method: "GET", url: "/api/onboard/check/TEST_code-1" });
    expect(res.statusCode).toBe(404);
    expect(STAND_IN_FETCH).toHaveBeenCalledTimes(1);
    const sent = new URL(String(STAND_IN_FETCH.mock.calls[0]?.[0]));
    expect(sent.pathname).toBe("/v1/hackathon/invite/TEST_code-1");
    expect(sent.search).toBe("");
    await app.close();
  });
});
