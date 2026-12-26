/**
 * The files of the pages have an allowance of their own. The gateway serves a small dashboard
 * folder (SERVE_DASHBOARD); a GET or HEAD that its static handler or page fallback answers is
 * counted in the files' allowance, every other call in the API's, and the two never touch.
 * Files under /assets/ (hash-named) and /fonts/ carry long cache lifetimes; nothing else does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetRateLimitState, __setRateLimitMaxForTest } from "../middleware/rate-limiter.js";

const API = "/api/capabilities";
const ASSET = "/assets/TEST_app-0123abcd.js";
const FONT = "/fonts/TEST_face.woff2";
const PAGE_FILE = "/TEST_page.css";
const IMMUTABLE = "public, max-age=31536000, immutable";

let dashboard: string;
let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("WORKFLOW_DB_PATH", ":memory:");
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("SERVE_DASHBOARD", "true");
  dashboard = await mkdtemp(join(tmpdir(), "page-files-"));
  await mkdir(join(dashboard, "assets"));
  await mkdir(join(dashboard, "fonts"));
  await writeFile(join(dashboard, "index.html"), "<!doctype html><title>TEST_index</title>");
  await writeFile(join(dashboard, ASSET), "console.log('TEST_asset');");
  await writeFile(join(dashboard, FONT), "TEST_font");
  await writeFile(join(dashboard, PAGE_FILE), "body{}");
  vi.stubEnv("DASHBOARD_PATH", dashboard);
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 180000);

afterEach(() => __resetRateLimitState());

afterAll(async () => {
  await app?.close();
  if (dashboard) await rm(dashboard, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const get = (url: string, remoteAddress: string, method: "GET" | "HEAD" | "POST" = "GET") =>
  app.inject({ method, url, remoteAddress });

describe("the files of the pages have an allowance of their own", () => {
  it("250 files and 200 API calls in one minute all answer; the 201st API call is refused while a file still answers", async () => {
    const files = [ASSET, FONT, PAGE_FILE, "/jobs/TEST_page"];
    for (let i = 0; i < 250; i++) {
      const res = await get(files[i % files.length]!, "192.0.2.41");
      expect(res.statusCode).toBe(200);
      expect(res.headers["ratelimit-limit"]).toBe("3000");
    }
    for (let i = 0; i < 200; i++) {
      const res = await get(API, "192.0.2.41");
      expect(res.statusCode).toBe(200);
      expect(res.headers["ratelimit-limit"]).toBe("200");
      expect(res.headers["ratelimit-remaining"]).toBe(String(199 - i));
    }
    const refused = await get(API, "192.0.2.41");
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("rate_limited");
    expect(refused.headers["retry-after"]).toBe(refused.headers["ratelimit-reset"]);

    const file = await get(ASSET, "192.0.2.41");
    expect(file.statusCode).toBe(200);
    expect(file.headers["ratelimit-limit"]).toBe("3000");
    expect(file.headers["ratelimit-remaining"]).toBe(String(3000 - 251));
  }, 120000);

  it("the first file above its allowance is refused while the API still answers", async () => {
    __setRateLimitMaxForTest(5, 8);
    for (let i = 0; i < 8; i++) expect((await get(PAGE_FILE, "192.0.2.42")).statusCode).toBe(200);
    const refused = await get(ASSET, "192.0.2.42");
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("rate_limited");
    expect(refused.headers["ratelimit-limit"]).toBe("8");
    expect(refused.headers["retry-after"]).toBe(refused.headers["ratelimit-reset"]);
    // A refusal never carries a cache lifetime, neither the file's nor any other.
    expect(refused.headers["cache-control"]).toBeUndefined();

    const api = await get(API, "192.0.2.42");
    expect(api.statusCode).toBe(200);
    expect(api.headers["ratelimit-limit"]).toBe("5");
    expect(api.headers["ratelimit-remaining"]).toBe("4");
  });

  it("addresses that only look like a file, and every other method, count in the API's allowance", async () => {
    for (const url of ["/api/x.css", "/mcp/x.js", "/sse/x.png", "/.well-known/x.json"]) {
      const res = await get(url, "192.0.2.43");
      expect(res.headers["ratelimit-limit"], url).toBe("200");
    }
    const post = await get(PAGE_FILE, "192.0.2.43", "POST");
    expect(post.headers["ratelimit-limit"]).toBe("200");
    expect(post.headers["ratelimit-remaining"]).toBe("195");
    // The files' count was never touched by those five.
    const file = await get("/x.css", "192.0.2.43");
    expect(file.headers["ratelimit-limit"]).toBe("3000");
    expect(file.headers["ratelimit-remaining"]).toBe("2999");
  });

  it("HEAD of a file counts as a file", async () => {
    const head = await get(ASSET, "192.0.2.44", "HEAD");
    expect(head.statusCode).toBe(200);
    expect(head.headers["ratelimit-limit"]).toBe("3000");
    expect(head.headers["cache-control"]).toBe(IMMUTABLE);
    const unmatched = await get("/jobs/TEST_page", "192.0.2.44", "HEAD");
    expect(unmatched.headers["ratelimit-limit"]).toBe("3000");
    expect(unmatched.headers["ratelimit-remaining"]).toBe("2998");
  });

  it("two addresses of one IPv6 network share the files' allowance; another network does not", async () => {
    __setRateLimitMaxForTest(200, 2);
    expect((await get(ASSET, "2001:db8::1")).statusCode).toBe(200);
    expect((await get(ASSET, "2001:db8::2")).statusCode).toBe(200);
    expect((await get(ASSET, "2001:db8::3")).statusCode).toBe(429);
    expect((await get(ASSET, "2001:db8:0:1::1")).statusCode).toBe(200);
  });

  it("hash-named assets are immutable, fonts last a week, other files and pages stay as before", async () => {
    expect((await get(ASSET, "192.0.2.45")).headers["cache-control"]).toBe(IMMUTABLE);
    expect((await get(FONT, "192.0.2.45")).headers["cache-control"]).toBe("public, max-age=604800");
    expect((await get(PAGE_FILE, "192.0.2.45")).headers["cache-control"]).toBe("public, max-age=0");
    // A made-up name under /assets/ answers 404 that no cache keeps, never the page or a lifetime.
    const missing = await get("/assets/TEST_missing-ffff.js", "192.0.2.45");
    expect(missing.statusCode).toBe(404);
    expect(missing.body).not.toContain("TEST_index");
    expect(missing.headers["cache-control"]).toBe("no-store");
    expect(missing.headers["ratelimit-limit"]).toBe("3000");
  });
});
