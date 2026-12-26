/**
 * Some writes over HTTP need the administrator (reputation, another wallet's contributor
 * profile). Route tests of the logic behind them act as the administrator: every inject
 * carries one X-Admin-Key equal to a test PCC_ADMIN_KEY.
 */
import { vi } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";

export const TEST_ADMIN_KEY = "TEST_admin_key";

export function actAsAdministrator(app: FastifyInstance): FastifyInstance {
  vi.stubEnv("PCC_ADMIN_KEY", TEST_ADMIN_KEY);
  const inject = app.inject.bind(app) as (o: InjectOptions) => ReturnType<FastifyInstance["inject"]>;
  (app as unknown as { inject: (o: InjectOptions) => unknown }).inject = (o: InjectOptions) =>
    inject({ ...o, headers: { "x-admin-key": TEST_ADMIN_KEY, ...(o.headers ?? {}) } });
  return app;
}
