/**
 * The gateway's request log (services/telemetry-privacy.ts GATEWAY_LOGGER_OPTIONS) keeps, for every
 * route, the method, the route pattern, the status and the duration: no query text, no caller
 * address, no record id from a path, also for a request that matched no route.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { securityMonitorPlugin } from "../middleware/security-monitor.js";
import { GATEWAY_LOGGER_OPTIONS, UNROUTED, requestLogSerializer } from "../services/telemetry-privacy.js";

const TEST_CALLER_ADDRESS = "127.0.0.97";
const TEST_WALLET = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"; // local chain 31337 test account 4
const TEST_RECORD = "TEST_record_4711";
const TEST_QUERY = "TEST_query_secret";

let app: FastifyInstance;
let lines: Array<Record<string, any>>;

async function build() {
  lines = [];
  app = Fastify({
    logger: { ...GATEWAY_LOGGER_OPTIONS, level: "info", stream: { write: (l: string) => { lines.push(JSON.parse(l)); } } },
  });
  app.get("/api/people/:wallet", async () => ({ ok: true }));
  app.post("/api/jobs/:id/cancel", async (_req, reply) => reply.code(409).send({ error: "conflict" }));
  app.get("/api/fails/:id", async () => { throw new Error("TEST failure"); });
  await app.ready();
}
afterEach(async () => { await app?.close(); });

describe("the request log", () => {
  it("logs method and route pattern on arrival, and status, method, route pattern and duration on completion", async () => {
    await build();
    const cases: Array<[string, string, string, number]> = [
      ["GET", `/api/people/${TEST_WALLET}?token=${TEST_QUERY}`, "/api/people/:wallet", 200],
      ["POST", `/api/jobs/${TEST_RECORD}/cancel?email=${TEST_QUERY}`, "/api/jobs/:id/cancel", 409],
      ["GET", `/api/fails/${TEST_RECORD}?q=${TEST_QUERY}`, "/api/fails/:id", 500],
      ["GET", `/api/nowhere/${TEST_RECORD}?q=${TEST_QUERY}`, UNROUTED, 404],
    ];
    for (const [method, url, route, status] of cases) {
      lines = [];
      const res = await app.inject({ method: method as "GET", url, remoteAddress: TEST_CALLER_ADDRESS, headers: { "user-agent": `agent ${TEST_QUERY}` } });
      expect(res.statusCode, url).toBe(status);
      const arrival = lines.find((l) => l.msg === "incoming request");
      expect(arrival?.req, url).toEqual({ method, url: route });
      const done = lines.find((l) => l.msg === "request completed");
      expect(done?.res, url).toEqual({ statusCode: status, method, url: route });
      expect(typeof done?.responseTime, url).toBe("number");
      const all = JSON.stringify(lines);
      for (const leak of [TEST_CALLER_ADDRESS, TEST_WALLET, TEST_RECORD, TEST_QUERY, "remoteAddress", "remotePort"]) {
        expect(all, `${url}: ${leak}`).not.toContain(leak);
      }
    }
  });

  it("names an unrouted request by method only in the not-found message", async () => {
    await build();
    await app.inject({ method: "GET", url: `/nowhere/${TEST_RECORD}?q=${TEST_QUERY}` });
    expect(lines.map((l) => l.msg)).toContain(`Route GET:${UNROUTED} not found`);
    expect(JSON.stringify(lines)).not.toContain(TEST_RECORD);
  });

  it("the serializer drops every field but the method and the route pattern", () => {
    expect(requestLogSerializer({
      method: "GET", url: `/api/people/${TEST_WALLET}?q=${TEST_QUERY}`, ip: TEST_CALLER_ADDRESS, hostname: "TEST_host",
      headers: { "accept-version": "1" }, socket: { remotePort: 4242 }, routeOptions: { url: "/api/people/:wallet" },
    })).toEqual({ method: "GET", url: "/api/people/:wallet" });
  });

  it("the security monitor's warning lines name the client by its keyed hash, never by its address", async () => {
    lines = [];
    app = Fastify({
      logger: { ...GATEWAY_LOGGER_OPTIONS, level: "info", stream: { write: (l: string) => { lines.push(JSON.parse(l)); } } },
    });
    await app.register(securityMonitorPlugin);
    await app.ready();
    await app.inject({ method: "GET", url: "/admin", remoteAddress: TEST_CALLER_ADDRESS, headers: { "user-agent": "nmap TEST_scanner" } });
    const warnings = lines.filter((l) => l.msg === "HONEYPOT" || l.msg === "BOT_DETECTED");
    expect(warnings.map((l) => l.msg).sort()).toEqual(["BOT_DETECTED", "HONEYPOT"]);
    for (const line of warnings) {
      expect(line.clientId).toMatch(/^[0-9a-f]{16}$/);
      expect(line).not.toHaveProperty("ip");
    }
    expect(JSON.stringify(lines)).not.toContain(TEST_CALLER_ADDRESS);
  });
});
