/**
 * In production only the site's own origins may make credentialed requests;
 * the local development origins need development or test mode.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { corsDelegator, isAllowedOrigin, isDevelopmentOrigin } from "../middleware/security-hardening.js";

const DEV = ["http://localhost:5173", "http://localhost:3200", "http://127.0.0.1:5173", "http://127.0.0.1:3200"];

afterEach(() => { vi.unstubAllEnvs(); });

async function preflight(origin: string) {
  const app = Fastify({ logger: false });
  await app.register(cors, { delegator: corsDelegator });
  app.post("/api/TEST_write", async () => ({ ok: true }));
  const res = await app.inject({
    method: "OPTIONS", url: "/api/TEST_write",
    headers: { origin, "access-control-request-method": "POST" },
  });
  await app.close();
  return res;
}

describe("credentialed origins by mode", () => {
  it("production allows the site's origins and refuses the development ones", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isAllowedOrigin("https://capability.network")).toBe(true);
    for (const origin of DEV) {
      expect(isAllowedOrigin(origin)).toBe(false);
      expect(isDevelopmentOrigin(origin)).toBe(false);
    }
    const site = await preflight("https://capability.network");
    expect(site.headers["access-control-allow-origin"]).toBe("https://capability.network");
    expect(site.headers["access-control-allow-credentials"]).toBe("true");
    const local = await preflight("http://localhost:5173");
    expect(local.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("an unset mode is not development mode", () => {
    vi.stubEnv("NODE_ENV", "");
    for (const origin of DEV) expect(isAllowedOrigin(origin)).toBe(false);
  });

  it("development mode allows the local origins", async () => {
    vi.stubEnv("NODE_ENV", "development");
    for (const origin of DEV) expect(isAllowedOrigin(origin)).toBe(true);
    const local = await preflight("http://localhost:5173");
    expect(local.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });
});
