import { useEffect, useRef, useState } from "react";
import { openRetryingStream, type StreamState } from "../lib/sse-retry.js";

// Typed events: sensor, process log, batch and protocol producers
const SSE_EVENT_TYPES = [
  // Sensor
  "sensor_reading", "sensor_anomaly",
  // Process logs
  "process_log",
  // Batch lifecycle
  "batch_created", "batch_sealed", "batch_started", "batch_completed", "batch_failed",
  "sample_added", "sample_injection_start", "sample_acquisition_start",
  "sample_acquisition_end", "sample_result_available", "sample_completed", "sample_failed",
  // Protocol run lifecycle
  "protocol_run_started", "protocol_run_completed", "protocol_run_failed",
  "protocol_run_paused", "protocol_run_cancelled",
  "protocol_step_started", "protocol_step_completed", "protocol_step_failed",
  "protocol_transfer_started", "protocol_transfer_completed", "protocol_transfer_failed",
  "protocol_episode_recorded",
] as const;

interface UseSSEStreamOptions {
  /** SSE endpoint URL (e.g. "/sse/stream/kernel/<kernelId>"), or null for none */
  url: string | null;
  /** Called for each event received */
  onEvent: (type: string, data: unknown) => void;
  /** Whether to enable the stream */
  enabled?: boolean;
}

/**
 * Hook to connect to an SSE stream with bounded reconnects (lib/sse-retry.ts): waits of 3, 6,
 * 12, 30 and then 60 seconds after an error, and once a minute after two tries in a row that
 * never opened. The connection and its timer end when the page is left or the address changes.
 * Returns the stream's state so the page can say when the stream doesn't open.
 */
export function useSSEStream({ url, onEvent, enabled = true }: UseSSEStreamOptions): { state: StreamState | "idle" } {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const [state, setState] = useState<StreamState | "idle">("idle");

  useEffect(() => {
    if (!url || !enabled) { setState("idle"); return undefined; }
    const deliver = (type: string) => (e: MessageEvent) => {
      try {
        onEventRef.current(type, JSON.parse(e.data));
      } catch { /* ignore parse errors */ }
    };
    const events: Record<string, (e: MessageEvent) => void> = {};
    for (const type of SSE_EVENT_TYPES) events[type] = deliver(type);
    const stream = openRetryingStream({ url, onMessage: deliver("message"), events, onState: setState });
    return () => stream.close();
  }, [url, enabled]);

  return { state };
}
