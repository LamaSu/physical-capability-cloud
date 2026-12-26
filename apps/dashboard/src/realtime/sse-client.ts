import { openRetryingStream, type RetryingStream } from "../lib/sse-retry.js";

export type SSEHandler = (event: string, data: unknown) => void;

const NAMED_EVENTS = ["job_progress", "evidence", "milestone", "agent_message"] as const;

/**
 * A stream with bounded reconnects (lib/sse-retry.ts). Emits "connected" when it opens,
 * "disconnected" when it waits to try again, and "unopened" when it does not open right now and is
 * tried again each minute.
 */
export function createSSEClient(url: string, onEvent: SSEHandler) {
  let stream: RetryingStream | null = null;

  const parsed = (event: string) => (e: MessageEvent) => {
    try {
      onEvent(event, JSON.parse(e.data));
    } catch {
      // Ignore parse errors
    }
  };

  function connect() {
    stream?.close();
    const events: Record<string, (e: MessageEvent) => void> = {};
    for (const name of NAMED_EVENTS) events[name] = parsed(name);
    stream = openRetryingStream({
      url,
      onMessage: parsed("message"),
      events,
      onState: (state) => {
        if (state === "open") onEvent("connected", null);
        else if (state === "retrying") onEvent("disconnected", null);
        else if (state === "unopened") onEvent("unopened", null);
      },
    });
  }

  function disconnect() {
    stream?.close();
    stream = null;
  }

  return { connect, disconnect };
}
