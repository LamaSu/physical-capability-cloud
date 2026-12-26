import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { addressKeyOf, setCounted, UNREADABLE_ADDRESS_KEY } from "../middleware/address-key.js";
import { __resetRateLimitState, rateLimiter } from "../middleware/rate-limiter.js";
import {
  __callerRateCountForTest, __resetCallerRateForTest, canOpenSSE, canSiweVerify, checkCallerRate, trackSSEClose, trackSSEOpen,
} from "../middleware/security-hardening.js";

// Documentation ranges only (RFC 3849 and RFC 5737).
const NET_A_1 = "2001:db8:aaaa:1::1";
const NET_A_2 = "2001:0db8:aaaa:0001:ffff:ffff:ffff:fffe";
const NET_B = "2001:db8:bbbb:1::1";

describe("addressKeyOf: one network counts once", () => {
  it("IPv4 is itself; an IPv4 address in IPv6 form is that IPv4 address", () => {
    expect(addressKeyOf("198.51.100.7")).toBe("198.51.100.7");
    expect(addressKeyOf("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(addressKeyOf("::FFFF:c633:6407")).toBe("198.51.100.7");
  });

  it("two addresses of one /64, in any spelling, have one name; another /64 has another", () => {
    expect(addressKeyOf(NET_A_1)).toBe("2001:db8:aaaa:1::/64");
    expect(addressKeyOf(NET_A_2)).toBe(addressKeyOf(NET_A_1));
    expect(addressKeyOf("2001:DB8:AAAA:1:0:0:0:9")).toBe(addressKeyOf(NET_A_1));
    expect(addressKeyOf("fe80::1%eth0")).toBe(addressKeyOf("fe80::2"));
    expect(addressKeyOf(NET_B)).not.toBe(addressKeyOf(NET_A_1));
    expect(addressKeyOf("198.51.100.8")).not.toBe(addressKeyOf("198.51.100.7"));
  });

  it("whatever cannot be read counts together under one name", () => {
    for (const bad of ["", "TEST_not_an_address", "999.1.1.1", "2001:db8::zz", undefined, null]) {
      expect(addressKeyOf(bad as string)).toBe(UNREADABLE_ADDRESS_KEY);
    }
  });
});

describe("setCounted: a counter map has an upper size", () => {
  it("holds at most max entries and the oldest goes first; a key set again becomes the newest", () => {
    const map = new Map<string, number>();
    setCounted(map, "TEST_a", 1, 3);
    setCounted(map, "TEST_b", 1, 3);
    setCounted(map, "TEST_c", 1, 3);
    setCounted(map, "TEST_a", 2, 3);
    setCounted(map, "TEST_d", 1, 3);
    expect(map.size).toBe(3);
    expect([...map.keys()]).toEqual(["TEST_c", "TEST_a", "TEST_d"]);
  });
});

describe("the request limit counts one network once", () => {
  afterEach(() => __resetRateLimitState());

  async function app() {
    const a = Fastify({ logger: false });
    await a.register(rateLimiter);
    a.get("/api/test", async () => ({ ok: true }));
    return a;
  }

  it("two addresses of one /64 share the 200 a minute; a different /64 keeps its own", async () => {
    const a = await app();
    for (let i = 0; i < 200; i++) {
      const res = await a.inject({ method: "GET", url: "/api/test", remoteAddress: i % 2 ? NET_A_1 : NET_A_2 });
      expect(res.statusCode).toBe(200);
    }
    const over = await a.inject({ method: "GET", url: "/api/test", remoteAddress: "2001:db8:aaaa:1::77" });
    expect(over.statusCode).toBe(429);
    expect(over.headers["retry-after"]).toBeDefined();
    const other = await a.inject({ method: "GET", url: "/api/test", remoteAddress: NET_B });
    expect(other.statusCode).toBe(200);
    await a.close();
  });
});

describe("streams and sign-ins count one network once", () => {
  it("20 streams per network: the 21st from another address of the /64 is refused, and a closed one comes back", () => {
    const opened: string[] = [];
    for (let i = 0; i < 20; i++) {
      const ip = `2001:db8:cccc:1::${(i + 1).toString(16)}`;
      expect(canOpenSSE(ip)).toBe(true);
      trackSSEOpen(ip);
      opened.push(ip);
    }
    expect(canOpenSSE("2001:db8:cccc:1:ffff::1")).toBe(false);
    expect(canOpenSSE("2001:db8:cccc:2::1")).toBe(true);
    trackSSEClose(opened[0]!);
    expect(canOpenSSE("2001:db8:cccc:1:ffff::1")).toBe(true);
    for (const ip of opened.slice(1)) trackSSEClose(ip);
  });

  it("30 sign-in attempts a minute per network, whatever address of the /64 they come from", () => {
    for (let i = 0; i < 30; i++) expect(canSiweVerify(`2001:db8:dddd:1::${(i + 1).toString(16)}`)).toBe(true);
    expect(canSiweVerify("2001:db8:dddd:1::ffff")).toBe(false);
    expect(canSiweVerify("2001:db8:dddd:2::1")).toBe(true);
  });
});

describe("the per-caller limit has an upper size", () => {
  afterEach(() => { __resetCallerRateForTest(); });

  it("keeps at most the cap of callers, oldest first, and still counts the newest", () => {
    __resetCallerRateForTest({ maxCallers: 3 });
    for (const caller of ["TEST_caller_1", "TEST_caller_2", "TEST_caller_3", "TEST_caller_4"]) {
      expect(checkCallerRate(caller, "TEST_endpoint", 1, 60_000)).toBe(true);
    }
    expect(__callerRateCountForTest()).toBe(3);
    expect(checkCallerRate("TEST_caller_4", "TEST_endpoint", 1, 60_000)).toBe(false);
    expect(checkCallerRate("TEST_caller_1", "TEST_endpoint", 1, 60_000)).toBe(true);
  });
});
