/**
 * Through createGateway: production with PCC_TRUSTED_PROXY_HOPS=1 counts the
 * address the one proxy appended, whatever the caller wrote to its left; and a
 * production gateway without the setting does not start.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance | undefined;

beforeAll(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("WORKFLOW_DB_PATH", ":memory:");
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("COOKIE_SECRET", "TEST_cookie_secret");
  vi.stubEnv("PCC_TRUSTED_PROXY_HOPS", "1");
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 180000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

it("a caller-written X-Forwarded-For entry does not change the counted address", async () => {
  const send = (left: string) => app!.inject({
    method: "GET", url: "/api/waitlist/count", remoteAddress: "10.0.0.2",
    headers: { "x-forwarded-for": `${left}, 198.51.100.77` },
  });
  for (let i = 0; i < 200; i++) expect((await send(`203.0.113.${i % 250}`)).statusCode).toBe(200);
  const over = await send("192.0.2.123");
  expect(over.statusCode).toBe(429);
  // Another real client behind the same proxy has its own count.
  const other = await app!.inject({ method: "GET", url: "/api/waitlist/count", remoteAddress: "10.0.0.2", headers: { "x-forwarded-for": "198.51.100.78" } });
  expect(other.statusCode).toBe(200);
});

it("production refuses to start without the setting", async () => {
  vi.stubEnv("PCC_TRUSTED_PROXY_HOPS", "");
  const { createGateway } = await import("../server.js");
  await expect(createGateway(0)).rejects.toThrow(/PCC_TRUSTED_PROXY_HOPS is not set/);
  vi.stubEnv("PCC_TRUSTED_PROXY_HOPS", "1");
}, 60000);
