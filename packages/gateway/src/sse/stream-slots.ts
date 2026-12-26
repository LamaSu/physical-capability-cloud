/**
 * Places for open streams: per client address (the SSE limiter in
 * middleware/security-hardening.ts, which counts one network once), per signed-in
 * person (the proven wallet, else the API key) from however many addresses they come,
 * and for all callers together. A stream also ends after STREAM_MAX_LIFETIME_MS:
 * Server-Sent Events carry nothing from the client, so no stream is held longer than
 * that without the client asking again (EventSource reconnects on its own, after the
 * `retry` delay each stream sends).
 */
import type { FastifyRequest } from "fastify";
import { canOpenSSE, trackSSEClose, trackSSEOpen } from "../middleware/security-hardening.js";
import { authorityOf } from "../auth/kernel-authority.js";

export const MAX_STREAMS_TOTAL = 1_000;
export const STREAM_MAX_LIFETIME_MS = 30 * 60 * 1000;
export const STREAM_RETRY_MS = 5_000;
/**
 * Streams one signed-in person may hold at once: the dashboard opens at most one stream per
 * page (four pages have one), so this covers every stream page open in two tabs with room left.
 */
export const MAX_STREAMS_PER_PERSON = 10;
/**
 * Places kept free for signed-in callers: a quarter of all, so callers who are not signed in
 * can never take the last places from people who are.
 */
export const STREAMS_KEPT_FOR_SIGNED_IN = 250;
/** Seconds a refused caller is asked to wait: the delay EventSource already waits between tries. */
export const STREAM_REFUSAL_RETRY_AFTER_SECONDS = Math.ceil(STREAM_RETRY_MS / 1000);

let openTotal = 0;
let lifetimeMs = STREAM_MAX_LIFETIME_MS;
const openPerPerson = new Map<string, number>();

export type StreamRefusal = {
  status: 429 | 503;
  retryAfterSeconds: number;
  body: { error: string; message: string; retry_after_seconds: number };
};

function refusal(status: 429 | 503, error: string, message: string): StreamRefusal {
  const retryAfterSeconds = STREAM_REFUSAL_RETRY_AFTER_SECONDS;
  return { status, retryAfterSeconds, body: { error, message, retry_after_seconds: retryAfterSeconds } };
}

/**
 * The signed-in person a stream counts for: the proven wallet, else the API key record, else the
 * administrator when the caller holds only the administrator's key; null for a caller who is not
 * signed in. Read after the stream's authentication has run.
 */
export function streamPersonOf(req: FastifyRequest): string | null {
  const authority = authorityOf(req);
  if (authority.provenWallet) return `wallet:${authority.provenWallet.toLowerCase()}`;
  if (authority.apiKeyId) return `key:${authority.apiKeyId}`;
  if (authority.admin) return "admin";
  return null;
}

/**
 * Takes a place for `ip` (and for `person` when signed in), or returns the refusal and takes
 * nothing. Give it back with closeStreamSlot and the same arguments.
 */
export function openStreamSlot(ip: string, person: string | null = null): StreamRefusal | null {
  if (openTotal >= MAX_STREAMS_TOTAL) {
    return refusal(503, "streams_full", "Every stream place is in use; try again shortly.");
  }
  if (person === null && openTotal >= MAX_STREAMS_TOTAL - STREAMS_KEPT_FOR_SIGNED_IN) {
    return refusal(503, "streams_kept_for_signed_in", "The remaining stream places are kept for signed-in callers; sign in or try again shortly.");
  }
  if (person !== null && (openPerPerson.get(person) ?? 0) >= MAX_STREAMS_PER_PERSON) {
    return refusal(429, "too_many_streams_for_account", `This account already holds ${MAX_STREAMS_PER_PERSON} open streams; close one and try again.`);
  }
  if (!canOpenSSE(ip)) {
    return refusal(429, "too_many_connections", "This address has reached its limit of open streams.");
  }
  trackSSEOpen(ip);
  if (person !== null) openPerPerson.set(person, (openPerPerson.get(person) ?? 0) + 1);
  openTotal++;
  return null;
}

/** Gives back a place taken by openStreamSlot. */
export function closeStreamSlot(ip: string, person: string | null = null): void {
  trackSSEClose(ip);
  if (person !== null) {
    const held = openPerPerson.get(person) ?? 0;
    if (held <= 1) openPerPerson.delete(person);
    else openPerPerson.set(person, held - 1);
  }
  if (openTotal > 0) openTotal--;
}

type Closable = { once: (event: "close", cb: () => void) => unknown };

/**
 * Takes a place for the request's address and signed-in person and gives it back exactly once,
 * at whatever ends the request first: the client leaving, the stream's lifetime, an error, or a
 * refusal sent after the place was taken. Returns the refusal (nothing taken) or null.
 */
export function takeStreamSlot(req: FastifyRequest, reply: { raw: Closable }, person: string | null = streamPersonOf(req)): StreamRefusal | null {
  const ip = req.ip;
  const refused = openStreamSlot(ip, person);
  if (refused) return refused;
  let given = false;
  const giveBack = () => {
    if (given) return;
    given = true;
    closeStreamSlot(ip, person);
  };
  (req.raw as unknown as Closable).once("close", giveBack);
  reply.raw.once("close", giveBack);
  return null;
}

/** Sends a refusal with its Retry-After. */
export function sendStreamRefusal(reply: { header: (k: string, v: string) => unknown; status: (code: number) => { send: (body: unknown) => unknown } }, r: StreamRefusal): unknown {
  reply.header("Retry-After", String(r.retryAfterSeconds));
  return reply.status(r.status).send(r.body);
}

/** Ends the response after the stream's lifetime; returns the timer to clear on close. */
export function endAfterLifetime(raw: { end: () => void }): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    try { raw.end(); } catch { /* already closed */ }
  }, lifetimeMs);
  timer.unref?.();
  return timer;
}

/** Test-only: how many places one person holds. */
export function __openStreamsOf(person: string): number {
  return openPerPerson.get(person) ?? 0;
}
/** Test-only: how many places are taken. */
export function __openStreamCount(): number {
  return openTotal;
}
/** Test-only: give back every place and restore the lifetime. */
export function __resetStreamSlots(): void {
  openTotal = 0;
  openPerPerson.clear();
  lifetimeMs = STREAM_MAX_LIFETIME_MS;
}
/** Test-only: shorten the lifetime. */
export function __setStreamLifetimeForTest(ms: number): void {
  lifetimeMs = ms;
}
