/**
 * The waitlist and feedback review routes share one token check (auth/review-token.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import {
  hasReviewToken, reviewTokenOk, __resetReviewTokenTriesForTests,
  REVIEW_TOKEN_WRONG_PER_ADDRESS, REVIEW_TOKEN_WRONG_TOTAL, REVIEW_TOKEN_WINDOW_MS,
} from "../auth/review-token.js";

describe("the review token", () => {
  const TOKEN = "TEST_review_token";

  it("grants the exact token only", () => {
    expect(hasReviewToken(TOKEN, TOKEN)).toBe(true);
    for (const provided of [`${TOKEN} `, TOKEN.toLowerCase(), TOKEN.slice(0, -1), `${TOKEN}x`, "", undefined, [TOKEN, TOKEN], [TOKEN]]) {
      expect(hasReviewToken(provided, TOKEN), JSON.stringify(provided)).toBe(false);
    }
  });

  it("grants nothing while the token is unset or blank, also to an empty or blank header", () => {
    for (const expected of [undefined, "", "   "]) {
      for (const provided of ["", "   ", TOKEN]) expect(hasReviewToken(provided, expected), `${expected}/${provided}`).toBe(false);
    }
  });
});

describe("wrong review tokens", () => {
  const TOKEN = "TEST_review_token";
  let clock = 1_000_000;
  afterEach(() => { __resetReviewTokenTriesForTests(); vi.unstubAllEnvs(); });

  async function reviewApp() {
    vi.stubEnv("WAITLIST_ADMIN_TOKEN", TOKEN);
    __resetReviewTokenTriesForTests(() => clock);
    const warnings: string[] = [];
    const app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      const warn = req.log.warn.bind(req.log);
      req.log.warn = ((obj: unknown, msg?: string) => { warnings.push(String(msg ?? obj)); return warn(obj as object, msg); }) as typeof req.log.warn;
    });
    app.get("/TEST_review", async (req, reply) => (reviewTokenOk(req, reply) ? { ok: true } : reply));
    await app.ready();
    const call = (ip: string, token?: string) =>
      app.inject({ method: "GET", url: "/TEST_review", remoteAddress: ip, headers: token === undefined ? {} : { "x-admin-token": token } });
    return { app, call, warnings };
  }

  it("refuses an address for an hour after its tenth wrong token, also with the right one, and says so in the log", async () => {
    const { app, call, warnings } = await reviewApp();
    for (let i = 0; i < REVIEW_TOKEN_WRONG_PER_ADDRESS - 1; i++) expect((await call("192.0.2.1", "TEST_wrong")).statusCode).toBe(403);
    expect((await call("192.0.2.1", TOKEN)).statusCode).toBe(200);
    expect((await call("192.0.2.1", "TEST_wrong")).statusCode).toBe(403);
    const locked = await call("192.0.2.1", TOKEN);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toBe("review_token_locked");
    expect(Number(locked.headers["retry-after"])).toBe(REVIEW_TOKEN_WINDOW_MS / 1000);
    expect(warnings.some((w) => w.includes("one address reached the wrong-try bound"))).toBe(true);
    // Another address, and the same /64 rule for IPv6, are counted on their own.
    expect((await call("192.0.2.2", TOKEN)).statusCode).toBe(200);
    // Requests without the header are not tries.
    for (let i = 0; i < 20; i++) expect((await call("192.0.2.3")).statusCode).toBe(403);
    expect((await call("192.0.2.3", TOKEN)).statusCode).toBe(200);
    clock += REVIEW_TOKEN_WINDOW_MS;
    expect((await call("192.0.2.1", TOKEN)).statusCode).toBe(200);
    await app.close();
  });

  it("fifty wrong tokens in all write a line in the log and lock nobody out: the right token from an address that isn't locked passes", async () => {
    const { app, call, warnings } = await reviewApp();
    for (let i = 0; i < REVIEW_TOKEN_WRONG_TOTAL; i++) {
      expect((await call(`198.51.100.${Math.floor(i / 5)}`, "TEST_wrong")).statusCode).toBe(403);
    }
    expect(warnings.some((w) => w.includes("wrong tries from everybody reached their bound"))).toBe(true);
    expect((await call("203.0.113.7", TOKEN)).statusCode).toBe(200);
    expect((await call("198.51.100.0", TOKEN)).statusCode).toBe(200);
    // Many more wrong tries from many addresses still don't lock the right token out.
    for (let i = 0; i < 3 * REVIEW_TOKEN_WRONG_TOTAL; i++) await call(`198.51.101.${Math.floor(i / 9)}`, "TEST_wrong");
    expect((await call("203.0.113.7", TOKEN)).statusCode).toBe(200);
    await app.close();
  });

  it("counts the addresses of one IPv6 /64 together", async () => {
    const { app, call } = await reviewApp();
    for (let i = 1; i <= REVIEW_TOKEN_WRONG_PER_ADDRESS; i++) await call(`2001:db8:0:7::${i.toString(16)}`, "TEST_wrong");
    expect((await call("2001:db8:0:7::ff", TOKEN)).statusCode).toBe(429);
    expect((await call("2001:db8:0:8::1", TOKEN)).statusCode).toBe(200);
    await app.close();
  });
});
