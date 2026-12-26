/**
 * One EventSource with bounded reconnects, shared by every stream of the app.
 *
 * - After an error it waits 3, 6, 12, 30 and then 60 seconds between tries; any event that
 *   arrives starts the waits again from 3 seconds.
 * - EventSource exposes no HTTP status. A connection that ends without ever having opened did not
 *   open (401, 403, 404, 429, or a server that is away or starting anew): after the second such
 *   end in a row it reports "unopened" and tries again once a minute, no more often, until a try
 *   opens. A page that can learn why (a refusal that needs the person: sign in, a missing right)
 *   calls close() to stop the tries.
 * - close() ends the connection it holds and its pending timer; no handler runs after it.
 */
export const SSE_RETRY_DELAYS_MS: readonly number[] = Object.freeze([3_000, 6_000, 12_000, 30_000, 60_000]);
/** Ends without an open, in a row, after which a stream counts as not opening right now. */
export const SSE_UNOPENED_AFTER = 2;
/** The wait between tries while the stream does not open: one call a minute at most. */
export const SSE_UNOPENED_RETRY_MS = 60_000;

export type StreamState = "connecting" | "open" | "retrying" | "unopened";

export interface RetryingStreamOptions {
  url: string;
  /** Called for unnamed `message` events. */
  onMessage?: (e: MessageEvent) => void;
  /** Called for each named event type listed here. */
  events?: Readonly<Record<string, (e: MessageEvent) => void>>;
  onState?: (state: StreamState) => void;
}

export interface RetryingStream {
  close(): void;
}

export function openRetryingStream(opts: RetryingStreamOptions): RetryingStream {
  let current: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let failures = 0;
  let unopenedInRow = 0;

  const setState = (s: StreamState) => { if (!closed) opts.onState?.(s); };

  function connect() {
    timer = null;
    if (closed) return;
    let opened = false;
    const es = new EventSource(opts.url);
    current = es;
    // While it does not open, the page keeps saying so; it changes as soon as a try opens.
    if (unopenedInRow < SSE_UNOPENED_AFTER) setState("connecting");
    const markOpen = () => {
      if (closed || current !== es) return;
      if (!opened) { opened = true; unopenedInRow = 0; setState("open"); }
    };
    const delivered = (handler: ((e: MessageEvent) => void) | undefined) => (e: MessageEvent) => {
      if (closed || current !== es) return;
      markOpen();
      failures = 0;
      handler?.(e);
    };
    es.onopen = markOpen;
    es.onmessage = delivered(opts.onMessage);
    for (const [type, handler] of Object.entries(opts.events ?? {})) {
      es.addEventListener(type, delivered(handler) as EventListener);
    }
    es.onerror = () => {
      es.close();
      if (closed || current !== es) return;
      current = null;
      if (!opened) {
        unopenedInRow += 1;
        if (unopenedInRow >= SSE_UNOPENED_AFTER) {
          if (unopenedInRow === SSE_UNOPENED_AFTER) setState("unopened"); // said once, not at each try
          timer = setTimeout(connect, SSE_UNOPENED_RETRY_MS);
          return;
        }
      }
      const delay = SSE_RETRY_DELAYS_MS[Math.min(failures, SSE_RETRY_DELAYS_MS.length - 1)]!;
      failures += 1;
      setState("retrying");
      timer = setTimeout(connect, delay);
    };
  }

  connect();
  return {
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      current?.close();
      current = null;
    },
  };
}
