/**
 * Whom an open stream counts for, over HTTP: a key minted by a wallet sign-in counts for its
 * wallet (as on every /api route), a key's use is counted once per stream, a caller holding only
 * the administrator's key counts as signed in, and callers who are not signed in leave the kept
 * places free.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { getStore } from "../db.js";
import { topicSSE } from "../sse/topic-sse.js";
import { notificationSSE } from "../sse/notifications.js";
import {
  __openStreamCount, __openStreamsOf, __resetStreamSlots, MAX_STREAMS_PER_PERSON, MAX_STREAMS_TOTAL,
  openStreamSlot, STREAMS_KEPT_FOR_SIGNED_IN,
} from "../sse/stream-slots.js";
import { bearer, buildCallerApp, closeCallerApp, TEST_CALLER_ADMIN, TEST_PLAIN_KEY, TEST_WALLET, TEST_WALLET_KEY } from "./caller-app.js";

let app: FastifyInstance;
let port: number;

beforeAll(async () => {
  delete process.env.SSE_AUTH_REQUIRED;
  app = await buildCallerApp(topicSSE, notificationSSE);
  await app.listen({ host: "127.0.0.1", port: 0 });
  port = (app.server.address() as AddressInfo).port;
});
afterEach(() => __resetStreamSlots());
afterAll(async () => { await closeCallerApp(app); });

interface Answer { status: number; retryAfter: string | undefined; body: () => string; ended: Promise<void>; close: () => void }

function open(path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      const ended = new Promise<void>((done) => { res.on("end", () => done()); res.on("close", () => done()); });
      resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] as string | undefined, body: () => body, ended, close: () => req.destroy() });
    });
    req.on("error", reject);
  });
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
};

/** Distinct documentation-range addresses, so the per-address limit never decides. */
const TEST_ip = (i: number) => `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`;

describe("whom a stream counts for", () => {
  it("a key minted by a wallet sign-in counts for its wallet: the wallet's full share refuses it", async () => {
    for (let i = 0; i < MAX_STREAMS_PER_PERSON; i++) expect(openStreamSlot(TEST_ip(i), `wallet:${TEST_WALLET}`)).toBeNull();
    const res = await open("/sse/stream/job/TEST_job", bearer(TEST_WALLET_KEY));
    expect(res.status).toBe(429);
    expect(res.retryAfter).toBe("5");
    await res.ended;
    expect(JSON.parse(res.body()).error).toBe("too_many_streams_for_account");
    res.close();
  });

  it("on the notification stream too, a key minted by a wallet sign-in counts for its wallet", async () => {
    for (let i = 0; i < MAX_STREAMS_PER_PERSON; i++) expect(openStreamSlot(TEST_ip(i), `wallet:${TEST_WALLET}`)).toBeNull();
    const res = await open("/sse/notifications", bearer(TEST_WALLET_KEY));
    expect(res.status).toBe(429);
    await res.ended;
    expect(JSON.parse(res.body()).error).toBe("too_many_streams_for_account");
    res.close();
    expect(__openStreamsOf(`key:TEST_caller_wallet`)).toBe(0);
  });

  it("the notification stream counts a key's use once", async () => {
    const usage = () => Number(getStore().repos.apiKeys.findById("TEST_caller_plain")!.usageCount);
    const before = usage();
    const res = await open("/sse/notifications", bearer(TEST_PLAIN_KEY));
    expect(res.status).toBe(200);
    res.close();
    await until(() => __openStreamCount() === 0);
    expect(usage() - before).toBe(1);
  });

  it("a key's use is counted once for each stream", async () => {
    const usage = () => Number(getStore().repos.apiKeys.findById("TEST_caller_plain")!.usageCount);
    const before = usage();
    const res = await open("/sse/stream/job/TEST_job", bearer(TEST_PLAIN_KEY));
    res.close();
    await until(() => __openStreamCount() === 0);
    expect(usage() - before).toBe(1);
  });

  it("a caller with only the administrator's key counts as signed in and may use the kept places", async () => {
    for (let i = 0; i < MAX_STREAMS_TOTAL - STREAMS_KEPT_FOR_SIGNED_IN; i++) expect(openStreamSlot(TEST_ip(i))).toBeNull();
    const anonymous = await open("/sse/stream/job/TEST_job");
    expect(anonymous.status).toBe(503);
    expect(anonymous.retryAfter).toBe("5");
    await anonymous.ended;
    expect(JSON.parse(anonymous.body()).error).toBe("streams_kept_for_signed_in");
    anonymous.close();
    // The administrator passes the stream gate; the route then answers for the job itself.
    const admin = await open("/sse/stream/job/TEST_job", { "x-admin-key": TEST_CALLER_ADMIN });
    expect(admin.status).toBe(404);
    await admin.ended;
    expect(JSON.parse(admin.body()).error).toBe("not_found");
    admin.close();
    await until(() => __openStreamsOf("admin") === 0);
  });
});
