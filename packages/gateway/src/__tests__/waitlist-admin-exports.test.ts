import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ADMIN_TOKEN = "test-inbox-admin-token";
const EXPORTS = [
  { path: "/api/admin/waitlist", signup: "/api/waitlist", kind: "waitlist" },
  { path: "/api/admin/beta-apply", signup: "/api/beta-apply", kind: "beta-application" },
] as const;
const PRIVATE_REQUESTS = [
  { method: "POST", path: "/api/admin/beta-apply/remove" },
  { method: "POST", path: "/api/admin/waitlist" },
  { method: "POST", path: "/api/admin/beta-apply" },
  { method: "GET", path: "/api/admin/waitlist/anything" },
  { method: "GET", path: "/api/admin/beta-apply/anything" },
  { method: "GET", path: "/api/admin/waitlist-all" },
  { method: "GET", path: "/api/admin/beta-apply-all" },
  { method: "GET", path: "/api/admin/other-export" },
] as const;

let app: FastifyInstance;
let tmpDir: string;
let isPublicRoute: typeof import("../middleware/api-gate.js").isPublicRoute;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "pcc-admin-inbox-"));
  vi.stubEnv("PCC_DB_PATH", join(tmpDir, "pcc.sqlite"));
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("PCC_SEED_DATA", "false");
  const { createGateway } = await import("../server.js");
  ({ app } = await createGateway(0));
  ({ isPublicRoute } = await import("../middleware/api-gate.js"));
  // Registered stand-ins prove apiGate refuses these paths before any handler runs.
  // The removal POST already has its real handler in waitlistRoutes.
  for (const { method, path } of PRIVATE_REQUESTS) {
    if (path === "/api/admin/beta-apply/remove") continue;
    app.route({ method, url: path, handler: async () => ({ reached: true }) });
  }
  await app.ready();
}, 120_000);

beforeEach(() => {
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", ADMIN_TOKEN);
  rmSync(join(tmpDir, "waitlist.jsonl"), { force: true });
  rmSync(join(tmpDir, "beta-applications.jsonl"), { force: true });
});

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe.each(EXPORTS)("GET $path through the gateway", ({ path, signup, kind }) => {
  it("is public at apiGate for GET and its HEAD twin", () => {
    expect(isPublicRoute(path, "GET")).toBe(true);
    expect(isPublicRoute(`${path}?format=json`, "GET")).toBe(true);
    expect(isPublicRoute(path, "HEAD")).toBe(true);
  });

  it("returns 403 without X-Admin-Token", async () => {
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("forbidden");
  });

  it("returns 403 with the wrong X-Admin-Token", async () => {
    const response = await app.inject({ method: "GET", url: path, headers: { "x-admin-token": "wrong-token" } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("forbidden");
  });

  it("returns 403 when WAITLIST_ADMIN_TOKEN is unset, even with a presented token", async () => {
    vi.stubEnv("WAITLIST_ADMIN_TOKEN", undefined);
    const response = await app.inject({ method: "GET", url: path, headers: { "x-admin-token": ADMIN_TOKEN } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("forbidden");
  });

  it("returns its stored records with only the matching X-Admin-Token", async () => {
    const record = { email: "inbox@example.com", name: "Inbox test", role: "buyer" };
    const submitted = await app.inject({ method: "POST", url: signup, payload: record });
    expect(submitted.statusCode).toBe(200);

    const response = await app.inject({ method: "GET", url: path, headers: { "x-admin-token": ADMIN_TOKEN } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ total: 1, items: [expect.objectContaining({ ...record, kind })] });
  });
});

describe("admin export exceptions stay exact and read-only", () => {
  it.each(PRIVATE_REQUESTS)("$method $path still requires an API key", async ({ method, path }) => {
    expect(isPublicRoute(path, method)).toBe(false);
    const response = await app.inject({
      method,
      url: path,
      headers: { "x-admin-token": ADMIN_TOKEN },
      ...(method === "POST" ? { payload: { email: "inbox@example.com" } } : {}),
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toBe("api_key_required");
  });
});
