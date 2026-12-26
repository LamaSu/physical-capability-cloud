import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { __resetRateLimitState, rateLimiter, trustedProxySetting } from "../middleware/rate-limiter.js";

const PROXY = "10.0.0.2";
const CLIENT = "198.51.100.7";

async function limitedApp(hops: number) {
  const app = Fastify({ logger: false, trustProxy: hops });
  await app.register(rateLimiter);
  app.get("/api/test", async (req) => ({ ip: req.ip }));
  app.post("/mcp", async () => ({ ok: true }));
  app.get("/api/health", async () => ({ ok: true }));
  app.get("/health", async () => ({ ok: true }));
  return app;
}

describe("the client address follows the configured proxy hops", () => {
  afterEach(() => __resetRateLimitState());

  it("production refuses to start without PCC_TRUSTED_PROXY_HOPS, by name", () => {
    expect(() => trustedProxySetting({ NODE_ENV: "production" })).toThrow(/PCC_TRUSTED_PROXY_HOPS is not set/);
    expect(() => trustedProxySetting({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: " " })).toThrow(/PCC_TRUSTED_PROXY_HOPS is not set/);
  });

  it("accepts a whole number from 0 to 8 and refuses anything else", () => {
    expect(trustedProxySetting({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: "2", PCC_OUTER_PROXY: "any" })).toBe(2);
    expect(trustedProxySetting({ NODE_ENV: "development" })).toBe(0);
    for (const bad of ["true", "-1", "1.5", "9", "TEST_hops"]) {
      expect(() => trustedProxySetting({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: bad })).toThrow(/whole number from 0 to 8/);
    }
  });

  it("an X-Forwarded-For entry the caller writes does not change the counted address", async () => {
    const app = await limitedApp(1);
    for (let i = 0; i < 200; i++) {
      const res = await app.inject({
        method: "GET", url: "/api/test", remoteAddress: PROXY,
        headers: { "x-forwarded-for": `203.0.113.${i % 250}, ${CLIENT}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ip).toBe(CLIENT);
    }
    const over = await app.inject({
      method: "GET", url: "/api/test", remoteAddress: PROXY,
      headers: { "x-forwarded-for": `192.0.2.250, ${CLIENT}` },
    });
    expect(over.statusCode).toBe(429);
    await app.close();
  });

  it("with no proxy configured the socket address counts and the header is ignored", async () => {
    const app = await limitedApp(0);
    const res = await app.inject({ method: "GET", url: "/api/test", remoteAddress: CLIENT, headers: { "x-forwarded-for": "203.0.113.1" } });
    expect(res.json().ip).toBe(CLIENT);
    await app.close();
  });

  it("the limit holds outside /api/: /mcp and unmatched paths count toward it", async () => {
    const app = await limitedApp(0);
    for (let i = 0; i < 100; i++) {
      expect((await app.inject({ method: "POST", url: "/mcp", remoteAddress: CLIENT, payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/TEST_unmatched", remoteAddress: CLIENT, payload: {} })).statusCode).toBe(404);
    }
    expect((await app.inject({ method: "POST", url: "/TEST_unmatched", remoteAddress: CLIENT, payload: {} })).statusCode).toBe(429);
    expect((await app.inject({ method: "POST", url: "/mcp", remoteAddress: CLIENT, payload: {} })).statusCode).toBe(429);
    // Health checks stay outside the count.
    expect((await app.inject({ method: "GET", url: "/health", remoteAddress: CLIENT })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/health", remoteAddress: CLIENT })).statusCode).toBe(200);
    await app.close();
  });
});
