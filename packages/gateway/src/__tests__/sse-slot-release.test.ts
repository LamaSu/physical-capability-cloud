/**
 * A topic stream gives back its place on every way out, including a stream that
 * fails after the place was taken.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { closeStore, initStore } from "../db.js";
import { topicSSE } from "../sse/topic-sse.js";
import { streamHub } from "../sse/stream-hub.js";
import { __openStreamCount, __resetStreamSlots } from "../sse/stream-slots.js";

const ADMIN_KEY = "TEST_slot_admin_key";
let app: FastifyInstance;
let port: number;

beforeAll(async () => {
  process.env.PCC_ADMIN_KEY = ADMIN_KEY;
  initStore({ seed: true });
  app = Fastify({ logger: false });
  await app.register(topicSSE);
  await app.listen({ host: "127.0.0.1", port: 0 });
  port = (app.server.address() as AddressInfo).port;
});
afterEach(() => { vi.restoreAllMocks(); __resetStreamSlots(); });
afterAll(async () => {
  await app.close();
  closeStore();
  delete process.env.PCC_ADMIN_KEY;
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
};

function open(path: string, headers: Record<string, string>): Promise<{ status: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, close: () => req.destroy() });
    });
    req.on("error", reject);
  });
}

describe("topic stream places", () => {
  it("a stream that fails after it took its place gives the place back when the client leaves", async () => {
    vi.spyOn(streamHub, "subscribe").mockImplementation(() => { throw new Error("TEST_subscribe_failed"); });
    const res = await open("/sse/stream/kernel/kernel-nyc", { "x-admin-key": ADMIN_KEY });
    expect(res.status).toBe(200);
    expect(__openStreamCount()).toBe(1);
    res.close();
    await until(() => __openStreamCount() === 0);
  });

  it("a refused and an open-then-closed stream each give back exactly one place", async () => {
    expect((await open("/sse/stream/kernel/kernel-nyc", {})).status).toBe(401);
    await until(() => __openStreamCount() === 0);
    const res = await open("/sse/stream/kernel/kernel-nyc", { "x-admin-key": ADMIN_KEY });
    expect(res.status).toBe(200);
    expect(__openStreamCount()).toBe(1);
    res.close();
    await until(() => __openStreamCount() === 0);
  });
});
