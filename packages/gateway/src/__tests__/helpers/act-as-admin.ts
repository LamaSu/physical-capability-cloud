import type { FastifyInstance } from "fastify";

/** The admin secret these route tests run under, for routes that need the admin or a proven operator. */
export const TEST_ADMIN_KEY = "TEST_route_admin_key";

/** Every request on `app` carries the admin secret, so tests of other rules run as the admin. */
export function actAsAdmin(app: FastifyInstance): void {
  process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
  app.addHook("onRequest", async (req) => {
    req.headers["x-admin-key"] = TEST_ADMIN_KEY;
  });
}
