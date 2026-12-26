import { onTestFinished, vi } from "vitest";
import type { FastifyRequest } from "fastify";

/** The administrator's secret the stand-in opener carries. */
export const TEST_ADMIN_OPENER_KEY = "TEST_admin_opener_key";

/**
 * A stand-in request of the administrator, for tests that open an order the server pays for itself
 * by calling createJobFromSession directly. It sets PCC_ADMIN_KEY and the server-spend limits for the running test only.
 */
export function adminOpener(): FastifyRequest {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("PCC_ADMIN_KEY", TEST_ADMIN_OPENER_KEY);
  vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1000");
  vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
  vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
  return {
    headers: { "x-admin-key": TEST_ADMIN_OPENER_KEY },
    raw: { rawHeaders: ["x-admin-key", TEST_ADMIN_OPENER_KEY] },
  } as unknown as FastifyRequest;
}
