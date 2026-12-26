/**
 * Every stream ends after its lifetime. The routes that take a stream place are found by walking
 * the server's own route list (the list of the route table) as the administrator with a stranger's
 * signed-in wallet: a wrapper around the real takeStreamSlot notes the route of every place it
 * gives. The topic streams (`/sse/stream/*`) get ids that exist (a job, a machine, a device and a
 * batch the test stores), so they open instead of answering 404. With a lifetime the test sets,
 * each stream must end by itself and give its place back; one that stays open fails.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STRANGER, concrete, routeKeys, signIn } from "./route-table/route-walk.js";

/** Route pattern -> how many places it took, and how many of them were given back. */
const placesOf = new Map<string, { taken: number; ended: number }>();

vi.mock("../sse/stream-slots.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../sse/stream-slots.js")>();
  return {
    ...real,
    takeStreamSlot: (req: FastifyRequest, reply: { raw: { on: (e: "close", f: () => void) => unknown } }, ...rest: unknown[]) => {
      const refusal = (real.takeStreamSlot as (...a: unknown[]) => ReturnType<typeof real.takeStreamSlot>)(req, reply, ...rest);
      if (refusal === null) {
        const route = req.routeOptions?.url ?? req.url;
        const entry = placesOf.get(route) ?? { taken: 0, ended: 0 };
        entry.taken++;
        placesOf.set(route, entry);
        reply.raw.on("close", () => { entry.ended++; });
      }
      return refusal;
    },
  };
});

const { __resetStreamSlots, __setStreamLifetimeForTest } = await import("../sse/stream-slots.js");

const ADMIN_KEY = "TEST_stream_lifetime_admin_key";
const LIFETIME_MS = 300;
/** Far longer than the lifetime: a stream still open by then has no end. */
const ENDS_WITHIN_MS = 4_000;
/** Routes asked at once: under the 10 places one account may hold. */
const AT_ONCE = 8;
const TOPIC_STREAMS = ["/sse/stream/job/:jobId", "/sse/stream/kernel/:kernelId", "/sse/stream/device/:deviceId", "/sse/stream/batch/:batchId"];

let app: FastifyInstance;
let keys: string[] = [];
let batchId = "";
const dataDir = mkdtempSync(join(tmpdir(), "stream-lifetime-"));

beforeAll(async () => {
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("PCC_DB_PATH", join(dataDir, "pcc.sqlite"));
  vi.stubEnv("NEAR_MOCK", "true");
  vi.stubEnv("PCC_ADMIN_KEY", ADMIN_KEY);
  vi.stubEnv("GATECRAFT_URL", "http://127.0.0.1:9");
  vi.stubEnv("PCC_RPC_URL", "http://127.0.0.1:9");
  const { createGateway } = await import("../server.js");
  const gateway = await createGateway(0);
  app = gateway.app as unknown as FastifyInstance;
  await app.ready();
  keys = routeKeys(gateway.routes).filter((k) => k.startsWith("GET "));

  // The ids concrete() gives the topic streams, stored, so those streams open.
  const { getStore } = await import("../db.js");
  const { schema } = await import("@pcc/store");
  const now = new Date().toISOString();
  getStore().repos.kernels.insert({
    id: "TEST_kernelId", name: "TEST kernel", operatorAddress: STRANGER.address, location: { lat: 0, lng: 0 },
    physicalAddress: "TEST street", maxAssuranceTier: 1, publicKey: "TEST_pk", reputation: 0,
    totalJobsCompleted: 0, status: "online", registeredAt: now, lastHeartbeat: now, validUntil: now, version: "1.0.0",
  } as never);
  getStore().db.insert(schema.kernelDevices).values({
    id: "TEST_deviceId", kernelId: "TEST_kernelId", type: "machine", model: "TEST", firmware: "1.0",
    status: "idle", contributesToCapabilities: [], lastUpdated: now, adapterType: "TEST",
  } as never).run();
  getStore().repos.jobs.insert({
    id: "TEST_jobId", stepId: "TEST_step", cwmId: "TEST_cwm", capabilityId: "TEST_cap", kernelId: "TEST_kernelId",
    status: "executing", assignedDevices: [], startedAt: now, progress: 0,
  } as never);
  const { batchTracker } = await import("../services.js");
  batchId = batchTracker.createBatch("TEST_kernelId", "TEST_deviceId", "TEST_cap", {}).id;
}, 180_000);

afterAll(async () => {
  __resetStreamSlots();
  await app?.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("streams end after their lifetime", () => {
  it("every route that takes a stream place ends by itself and gives the place back, the topic streams included", async () => {
    const who = { ...(await signIn(app, STRANGER)), "x-admin-key": ADMIN_KEY };
    __setStreamLifetimeForTest(LIFETIME_MS);
    let n = 0;
    const ask = async (key: string): Promise<void> => {
      n++;
      const url = concrete(key.slice(4)).replace("TEST_batchId", batchId);
      const request = app.inject({
        method: "GET", url, headers: { host: "localhost", ...who },
        remoteAddress: `198.18.${Math.floor(n / 250) % 250}.${n % 250}`,
      });
      await Promise.race([request.catch(() => undefined), new Promise((r) => setTimeout(r, ENDS_WITHIN_MS))]);
    };
    for (let i = 0; i < keys.length; i += AT_ONCE) {
      await Promise.all(keys.slice(i, i + AT_ONCE).map(ask));
      // A stream left open would hold the account's places; let the next group start clean.
      if ([...placesOf.values()].some((e) => e.ended < e.taken)) __resetStreamSlots(), __setStreamLifetimeForTest(LIFETIME_MS);
    }
    const streams = [...placesOf.keys()].sort();
    const withoutEnd = streams.filter((route) => placesOf.get(route)!.ended < placesOf.get(route)!.taken);
    // The walk found streams at all, the four topic streams among them (opened, not refused with 404).
    expect(streams.length).toBeGreaterThan(3);
    expect(streams).toEqual(expect.arrayContaining(TOPIC_STREAMS));
    expect(withoutEnd, "streams that stay open past their lifetime").toEqual([]);
  }, 300_000);
});
