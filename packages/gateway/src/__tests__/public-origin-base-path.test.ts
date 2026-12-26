/**
 * A configured public URL may not carry a path: the start refuses it by name and says which origin to set.
 * A closing slash alone is no path. `baseUrl` stays and equals `origin`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { publicOrigin, PublicOriginUnconfiguredError } from "../services/public-origin.js";
import { contextPackRoutes } from "../routes/context-pack.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("public origin without a path", () => {
  it("refuses a path by name and names the origin to set, in production and outside it", () => {
    for (const NODE_ENV of ["production", "development"]) {
      for (const PCC_PUBLIC_URL of ["https://TEST_host.example/pcc", "https://TEST_host.example/pcc/", "https://TEST_host.example/a/b"]) {
        let caught: unknown;
        try { publicOrigin({ PCC_PUBLIC_URL, NODE_ENV }); } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(PublicOriginUnconfiguredError);
        expect((caught as PublicOriginUnconfiguredError).reason).toBe("path");
        expect((caught as Error).message).toBe(
          "public_origin_unconfigured: PCC_PUBLIC_URL may not carry a path, because the server is served from the root of its address; set it to https://test_host.example",
        );
      }
    }
  });

  it("names the older setting when the path comes from it", () => {
    let caught: unknown;
    try { publicOrigin({ PCC_GATEWAY_URL: "https://TEST_host.example/pcc", NODE_ENV: "production" }); } catch (err) { caught = err; }
    expect((caught as PublicOriginUnconfiguredError).reason).toBe("path");
    expect((caught as Error).message).toBe(
      "public_origin_unconfigured: PCC_GATEWAY_URL may not carry a path, because the server is served from the root of its address; set it to https://test_host.example",
    );
  });

  it("takes the origin with and without the closing slash, and baseUrl equals origin", () => {
    for (const PCC_PUBLIC_URL of ["https://TEST_host.example", "https://TEST_host.example/"]) {
      const site = publicOrigin({ PCC_PUBLIC_URL, NODE_ENV: "production" });
      expect(site).toEqual({
        origin: "https://test_host.example",
        host: "test_host.example",
        hostname: "test_host.example",
        baseUrl: "https://test_host.example",
      });
    }
  });

  it("the gateway's start refuses a path", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DATABASE_URL", ":memory:");
    vi.stubEnv("PCC_SEED_DATA", "false");
    vi.stubEnv("SERVE_DASHBOARD", "false");
    vi.stubEnv("PCC_PUBLIC_URL", "https://TEST_host.example/pcc");
    const { createGateway } = await import("../server.js");
    // createGateway builds the routes; start() is where the address is checked before anything listens.
    const gateway = await createGateway(0);
    try {
      await expect(gateway.start()).rejects.toThrow(/PCC_PUBLIC_URL may not carry a path.*set it to https:\/\/test_host\.example$/);
    } finally {
      await gateway.app.close();
    }
  }, 180_000);

  it("the context pack's links name the origin", async () => {
    vi.stubEnv("PCC_PUBLIC_URL", "https://TEST_host.example/");
    const app = Fastify({ logger: false });
    await app.register(contextPackRoutes);
    const res = await app.inject({ method: "GET", url: "/agent-context-pack.json", headers: { host: "TEST_other.invalid" } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("https://test_host.example/api/");
    expect(res.body).not.toContain("TEST_other.invalid");
    await app.close();
  });
});
