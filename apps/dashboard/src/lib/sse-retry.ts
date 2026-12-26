/**
 * One EventSource with bounded reconnects, shared by every stream of the app.
 *
 * - After an error it waits 3, 6, 12, 30 and then 60 seconds between tries; any event that
 *   arrives starts the waits again from 3 seconds.
 * - EventSource exposes no HTTP status. A connection that ends without ever having opened was
 *   refused (401, 403, 404, 429 or no server): after the second such end in a row it stops and
 *   reports "refused", so a page nobody can read does not keep spending the address's calls.
 * - close() ends the connection it holds and its pending timer; no handler runs after it.
 */
export const SSE_RETRY_DELAYS_MS: readonly number[] = Object.freeze([3_000, 6_000, 12_000, 30_000, 60_000]);
/** Ends without an open, in a row, after which a stream counts as refused. */
export const SSE_REFUSED_AFTER = 2;

export type StreamState = "connecting" | "open" | "retrying" | "refused";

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
    setState("connecting");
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
        if (unopenedInRow >= SSE_REFUSED_AFTER) { setState("refused"); return; }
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
