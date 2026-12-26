/**
 * Through createGateway with PCC_TRUSTED_PROXY_HOPS=2 and PCC_OUTER_PROXY=cloudflare: the start
 * logs the proxy trust once, and the gateway's own limits count a call that reaches the inner
 * proxy directly by the caller's address, whatever the caller wrote, and a call through the
 * outer proxy by the visitor's address.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const { STAND_IN_logCalls } = vi.hoisted(() => ({ STAND_IN_logCalls: [] as unknown[] }));

vi.mock("../middleware/rate-limiter.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../middleware/rate-limiter.js")>();
  return {
    ...real,
    logProxyTrust: (...args: Parameters<typeof real.logProxyTrust>) => {
      STAND_IN_logCalls.push(args[1]);
      return real.logProxyTrust(...args);
    },
  };
});

const TEST_INNER_PROXY = "10.0.0.2";
const TEST_CLOUDFLARE_EDGE = "173.245.48.5";
let app: FastifyInstance | undefined;

beforeAll(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("WORKFLOW_DB_PATH", ":memory:");
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("COOKIE_SECRET", "TEST_cookie_secret");
  vi.stubEnv("PCC_PUBLIC_URL", "http://127.0.0.2:4599");
  vi.stubEnv("PCC_TRUSTED_PROXY_HOPS", "2");
  vi.stubEnv("PCC_OUTER_PROXY", "cloudflare");
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 180000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

const remaining = async (xff: string) => {
  const res = await app!.inject({ method: "GET", url: "/api/waitlist/count", remoteAddress: TEST_INNER_PROXY, headers: { "x-forwarded-for": xff } });
  expect(res.statusCode).toBe(200);
  return Number(res.headers["ratelimit-remaining"]);
};

it("the start logs the proxy trust once: two proxies, the outer one checked", () => {
  expect(STAND_IN_logCalls).toEqual([expect.objectContaining({ hops: 2, outerChecked: true })]);
});

it("the gateway's limit counts a direct caller by its own address and a visitor through the outer proxy by theirs", async () => {
  // Directly to the inner proxy from 198.51.100.9: what the caller wrote to its left does not change the count.
  const first = await remaining("203.0.113.1, 198.51.100.9");
  const second = await remaining("203.0.113.2, 198.51.100.9");
  expect(second).toBe(first - 1);
  // Through Cloudflare: the visitor 203.0.113.1 has a count of its own.
  const visitor = await remaining(`203.0.113.1, ${TEST_CLOUDFLARE_EDGE}`);
  expect(visitor).toBe(first);
});
