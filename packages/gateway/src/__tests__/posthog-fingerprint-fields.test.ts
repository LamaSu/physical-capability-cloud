/**
 * The security monitor's events spread a request fingerprint into their properties, so the field
 * list in services/posthog-service.ts (FINGERPRINT) is checked against a fingerprint the monitor
 * really builds: the same keys, and of every security event only the keys declared with a kind are sent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const events = vi.hoisted(() => [] as Array<{ name: string; props: Record<string, unknown> }>);
vi.mock("../services/posthog-service.js", async (importActual) => ({
  ...(await importActual<typeof import("../services/posthog-service.js")>()),
  trackServerEvent: (name: string, props: Record<string, unknown>) => events.push({ name, props }),
}));

import { EVENT_FIELDS, FINGERPRINT, declaredProperties } from "../services/posthog-service.js";

/** Fields the monitor builds that have no kind, so they never leave the gateway. */
const NOT_SENT = new Set(["acceptLanguage", "cfCountry", "timestamp", "attackPayload"]);

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  const { securityMonitorPlugin } = await import("../middleware/security-monitor.js");
  await app.register(securityMonitorPlugin);
  await app.ready();
}, 60_000);
afterAll(async () => { await app?.close(); });

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("security event fields", () => {
  it("a fingerprint the monitor builds has exactly the declared fingerprint keys, and no event carries an undeclared key", async () => {
    events.length = 0;
    await app.inject({
      method: "GET", url: "/TEST_unrouted/TEST_record?q=TEST_query",
      headers: { "user-agent": "curl/8.0", "accept-language": "en-US", referer: "http://127.0.0.1/TEST_page", "x-forwarded-for": "203.0.113.7" },
      remoteAddress: "198.51.100.9",
    });
    await app.inject({ method: "GET", url: "/wp-login.php", remoteAddress: "198.51.100.9" });
    await app.inject({ method: "GET", url: "/admin?f=../etc/passwd", remoteAddress: "198.51.100.9" });
    await settle();

    const fingerprint = events.find((e) => e.name === "request_fingerprint");
    expect(fingerprint).toBeDefined();
    const extra = ["statusCode", "durationMs", "responseSize"];
    expect(Object.keys(fingerprint!.props).filter((k) => !extra.includes(k)).sort()).toEqual(
      FINGERPRINT.filter((k) => k !== "severity").sort(),
    );
    expect(new Set(events.map((e) => e.name))).toEqual(new Set(["request_fingerprint", "honeypot_triggered", "attack_detected"]));
    for (const e of events) {
      const sent = declaredProperties(e.name, e.props)!;
      expect(sent, e.name).not.toBeNull();
      // A built field without a kind is not sent: the language, the country, the time and the attack's summary text.
      const notSent = Object.keys(e.props).filter((key) => !(key in sent)).sort();
      expect(notSent.filter((key) => !NOT_SENT.has(key)), e.name).toEqual([]);
      for (const key of Object.keys(sent)) expect(EVENT_FIELDS[e.name], `${e.name}.${key}`).toContain(key);
    }
    const sent = JSON.stringify(events);
    for (const value of ["198.51.100.9", "203.0.113.7", "TEST_record", "TEST_query", "TEST_page"]) expect(sent).not.toContain(value);
  });
});
