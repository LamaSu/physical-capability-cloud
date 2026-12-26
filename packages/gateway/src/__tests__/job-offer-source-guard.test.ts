/**
 * Source addresses of job offers and courier jobs are caller-named. They pass the outbound guard
 * when stored and when fetched, and the source's answers and error texts never reach the caller.
 * A second sweep does not start while one runs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { jobOffersRoutes } from "../routes/job-offers.js";
import { courierJobsRoutes } from "../routes/courier-jobs.js";
import {
  _resetJobOffersStoreForTests, getJobOffersStore, initJobOffersStore, type VerifyFn,
} from "../services/job-offers-store.js";
import { _setOutboundDepsForTests } from "../services/outbound-url-guard.js";

let stub: http.Server;
let stubHits = 0;
let stubUrl = "";
let app: FastifyInstance;
let transportCalls = 0;
let mockNowMs = Date.parse("2026-06-19T00:00:00.000Z");
const now = () => new Date(mockNowMs);

const STAND_IN_TRANSPORT = async () => {
  transportCalls++;
  return { status: 200, headers: {}, bytesRead: 0, truncated: false };
};

function offer(sourceVerifyUrl: string): Record<string, unknown> {
  return {
    capabilityType: "TEST_capability",
    requirements: {},
    pricing: { amount: 1, currency: "USDC", model: "fixed" },
    sourceVerifyUrl,
  };
}

beforeEach(async () => {
  stubHits = 0;
  transportCalls = 0;
  stub = http.createServer((_req, res) => {
    stubHits++;
    res.writeHead(500, { "content-type": "text/plain" }).end("TEST_internal_answer");
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/order`;
  _resetJobOffersStoreForTests();
  initJobOffersStore({ now });
  app = Fastify({ logger: false });
  await app.register(jobOffersRoutes);
  await app.register(courierJobsRoutes);
  await app.ready();
});

afterEach(async () => {
  _setOutboundDepsForTests(null);
  await app.close();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  _resetJobOffersStoreForTests();
});

describe("source addresses pass the outbound guard", () => {
  it("refuses a loopback source on a job offer before any request reaches it", async () => {
    const res = await app.inject({ method: "POST", url: "/api/job-offers", payload: offer(stubUrl) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "source_verify_url_not_allowed", reason: "blocked_address" });
    expect(stubHits).toBe(0);
    expect(getJobOffersStore().size()).toBe(0);
  });

  it("refuses a loopback source on a courier job before any request reaches it", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/courier-jobs",
      payload: { deliveryId: "TEST_delivery", pickup: { name: "A" }, dropoff: { name: "B" }, sourceVerifyUrl: stubUrl },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "source_verify_url_not_allowed", reason: "blocked_address" });
    expect(stubHits).toBe(0);
  });

  it("refuses a loopback source when stored, whatever verify function runs", async () => {
    _resetJobOffersStoreForTests();
    let verifyCalls = 0;
    const STAND_IN_VERIFY: VerifyFn = async () => { verifyCalls++; return { ok: true }; };
    initJobOffersStore({ verify: STAND_IN_VERIFY, now });
    const res = await app.inject({ method: "POST", url: "/api/job-offers", payload: offer(stubUrl) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "source_verify_url_not_allowed", reason: "blocked_address" });
    expect(verifyCalls).toBe(0);
    expect(getJobOffersStore().size()).toBe(0);
  });

  it("refuses at fetch time a name that resolves to a private address", async () => {
    const asked: string[] = [];
    _setOutboundDepsForTests({
      resolve: async (host) => { asked.push(host); return [{ address: "127.0.0.1", family: 4 }]; },
      transport: STAND_IN_TRANSPORT,
    });
    const res = await app.inject({ method: "POST", url: "/api/job-offers", payload: offer("https://TEST_source.example/order") });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "source_verify_failed", reason: "verify_request_failed" });
    expect(asked).toEqual(["test_source.example"]);
    expect(transportCalls).toBe(0);
  });

  it("does not return an error text of the source", async () => {
    _setOutboundDepsForTests({
      resolve: async () => { throw new Error("TEST_internal_detail ECONNREFUSED"); },
      transport: STAND_IN_TRANSPORT,
    });
    const res = await app.inject({ method: "POST", url: "/api/job-offers", payload: offer("https://TEST_source.example/order") });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain("TEST_internal_detail");
    expect(res.json()).toEqual({ error: "source_verify_failed", reason: "verify_request_failed" });
  });
});

describe("the routes never return a source's answer", () => {
  it("leaves out the status, answer and error text that a verify function carried", async () => {
    _resetJobOffersStoreForTests();
    const STAND_IN_VERIFY = (async () => ({
      ok: false, reason: "http_non_2xx", status: 500, body: "TEST_internal_answer", error: "TEST_internal_error",
    })) as unknown as VerifyFn;
    initJobOffersStore({ verify: STAND_IN_VERIFY, now });
    for (const [url, payload] of [
      ["/api/job-offers", offer("https://TEST_source.example/order")],
      ["/api/courier-jobs", { deliveryId: "TEST_delivery", pickup: {}, dropoff: {}, sourceVerifyUrl: "https://TEST_source.example/order" }],
    ] as const) {
      const res = await app.inject({ method: "POST", url, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "source_verify_failed", reason: "http_non_2xx" });
      expect(res.body).not.toContain("500");
    }
  });
});

describe("offer sweep", () => {
  it("does not start a second sweep while one runs", async () => {
    _resetJobOffersStoreForTests();
    let calls = 0;
    let release: () => void = () => {};
    let hold = false;
    const STAND_IN_VERIFY: VerifyFn = async () => {
      calls++;
      if (hold) await new Promise<void>((resolve) => { release = resolve; });
      return { ok: true };
    };
    const store = initJobOffersStore({ verify: STAND_IN_VERIFY, now });
    const created = await store.create({
      capabilityType: "TEST_capability", requirements: {},
      pricing: { amount: 1, currency: "USDC", model: "fixed" },
      sourceVerifyUrl: "https://TEST_source.example/order",
    } as Parameters<typeof store.create>[0]);
    expect(created.ok).toBe(true);
    expect(calls).toBe(1);

    mockNowMs += 2 * 60 * 1000;
    hold = true;
    const first = store.sweep();
    const second = store.sweep();
    expect(second).toBe(first);
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(2);
    release();
    expect(await first).toEqual({ expired: 0, reverified: 1, autoCancelled: 0 });

    // After it finished, the next sweep runs again.
    hold = false;
    mockNowMs += 2 * 60 * 1000;
    expect((await store.sweep()).reverified).toBe(1);
    expect(calls).toBe(3);
  });
});
