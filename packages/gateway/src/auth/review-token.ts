/**
 * The shared review token of the waitlist and feedback review routes (X-Admin-Token equal to WAITLIST_ADMIN_TOKEN).
 * Compared in constant time (both sides SHA-256'd to fixed-length digests). An unset or blank token, or a missing,
 * empty or repeated header, grants nothing. Wrong tokens are counted per address and in all; past its bound an
 * address is refused for an hour (reviewTokenOk). The count of all is a line in the log, never a lock: wrong
 * tries from everybody together must not lock the right token out.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { addressKeyOf } from "../services/paid-call-budget.js";

export function hasReviewToken(provided: unknown, expected: string | undefined = process.env.WAITLIST_ADMIN_TOKEN): boolean {
  if (typeof expected !== "string" || expected.trim().length === 0) return false;
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Wrong review tokens allowed in one hour per connecting address (an IPv4 address, or an IPv6 address by its
 * /64): at the bound the review routes refuse that address for an hour from the try that reached it, also with
 * the right token. Wrong tries from everybody together are counted too; their bound writes a warning to the log
 * and refuses nobody, so the right token from an address that isn't locked itself always passes.
 */
export const REVIEW_TOKEN_WRONG_PER_ADDRESS = 10;
export const REVIEW_TOKEN_WRONG_TOTAL = 50;
export const REVIEW_TOKEN_WINDOW_MS = 60 * 60 * 1000;

interface Tries { count: number; windowStart: number; lockedUntil: number }
const triesByAddress = new Map<string, Tries>();
let allTries: Tries = { count: 0, windowStart: 0, lockedUntil: 0 };
let now = (): number => Date.now();

/** Test helper: forget every counted try, and set the clock (null for the real one). */
export function __resetReviewTokenTriesForTests(clock: (() => number) | null = null): void {
  triesByAddress.clear();
  allTries = { count: 0, windowStart: 0, lockedUntil: 0 };
  now = clock ?? (() => Date.now());
}

function locked(t: Tries | undefined, at: number): boolean {
  return t !== undefined && t.lockedUntil > at;
}

/** Counts one wrong try; true when it reached the bound and locked. */
function countWrong(t: Tries, limit: number, at: number): boolean {
  if (at - t.windowStart >= REVIEW_TOKEN_WINDOW_MS) {
    t.count = 0;
    t.windowStart = at;
  }
  t.count++;
  if (t.count < limit) return false;
  t.lockedUntil = at + REVIEW_TOKEN_WINDOW_MS;
  t.count = 0;
  t.windowStart = at;
  return true;
}

function dropStale(at: number): void {
  for (const [key, t] of triesByAddress) {
    if (!locked(t, at) && at - t.windowStart >= REVIEW_TOKEN_WINDOW_MS) triesByAddress.delete(key);
  }
}

const LOCKED = {
  error: "review_token_locked",
  message: "Too many wrong review tokens from this address; the review routes refuse it for an hour.",
} as const;

/**
 * True for a caller holding the review token; otherwise sends the refusal and returns false: 403 for
 * a missing or wrong token, 429 while the address or the server is refused after too many wrong ones.
 * A request without the header is not a try.
 */
export function reviewTokenOk(req: FastifyRequest, reply: FastifyReply): boolean {
  const at = now();
  const address = addressKeyOf(req.ip);
  const mine = triesByAddress.get(address);
  if (locked(mine, at)) {
    reply.code(429).header("Retry-After", String(Math.ceil((mine!.lockedUntil - at) / 1000))).send(LOCKED);
    return false;
  }
  const provided = req.headers["x-admin-token"];
  if (hasReviewToken(provided)) return true;
  if (provided !== undefined && provided !== "") {
    dropStale(at);
    const own = mine ?? { count: 0, windowStart: at, lockedUntil: 0 };
    triesByAddress.set(address, own);
    if (countWrong(own, REVIEW_TOKEN_WRONG_PER_ADDRESS, at)) {
      req.log.warn({ route: req.routeOptions?.url }, "review token: one address reached the wrong-try bound; it is refused for an hour");
    }
    if (countWrong(allTries, REVIEW_TOKEN_WRONG_TOTAL, at)) {
      req.log.warn({ route: req.routeOptions?.url, wrongTries: REVIEW_TOKEN_WRONG_TOTAL }, "review token: wrong tries from everybody reached their bound within an hour; nobody is refused for it");
    }
  }
  reply.code(403).send({ error: "forbidden", message: "Admin token required (X-Admin-Token)." });
  return false;
}
