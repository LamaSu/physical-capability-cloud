/**
 * With OTEL_METRICS_EXPORTER=prometheus set, neither loading otel.ts nor initOtel() opens the
 * metrics listener: the SDK has no reader of metrics.
 */
import { createServer, connect } from "node:net";
import { describe, expect, it, vi } from "vitest";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  await new Promise((r) => server.close(r));
  return port;
}

function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("connect", () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(false));
  });
}

describe("otel.ts and a metrics exporter named in the environment", () => {
  it("opens no listener for metrics, on loading or in initOtel()", async () => {
    const port = await freePort();
    vi.stubEnv("OTEL_METRICS_EXPORTER", "prometheus");
    vi.stubEnv("OTEL_EXPORTER_PROMETHEUS_HOST", "127.0.0.1");
    vi.stubEnv("OTEL_EXPORTER_PROMETHEUS_PORT", String(port));
    try {
      const { initOtel, shutdownOtel } = await import("../otel.js");
      await new Promise((r) => setTimeout(r, 300));
      expect(await answers(port)).toBe(false);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await initOtel();
      log.mockRestore();
      await new Promise((r) => setTimeout(r, 300));
      expect(await answers(port)).toBe(false);
      await shutdownOtel();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
