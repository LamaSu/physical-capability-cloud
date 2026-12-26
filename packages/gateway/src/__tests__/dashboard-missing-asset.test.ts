import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("files of the pages: a missing file under /assets/", () => {
  let gateway: FastifyInstance | undefined;
  let dashboardPath: string | undefined;

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      NODE_ENV: "production", DATABASE_URL: ":memory:", PCC_DB_PATH: ":memory:", WORKFLOW_DB_PATH: ":memory:",
      PCC_SEED_DATA: "false", SERVE_DASHBOARD: "true", ENABLE_MOCK_STREAMING: "false",
      SETTLEMENT_KEEPER_ENABLED: "false", ERC8004_SWEEPER_DISABLED: "true", LIT_PROTOCOL_REAL: "false",
      SENTRY_DSN: "", VITE_SENTRY_DSN: "", POSTHOG_API_KEY: "", VITE_POSTHOG_KEY: "",
      COOKIE_SECRET: "TEST_missing-asset-cookie-secret-0123456789",
    })) vi.stubEnv(key, value);
    dashboardPath = mkdtempSync(join(tmpdir(), "pcc-missing-asset-"));
    mkdirSync(join(dashboardPath, "assets"));
    writeFileSync(join(dashboardPath, "assets", "TEST-present.js"), "console.log(1);");
    writeFileSync(join(dashboardPath, "index.html"), "<!doctype html><title>STAND_IN_ spa shell</title>");
    vi.stubEnv("DASHBOARD_PATH", dashboardPath);
    const { createGateway } = await import("../server.js");
    gateway = (await createGateway(0)).app;
    await gateway.ready();
  }, 120_000);

  afterAll(async () => {
    try {
      await gateway?.close();
      const { stopDemandSnapshotCron } = await import("../routes/admin-demand.js");
      const { stopJobOffersSweeper } = await import("../services/job-offers-sweeper.js");
      const { resetKernelService } = await import("../services/kernel-service.js");
      stopDemandSnapshotCron();
      stopJobOffersSweeper();
      resetKernelService();
    } finally {
      vi.unstubAllEnvs();
      if (dashboardPath) rmSync(dashboardPath, { recursive: true, force: true });
    }
  });

  for (const method of ["GET", "HEAD"] as const) {
    it(`${method} of a missing file answers 404, not stored`, async () => {
      const r = await gateway!.inject({ method, url: "/assets/TEST-gone-1234.js" });
      expect(r.statusCode).toBe(404);
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.headers["content-type"]).not.toContain("text/html");
    });

    it(`${method} of a file that exists still answers it`, async () => {
      const r = await gateway!.inject({ method, url: "/assets/TEST-present.js" });
      expect(r.statusCode).toBe(200);
      if (method === "GET") expect(r.body).toBe("console.log(1);");
    });

    it(`${method} of a page's path still answers the page`, async () => {
      const r = await gateway!.inject({ method, url: "/TEST-some-page" });
      expect(r.statusCode).toBe(200);
      expect(r.headers["content-type"]).toContain("text/html");
    });
  }
});
