/**
 * OpenTelemetry initialization for pcc-gateway.
 *
 * MUST be imported and initOtel() called BEFORE Sentry and before Fastify.
 * Sentry SDK v8+ hooks into OTel's global TracerProvider on init — if OTel
 * hasn't registered first, they will conflict.
 *
 * Dev (no OTEL_EXPORTER_OTLP_ENDPOINT): ConsoleSpanExporter
 * Prod (OTEL_EXPORTER_OTLP_ENDPOINT set): OTLPTraceExporter
 */

import { trace, type Tracer } from "@opentelemetry/api";

// ---------------------------------------------------------------------------
// SDK: built only when initOtel() runs, so a start that never traces loads none of it
// ---------------------------------------------------------------------------

const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const isProd = !!otlpEndpoint;

let otelSdk: { start(): void; shutdown(): Promise<void> } | null = null;

async function buildSdk(): Promise<{ start(): void; shutdown(): Promise<void> }> {
  const [{ NodeSDK }, { OTLPTraceExporter }, { ConsoleSpanExporter }, { resourceFromAttributes }, { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION }] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/sdk-trace-node"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/semantic-conventions"),
  ]);
  return new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? "pcc-gateway",
      [ATTR_SERVICE_VERSION]: process.env.OTEL_SERVICE_VERSION ?? "2.0.0",
    }),
    traceExporter: isProd ? new OTLPTraceExporter({ url: `${otlpEndpoint}/v1/traces` }) : new ConsoleSpanExporter(),
    // Traces only: no reader of metrics, so no metrics exporter starts by itself (OTEL_METRICS_EXPORTER is not read).
    metricReaders: [],
    // No auto-instrumentations — manual spans only for facades and A2A messages.
    // Auto-instrumentation requires the ESM loader hook which is incompatible with
    // tsx watch mode and Railway's current deploy setup.
    instrumentations: [],
  });
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let _initialized = false;

/**
 * Initialize the OTel SDK.
 * Must be called as the VERY FIRST thing in server.ts before any other import
 * has side effects (Sentry, Fastify, etc.).
 */
export async function initOtel(): Promise<void> {
  if (_initialized) return;
  _initialized = true;

  otelSdk = await buildSdk();
  otelSdk.start();

  if (!isProd) {
    console.log("[otel] Initialized with ConsoleSpanExporter (dev mode)");
  } else {
    console.log(`[otel] Initialized with OTLP exporter → ${otlpEndpoint}`);
  }
}

/**
 * Gracefully flush and shut down the OTel SDK.
 * Should be called in the server close hook.
 */
export async function shutdownOtel(): Promise<void> {
  if (!_initialized || otelSdk === null) return;
  try {
    await otelSdk.shutdown();
  } catch (err) {
    console.error("[otel] Shutdown error", err);
  }
}

// ---------------------------------------------------------------------------
// Tracer factory
// ---------------------------------------------------------------------------

/**
 * Get a named tracer. Shorthand for trace.getTracer().
 * Safe to call before initOtel() — returns a NOOP tracer until the SDK starts.
 */
export function getTracer(name: string, version = "2.0.0"): Tracer {
  return trace.getTracer(name, version);
}
