/**
 * The request limiter keeps at most a fixed number of counted networks; when it is full, the
 * oldest goes first. Seen through the limiter itself: an evicted network starts a fresh count.
 */
import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { __resetRateLimitState, __setRateLimitCountedCapForTest, rateLimiter } from "../middleware/rate-limiter.js";

afterEach(() => __resetRateLimitState());

async function limitedApp() {
  const app = Fastify({ logger: false });
  await app.register(rateLimiter);
  app.get("/api/test", async () => ({ ok: true }));
  return app;
}

const remaining = async (app: Awaited<ReturnType<typeof limitedApp>>, remoteAddress: string) =>
  Number((await app.inject({ method: "GET", url: "/api/test", remoteAddress })).headers["ratelimit-remaining"]);

describe("the request limiter's map of counted networks has an upper size", () => {
  it("with a cap of three, a fourth network pushes out the oldest, whose count starts again", async () => {
    __setRateLimitCountedCapForTest(3);
    const app = await limitedApp();
    const first = await remaining(app, "198.51.100.1");
    expect(await remaining(app, "198.51.100.1")).toBe(first - 1);
    await remaining(app, "198.51.100.2");
    await remaining(app, "198.51.100.3");
    // Still within the cap: the first network keeps its count.
    expect(await remaining(app, "198.51.100.1")).toBe(first - 2);
    await remaining(app, "198.51.100.4");
    await remaining(app, "198.51.100.5");
    // The fourth network pushed out the oldest, the first; its count starts again.
    expect(await remaining(app, "198.51.100.1")).toBe(first);
    await app.close();
  });
});
