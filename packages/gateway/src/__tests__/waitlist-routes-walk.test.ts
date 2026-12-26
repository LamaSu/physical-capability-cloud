/**
 * Every route of routes/waitlist.ts, walked by nobody signed in and by a stranger's proven wallet:
 * the public forms answer them as anyone, the administrator's lists refuse them exactly as they
 * refuse a wrong token. No stored row, exported row or log line carries the caller's address; the
 * per-address limit still reads it. The review token is compared as fixed-length digests with
 * crypto.timingSafeEqual.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const STAND_IN_crypto = vi.hoisted(() => ({ timingSafeEqual: null as null | { mock: { calls: unknown[][] }; mockClear(): unknown } }));
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  STAND_IN_crypto.timingSafeEqual = vi.fn(real.timingSafeEqual);
  return { ...real, default: { ...real, timingSafeEqual: STAND_IN_crypto.timingSafeEqual }, timingSafeEqual: STAND_IN_crypto.timingSafeEqual };
});

import { GATEWAY_LOGGER_OPTIONS } from "../services/telemetry-privacy.js";

const TEST_TOKEN = "TEST_waitlist_review_token";
const TEST_STRANGER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // local chain 31337 test account 2
const TEST_CALLER_ADDRESS = "127.0.0.77";
const TEST_OLD_ROW_ADDRESS = "127.0.0.66";

let dir: string;
let waitlist: typeof import("../routes/waitlist.js");
let app: FastifyInstance;
let logs: string[];

/** Stands in for the API gate's proof: a request with this header carries a stranger's proven wallet. */
function STAND_IN_strangerProof(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    if (req.headers["x-test-stranger"] !== "1") return;
    const r = req as unknown as Record<string, unknown>;
    r.provenWallet = TEST_STRANGER.toLowerCase();
    r.provenWalletCarrier = "key";
    r.userId = TEST_STRANGER.toLowerCase();
    r.operatorId = TEST_STRANGER.toLowerCase();
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "waitlist-walk-"));
  vi.stubEnv("PCC_DB_PATH", join(dir, "pcc.sqlite"));
  waitlist = await import("../routes/waitlist.js");
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const f of ["waitlist.jsonl", "beta-applications.jsonl"]) rmSync(join(dir, f), { force: true });
  // A row stored before signups stopped recording the caller's address.
  writeFileSync(join(dir, "waitlist.jsonl"), `${JSON.stringify({ id: "wl-old", leadId: "TEST_old_lead", email: "test-old@example.test", ip: TEST_OLD_ROW_ADDRESS })}\n`);
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", TEST_TOKEN);
  waitlist.__resetWaitlistLimits();
  waitlist.__resetBetaSignupLimits();
  logs = [];
  app = Fastify({ logger: { ...GATEWAY_LOGGER_OPTIONS, level: "info", stream: { write: (l: string) => { logs.push(l); } } } });
  STAND_IN_strangerProof(app);
  await app.register(waitlist.waitlistRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });

const CALLERS: Array<[string, Record<string, string>]> = [
  ["nobody signed in", {}],
  ["a stranger's wallet", { "x-test-stranger": "1", authorization: "Bearer TEST_stranger_session" }],
];

function inject(opts: InjectOptions) {
  return app.inject({ remoteAddress: TEST_CALLER_ADDRESS, ...opts });
}

function storedText(): string {
  return ["waitlist.jsonl", "beta-applications.jsonl"]
    .map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "")).join("");
}

describe("waitlist routes, walked by callers without the review token", () => {
  it.each(CALLERS)("%s: the public forms answer, the administrator's lists refuse as for a wrong token", async (_who, headers) => {
    const refusal = { error: "forbidden", message: "Admin token required (X-Admin-Token)." };
    const walk: Array<[InjectOptions, number, unknown?]> = [
      [{ method: "GET", url: "/summit?ref=TEST_query_marker" }, 200],
      [{ method: "POST", url: "/api/waitlist?ref=TEST_query_marker", payload: { email: "test-walk@example.test" } }, 200],
      [{ method: "POST", url: "/api/beta-apply", payload: { email: "test-beta@example.test", name: "TEST name", role: "operator" } }, 200],
      [{ method: "GET", url: "/api/waitlist/count?TEST_query_marker=1" }, 200],
      [{ method: "GET", url: "/api/admin/waitlist" }, 403, refusal],
      [{ method: "GET", url: "/api/admin/beta-apply" }, 403, refusal],
      [{ method: "POST", url: "/api/admin/beta-apply/remove", payload: { email: "test-beta@example.test" } }, 403, refusal],
    ];
    for (const [opts, status, body] of walk) {
      const res = await inject({ ...opts, headers: { ...headers, ...(opts.headers ?? {}) } });
      expect(res.statusCode, `${opts.method} ${opts.url}`).toBe(status);
      if (body) {
        expect(res.json()).toEqual(body);
        const wrong = await inject({ ...opts, headers: { ...headers, "x-admin-token": `${TEST_TOKEN}x` } });
        expect({ status: wrong.statusCode, body: wrong.json() }, `wrong token ${opts.url}`).toEqual({ status, body });
      }
    }
    expect(storedText()).toContain("test-walk@example.test");
    expect(storedText()).not.toContain(TEST_CALLER_ADDRESS);
    const logged = logs.join("");
    expect(logged).toContain("request completed");
    for (const leak of [TEST_CALLER_ADDRESS, "TEST_query_marker", TEST_STRANGER.toLowerCase(), "remoteAddress"]) expect(logged).not.toContain(leak);
  });

  it("the administrator's list exports no caller address, also of a row stored with one", async () => {
    await inject({ method: "POST", url: "/api/waitlist", payload: { email: "test-new@example.test" } });
    const res = await inject({ method: "GET", url: "/api/admin/waitlist", headers: { "x-admin-token": TEST_TOKEN } });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.email)).toEqual(["test-old@example.test", "test-new@example.test"]);
    for (const item of items) expect(item).not.toHaveProperty("ip");
    expect(res.body).not.toContain(TEST_OLD_ROW_ADDRESS);
  });

  it("the per-address limit still reads the caller's address", async () => {
    const apply = (remoteAddress: string, n: number) => app.inject({
      method: "POST", url: "/api/beta-apply", remoteAddress,
      payload: { email: `test-limit-${n}@example.test`, name: "TEST name", role: "operator" },
    });
    for (let n = 0; n < 10; n++) expect((await apply(TEST_CALLER_ADDRESS, n)).statusCode).toBe(200);
    expect((await apply(TEST_CALLER_ADDRESS, 10)).statusCode).toBe(429);
    expect((await apply("127.0.0.78", 11)).statusCode).toBe(200);
    expect(storedText()).not.toContain(TEST_CALLER_ADDRESS);
  });

  it("compares the review token as two fixed-length digests in constant time", async () => {
    STAND_IN_crypto.timingSafeEqual!.mockClear();
    const res = await inject({ method: "GET", url: "/api/admin/waitlist", headers: { "x-admin-token": "TEST_short" } });
    expect(res.statusCode).toBe(403);
    expect(STAND_IN_crypto.timingSafeEqual).toHaveBeenCalledOnce();
    const [a, b] = STAND_IN_crypto.timingSafeEqual!.mock.calls[0]! as [Buffer, Buffer];
    expect([a.length, b.length]).toEqual([32, 32]);
  });
});
