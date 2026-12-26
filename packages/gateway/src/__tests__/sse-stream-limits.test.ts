/**
 * Streams: a limit per caller and for all; the visualizer stream and its
 * snapshot are the administrator's; a broadcast with no job reaches only the
 * administrator's connections; no stream outlives its lifetime.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { closeStore, initStore } from "../db.js";
import { visualizerEvents } from "../routes/visualizer-events.js";
import { broadcastNotification, notificationSSE } from "../sse/notifications.js";
import { EventEmitter } from "node:events";
import { canOpenSSE, trackSSEClose, trackSSEOpen } from "../middleware/security-hardening.js";
import {
  __openStreamCount, __openStreamsOf, __resetStreamSlots, __setStreamLifetimeForTest, closeStreamSlot, openStreamSlot,
  MAX_STREAMS_PER_PERSON, MAX_STREAMS_TOTAL, STREAMS_KEPT_FOR_SIGNED_IN, takeStreamSlot,
} from "../sse/stream-slots.js";

const ADMIN_KEY = "TEST_stream_admin_key";
let app: FastifyInstance;
let port: number;

beforeAll(async () => {
  process.env.PCC_ADMIN_KEY = ADMIN_KEY;
  delete process.env.SSE_AUTH_REQUIRED;
  initStore({ seed: false });
  app = Fastify({ logger: false });
  await app.register(visualizerEvents);
  await app.register(notificationSSE);
  await app.listen({ host: "127.0.0.1", port: 0 });
  port = (app.server.address() as AddressInfo).port;
});

afterEach(() => __resetStreamSlots());

afterAll(async () => {
  await app.close();
  closeStore();
});

interface Opened { status: number; text: () => string; ended: Promise<void>; close: () => void }

function open(path: string, headers: Record<string, string> = {}): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      const ended = new Promise<void>((done) => { res.on("end", () => done()); res.on("close", () => done()); });
      resolve({ status: res.statusCode ?? 0, text: () => body, ended, close: () => req.destroy() });
    });
    req.on("error", reject);
  });
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
};

describe("stream places", () => {
  it("holds a limit per address; callers who are not signed in leave the kept places free; signed-in callers can take every place", () => {
    for (let i = 0; i < 20; i++) expect(openStreamSlot("192.0.2.1")).toBeNull();
    expect(openStreamSlot("192.0.2.1")?.status).toBe(429);
    const anonymousNets = (MAX_STREAMS_TOTAL - STREAMS_KEPT_FOR_SIGNED_IN - 20) / 10;
    for (let a = 0; a < anonymousNets; a++) for (let i = 0; i < 10; i++) expect(openStreamSlot(`198.51.100.${a}`)).toBeNull();
    expect(__openStreamCount()).toBe(MAX_STREAMS_TOTAL - STREAMS_KEPT_FOR_SIGNED_IN);
    expect(openStreamSlot("203.0.113.1")).toMatchObject({ status: 503, retryAfterSeconds: 5, body: { error: "streams_kept_for_signed_in" } });
    const people: string[] = [];
    for (let p = 0; p < STREAMS_KEPT_FOR_SIGNED_IN / MAX_STREAMS_PER_PERSON; p++) {
      const person = `wallet:TEST_person_${p}`;
      people.push(person);
      for (let i = 0; i < MAX_STREAMS_PER_PERSON; i++) expect(openStreamSlot(`2001:db8:${p.toString(16)}::${i + 1}`, person)).toBeNull();
    }
    expect(__openStreamCount()).toBe(MAX_STREAMS_TOTAL);
    expect(openStreamSlot("203.0.113.2", "wallet:TEST_late")).toMatchObject({ status: 503, body: { error: "streams_full" } });
    closeStreamSlot("2001:db8:0::1", people[0]!);
    expect(openStreamSlot("203.0.113.2", "wallet:TEST_late")).toBeNull();
    closeStreamSlot("203.0.113.2", "wallet:TEST_late");
    for (let i = 0; i < 20; i++) closeStreamSlot("192.0.2.1");
    for (let a = 0; a < anonymousNets; a++) for (let i = 0; i < 10; i++) closeStreamSlot(`198.51.100.${a}`);
    people.forEach((person, p) => {
      for (let i = p === 0 ? 1 : 0; i < MAX_STREAMS_PER_PERSON; i++) closeStreamSlot(`2001:db8:${p.toString(16)}::${i + 1}`, person);
    });
    expect(__openStreamCount()).toBe(0);
  });

  it("one signed-in person holds at most MAX_STREAMS_PER_PERSON, from any number of networks; another person keeps theirs", () => {
    const person = "wallet:TEST_one_person";
    for (let i = 0; i < MAX_STREAMS_PER_PERSON; i++) expect(openStreamSlot(`198.51.100.${i}`, person)).toBeNull();
    expect(__openStreamsOf(person)).toBe(MAX_STREAMS_PER_PERSON);
    const refused = openStreamSlot("203.0.113.9", person);
    expect(refused).toMatchObject({ status: 429, retryAfterSeconds: 5, body: { error: "too_many_streams_for_account" } });
    expect(JSON.stringify(refused)).not.toContain("TEST_one_person");
    expect(openStreamSlot("203.0.113.9", "key:TEST_other_key")).toBeNull();
    closeStreamSlot("198.51.100.0", person);
    expect(openStreamSlot("203.0.113.10", person)).toBeNull();
    closeStreamSlot("203.0.113.10", person);
    closeStreamSlot("203.0.113.9", "key:TEST_other_key");
    for (let i = 1; i < MAX_STREAMS_PER_PERSON; i++) closeStreamSlot(`198.51.100.${i}`, person);
    expect(__openStreamsOf(person)).toBe(0);
    expect(__openStreamCount()).toBe(0);
  });

  it("takeStreamSlot gives the place back exactly once, whichever side closes first", () => {
    const req = Object.assign(new EventEmitter(), { ip: "192.0.2.50" });
    const raw = new EventEmitter();
    const fake = { ip: "192.0.2.50", raw: req, headers: {} } as unknown as Parameters<typeof takeStreamSlot>[0];
    expect(openStreamSlot("192.0.2.50", "wallet:TEST_other_stream")).toBeNull(); // another stream of the same address and total
    expect(takeStreamSlot(fake, { raw })).toBeNull();
    expect(__openStreamCount()).toBe(2);
    raw.emit("close"); // a refusal sent after the place was taken, or the stream ending
    req.emit("close"); // the client leaving afterwards
    expect(__openStreamCount()).toBe(1);
    for (let i = 0; i < 19; i++) { expect(canOpenSSE("192.0.2.50")).toBe(true); trackSSEOpen("192.0.2.50"); }
    expect(canOpenSSE("192.0.2.50")).toBe(false);
    for (let i = 0; i < 19; i++) trackSSEClose("192.0.2.50");
    closeStreamSlot("192.0.2.50", "wallet:TEST_other_stream");
    expect(__openStreamCount()).toBe(0);
  });

  it("a refused stream answers with Retry-After over HTTP, and a closed stream gives its place back", async () => {
    const held: Opened[] = [];
    for (let i = 0; i < 20; i++) {
      const res = await open("/sse/notifications");
      expect(res.status).toBe(200);
      held.push(res);
    }
    const refused = await new Promise<{ status: number; retryAfter: string | undefined; body: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/sse/notifications" }, (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] as string | undefined, body }));
      }).on("error", reject);
    });
    expect(refused.status).toBe(429);
    expect(refused.retryAfter).toBe("5");
    expect(JSON.parse(refused.body).error).toBe("too_many_connections");
    held[0]!.close();
    await until(() => __openStreamCount() === 19);
    const again = await open("/sse/notifications");
    expect(again.status).toBe(200);
    again.close();
    for (const res of held.slice(1)) res.close();
    await until(() => __openStreamCount() === 0);
  });
});

describe("the visualizer stream", () => {
  it("refuses a caller without the admin key, by name, and takes no place", async () => {
    const res = await open("/api/visualizer/events");
    expect(res.status).toBe(403);
    await res.ended;
    expect(res.text()).toContain("admin_required");
    expect(__openStreamCount()).toBe(0);
  });

  it("the administrator's stream takes a place and gives it back when the client leaves", async () => {
    const res = await open("/api/visualizer/events", { "x-admin-key": ADMIN_KEY });
    expect(res.status).toBe(200);
    await until(() => res.text().includes("event: hello"));
    expect(__openStreamCount()).toBe(1);
    res.close();
    await until(() => __openStreamCount() === 0);
  });

  it("ends after its lifetime and gives its place back", async () => {
    __setStreamLifetimeForTest(150);
    const res = await open("/api/visualizer/events", { "x-admin-key": ADMIN_KEY });
    expect(res.status).toBe(200);
    await res.ended;
    expect(res.text()).toContain("retry: 5000");
    await until(() => __openStreamCount() === 0);
  });
});

describe("the notifications stream", () => {
  it("a broadcast reaches the administrator's connection and no other", async () => {
    const stranger = await open("/sse/notifications");
    const admin = await open("/sse/notifications", { "x-admin-key": ADMIN_KEY });
    expect(stranger.status).toBe(200);
    expect(admin.status).toBe(200);
    await until(() => stranger.text().includes("connected") && admin.text().includes("connected"));
    broadcastNotification("TEST_event", { jobId: "TEST_job" });
    await until(() => admin.text().includes("TEST_event"));
    await new Promise((r) => setTimeout(r, 50));
    expect(stranger.text()).not.toContain("TEST_event");
    stranger.close();
    admin.close();
    await until(() => __openStreamCount() === 0);
  });

  it("ends after its lifetime", async () => {
    __setStreamLifetimeForTest(150);
    const res = await open("/sse/notifications");
    await res.ended;
    await until(() => __openStreamCount() === 0);
  });
});
