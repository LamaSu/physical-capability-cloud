/**
 * Through createGateway with two proxies in front (PCC_TRUSTED_PROXY_HOPS=2) and
 * PCC_OUTER_PROXY: a call through both proxies is counted by the visitor's address,
 * a call that reaches the inner proxy directly by the caller's own address, and
 * neither by an X-Forwarded-For entry the caller wrote. Also the refusals at the
 * start, its log, and a WebSocket upgrade, which takes the same answer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import websocket from "@fastify/websocket";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { logProxyTrust, proxyTrustOf, trustedProxySetting } from "../middleware/rate-limiter.js";

let app: FastifyInstance | undefined;

/** Where the inner proxy (the hosting edge) connects to the gateway from. */
const TEST_INNER_PROXY = "10.0.0.2";
/** Addresses inside the networks of PCC_OUTER_PROXY=cloudflare. */
const TEST_OUTER_V4 = "173.245.48.9";
const TEST_OUTER_V6 = "2606:4700::10";

type Call = { from: string; xff?: string };
const append = (xff: string | undefined, address: string) => (xff ? `${xff}, ${address}` : address);

/** A stand-in for the outer proxy: it appends the address the caller reached it from. */
function STAND_IN_outerProxy(call: Call, outerAddress: string): Call {
  return { from: outerAddress, xff: append(call.xff, call.from) };
}

/** A stand-in for the inner proxy: it appends the address it was reached from and calls the gateway. */
async function STAND_IN_innerProxy(call: Call): Promise<number> {
  const res = await app!.inject({
    method: "GET", url: "/api/waitlist/count", remoteAddress: TEST_INNER_PROXY,
    headers: { "x-forwarded-for": append(call.xff, call.from) },
  });
  expect(res.statusCode).toBe(200);
  return Number(res.headers["ratelimit-remaining"]);
}

beforeAll(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("WORKFLOW_DB_PATH", ":memory:");
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("COOKIE_SECRET", "TEST_cookie_secret");
  vi.stubEnv("PCC_TRUSTED_PROXY_HOPS", "2");
  vi.stubEnv("PCC_OUTER_PROXY", "cloudflare");
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 180000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe("two proxies with PCC_OUTER_PROXY=cloudflare", () => {
  it("IPv4: through both proxies by the visitor, directly to the inner one by the caller, never by a written entry", async () => {
    const visitor = "198.51.100.11";
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, TEST_OUTER_V4))).toBe(199);
    // The visitor writes entries of its own; the outer proxy appends its real address after them.
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor, xff: "203.0.113.1" }, TEST_OUTER_V4))).toBe(198);
    // Another visitor through the same outer proxy has its own count.
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: "198.51.100.12" }, TEST_OUTER_V4))).toBe(199);

    const caller = "198.51.100.21";
    expect(await STAND_IN_innerProxy({ from: caller })).toBe(199);
    // Directly to the inner proxy, writing the visitor's address and an outer-proxy address: counted by its own.
    expect(await STAND_IN_innerProxy({ from: caller, xff: visitor })).toBe(198);
    expect(await STAND_IN_innerProxy({ from: caller, xff: `${visitor}, ${TEST_OUTER_V4}` })).toBe(197);
    expect(await STAND_IN_innerProxy({ from: caller, xff: "203.0.113.99" })).toBe(196);
    // The visitor's count did not move.
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, TEST_OUTER_V4))).toBe(197);
  });

  it("IPv6: the same, an IPv6 caller counted by its /64", async () => {
    const visitor = "2001:db8:11::5";
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, TEST_OUTER_V6))).toBe(199);
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: "2001:db8:11::6", xff: "2001:db8:99::1" }, TEST_OUTER_V6))).toBe(198);

    const caller = "2001:db8:21::7";
    expect(await STAND_IN_innerProxy({ from: caller, xff: `${visitor}, ${TEST_OUTER_V6}` })).toBe(199);
    expect(await STAND_IN_innerProxy({ from: caller, xff: "2001:db8:99::2" })).toBe(198);
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, TEST_OUTER_V6))).toBe(197);
  });

  it("an IPv4 address in its IPv6 form: the outer proxy is recognised, and a direct caller is counted as its IPv4 address", async () => {
    const visitor = "198.51.100.31";
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, `::ffff:${TEST_OUTER_V4}`))).toBe(199);
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, "::ffff:adf5:3009"))).toBe(198);

    const caller = "198.51.100.41";
    expect(await STAND_IN_innerProxy({ from: `::ffff:${caller}`, xff: `${visitor}, ${TEST_OUTER_V4}` })).toBe(199);
    expect(await STAND_IN_innerProxy({ from: caller, xff: visitor })).toBe(198);
    expect(await STAND_IN_innerProxy(STAND_IN_outerProxy({ from: visitor }, TEST_OUTER_V4))).toBe(197);
  });
});

describe("refusals at the start, by name", () => {
  const prod = (extra: Record<string, string>) => ({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: "2", ...extra });

  it("a list that cannot be read", () => {
    for (const bad of ["192.0.2.0/33", "300.1.2.0/24", "192.0.2.0", "2001:db8::/129", "192.0.2.0/24, 2001:zz8::/32"]) {
      expect(() => proxyTrustOf(prod({ PCC_OUTER_PROXY: bad }))).toThrow(/PCC_OUTER_PROXY entry \d cannot be read as a network/);
    }
  });

  it("an empty list", () => {
    for (const bad of ["", " ", " , ,"]) {
      expect(() => proxyTrustOf(prod({ PCC_OUTER_PROXY: bad }))).toThrow(/PCC_OUTER_PROXY is set but names no network/);
    }
  });

  it("a word that is not known", () => {
    expect(() => proxyTrustOf(prod({ PCC_OUTER_PROXY: "cloudfront" }))).toThrow(/PCC_OUTER_PROXY entry 1 is not a known word/);
    expect(() => proxyTrustOf(prod({ PCC_OUTER_PROXY: "cloudflare, fastly" }))).toThrow(/PCC_OUTER_PROXY entry 2 is not a known word/);
  });

  it("the setting with fewer than two counted proxies", () => {
    for (const hops of ["0", "1"]) {
      expect(() => proxyTrustOf(prod({ PCC_TRUSTED_PROXY_HOPS: hops, PCC_OUTER_PROXY: "cloudflare" }))).toThrow(/PCC_OUTER_PROXY needs PCC_TRUSTED_PROXY_HOPS of 2 or more/);
    }
    expect(() => proxyTrustOf({ NODE_ENV: "development", PCC_OUTER_PROXY: "cloudflare" })).toThrow(/PCC_OUTER_PROXY needs PCC_TRUSTED_PROXY_HOPS of 2 or more/);
  });

  it("the gateway does not start with such a setting", async () => {
    vi.stubEnv("PCC_OUTER_PROXY", "cloudfront");
    const { createGateway } = await import("../server.js");
    await expect(createGateway(0)).rejects.toThrow(/PCC_OUTER_PROXY entry 1 is not a known word/);
    vi.stubEnv("PCC_OUTER_PROXY", "cloudflare");
  }, 60000);

  it("production with two or more counted proxies and the setting unset, naming its three forms", () => {
    for (const hops of ["2", "3", "8"]) {
      expect(() => proxyTrustOf({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: hops }))
        .toThrow(/PCC_OUTER_PROXY is not set.*`cloudflare`.*networks.*`any` alone/);
    }
  });

  it("`any` beside a network or the word cannot be read", () => {
    expect(() => proxyTrustOf(prod({ PCC_OUTER_PROXY: "any, 192.0.2.0/24" }))).toThrow(/PCC_OUTER_PROXY entry 1 cannot be read: `any` stands alone/);
    expect(() => proxyTrustOf(prod({ PCC_OUTER_PROXY: "cloudflare, any" }))).toThrow(/PCC_OUTER_PROXY entry 2 cannot be read: `any` stands alone/);
  });

  it("the table of settings: what the start does", () => {
    type Row = [env: string, hops: string | undefined, outer: string | undefined, result: RegExp | { hops: number; outerChecked: boolean }];
    const rows: Row[] = [];
    for (const env of ["production", "development"]) {
      for (const hops of [undefined, "0", "1", "2"]) {
        const n = hops === undefined ? 0 : Number(hops);
        for (const outer of [undefined, "cloudflare", "192.0.2.0/24", "any", "any, 192.0.2.0/24"]) {
          let result: Row[3];
          if (env === "production" && hops === undefined) result = /PCC_TRUSTED_PROXY_HOPS is not set/;
          else if (outer === undefined) result = env === "production" && n >= 2 ? /PCC_OUTER_PROXY is not set/ : { hops: n, outerChecked: false };
          else if (n < 2) result = /PCC_OUTER_PROXY needs PCC_TRUSTED_PROXY_HOPS of 2 or more/;
          else if (outer === "any") result = { hops: n, outerChecked: false };
          else if (outer.startsWith("any,")) result = /PCC_OUTER_PROXY entry 1 cannot be read: `any` stands alone/;
          else result = { hops: n, outerChecked: true };
          rows.push([env, hops, outer, result]);
        }
      }
    }
    for (const [env, hops, outer, result] of rows) {
      const e: Record<string, string> = { NODE_ENV: env };
      if (hops !== undefined) e.PCC_TRUSTED_PROXY_HOPS = hops;
      if (outer !== undefined) e.PCC_OUTER_PROXY = outer;
      if (result instanceof RegExp) {
        expect(() => proxyTrustOf(e), JSON.stringify(e)).toThrow(result);
      } else {
        const t = proxyTrustOf(e);
        expect({ hops: t.hops, outerChecked: t.outerChecked }, JSON.stringify(e)).toEqual(result);
        expect(typeof t.trust, JSON.stringify(e)).toBe(result.outerChecked ? "function" : "number");
      }
    }
    expect(rows).toHaveLength(40);
  });

  it("networks and the word together are accepted; `any` keeps the number alone", () => {
    const t = proxyTrustOf(prod({ PCC_OUTER_PROXY: "192.0.2.0/24, cloudflare, 2001:db8::/32" }));
    expect(t.outerChecked).toBe(true);
    expect(typeof t.trust).toBe("function");
    const trust = t.trust as (a: string, h: number) => boolean;
    expect(trust("10.9.9.9", 0)).toBe(true);
    expect(trust("192.0.2.200", 1)).toBe(true);
    expect(trust("2001:db8::1", 1)).toBe(true);
    expect(trust("104.16.0.1", 1)).toBe(true);
    expect(trust("198.51.100.1", 1)).toBe(false);
    expect(trust("192.0.2.200", 2)).toBe(false);
    expect(trustedProxySetting(prod({ PCC_OUTER_PROXY: "any" }))).toBe(2);
  });
});

describe("the start's log", () => {
  const STAND_IN_log = () => {
    const lines: Array<{ level: string; obj: object; msg: string }> = [];
    return {
      lines,
      info: (obj: object, msg: string) => { lines.push({ level: "info", obj, msg }); },
      warn: (obj: object, msg: string) => { lines.push({ level: "warn", obj, msg }); },
    };
  };

  it("says how many proxies are counted and whether the outer one is checked", () => {
    const log = STAND_IN_log();
    logProxyTrust(log, proxyTrustOf({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: "2", PCC_OUTER_PROXY: "cloudflare" }));
    expect(log.lines).toEqual([{ level: "info", obj: { proxiesCounted: 2, outerProxyChecked: true }, msg: expect.any(String) }]);
  });

  it("`any` with two or more: says once that the outer proxy is trusted by its place alone, and which setting changes that", () => {
    const log = STAND_IN_log();
    logProxyTrust(log, proxyTrustOf({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: "2", PCC_OUTER_PROXY: "any" }));
    expect(log.lines[0]).toEqual({ level: "info", obj: { proxiesCounted: 2, outerProxyChecked: false }, msg: expect.any(String) });
    const warnings = log.lines.filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.msg).toMatch(/place alone.*PCC_OUTER_PROXY/);
  });

  it("one proxy: nothing to warn about", () => {
    const log = STAND_IN_log();
    logProxyTrust(log, proxyTrustOf({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: "1" }));
    expect(log.lines.filter((l) => l.level === "warn")).toHaveLength(0);
  });
});

describe("a WebSocket upgrade takes the same answer", () => {
  it("req.ip of an upgrade follows PCC_OUTER_PROXY", async () => {
    const t = proxyTrustOf({ NODE_ENV: "production", PCC_TRUSTED_PROXY_HOPS: "2", PCC_OUTER_PROXY: "cloudflare" });
    const ws = Fastify({ logger: false, trustProxy: t.trust });
    await ws.register(websocket);
    const seen: string[] = [];
    ws.get("/ws/TEST_echo", { websocket: true }, (socket: any, req) => { seen.push(req.ip); socket.close(); });
    await ws.listen({ port: 0, host: "127.0.0.1" });
    const { port } = ws.server.address() as AddressInfo;
    const upgrade = (xff: string) => new Promise<void>((resolve, reject) => {
      const r = httpRequest({
        host: "127.0.0.1", port, path: "/ws/TEST_echo",
        headers: {
          Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": Buffer.from("TEST_key_16bytes").toString("base64"), "X-Forwarded-For": xff,
        },
      });
      r.on("upgrade", (_res, sock) => { sock.destroy(); resolve(); });
      r.on("response", (res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
      r.on("error", reject);
      r.end();
    });
    try {
      await upgrade(`198.51.100.51, ${TEST_OUTER_V4}`); // through both proxies
      await upgrade("198.51.100.51, 198.51.100.61"); // directly to the inner one, with a written entry
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      expect(seen).toEqual(["198.51.100.51", "198.51.100.61"]);
    } finally {
      await ws.close();
    }
  }, 30000);
});
