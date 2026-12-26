/**
 * A configured public URL may carry a base path. Sign-in compares the origin; links that the
 * server hands out keep the path.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { publicOrigin } from "../services/public-origin.js";
import { contextPackRoutes } from "../routes/context-pack.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("public origin with a base path", () => {
  it("keeps the path in baseUrl and leaves origin and host without it", () => {
    const site = publicOrigin({ PCC_PUBLIC_URL: "https://TEST_host.example/gateway/", NODE_ENV: "production" });
    expect(site).toMatchObject({
      origin: "https://test_host.example",
      host: "test_host.example",
      baseUrl: "https://test_host.example/gateway",
    });
    expect(publicOrigin({ PCC_PUBLIC_URL: "https://TEST_host.example", NODE_ENV: "production" }).baseUrl)
      .toBe("https://test_host.example");
  });

  it("names the configured path in the context pack's links", async () => {
    vi.stubEnv("PCC_PUBLIC_URL", "https://TEST_host.example/gateway");
    const app = Fastify({ logger: false });
    await app.register(contextPackRoutes);
    const res = await app.inject({ method: "GET", url: "/agent-context-pack.json", headers: { host: "TEST_other.invalid" } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("https://test_host.example/gateway/api/");
    expect(res.body).not.toContain("TEST_other.invalid");
    await app.close();
  });
});
