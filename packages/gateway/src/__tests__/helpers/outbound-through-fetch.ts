/**
 * Test wiring for routes that send through the outbound guard while a test answers the upstream
 * with a mocked global fetch: the stand-in resolver gives one public answer (never dialed) and the
 * stand-in transport hands the exchange to globalThis.fetch, so the guard's policy still runs.
 */
import { _setOutboundDepsForTests, type OutboundTransport } from "../../services/outbound-url-guard.js";

const STAND_IN_PUBLIC_ADDRESS = "93.184.216.34";

const STAND_IN_FETCH_TRANSPORT: OutboundTransport = async (req) => {
  const res = await globalThis.fetch(req.url.href, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    redirect: "manual",
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  const truncated = bytes.length > req.maxResponseBytes;
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    bytesRead: Math.min(bytes.length, req.maxResponseBytes),
    truncated,
    ...(req.keepBody ? { body: bytes.subarray(0, req.maxResponseBytes) } : {}),
  };
};

export function sendOutboundThroughFetch(): void {
  _setOutboundDepsForTests({
    resolve: async () => [{ address: STAND_IN_PUBLIC_ADDRESS, family: 4 }],
    transport: STAND_IN_FETCH_TRANSPORT,
  });
}

export function restoreOutboundDeps(): void {
  _setOutboundDepsForTests(null);
}
