import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { computeScheduleHash } from "@pcc/spec";
import { contributorRoutes } from "../routes/contributors.js";
import { bearer, buildCallerApp, closeCallerApp, TEST_CALLER_ADMIN, TEST_PLAIN_KEY, TEST_STRANGER_KEY, TEST_WALLET, TEST_WALLET_KEY } from "./caller-app.js";

let app: FastifyInstance;
beforeAll(async () => { app = await buildCallerApp(contributorRoutes); });
afterAll(async () => { await closeCallerApp(app); });

const HASH = computeScheduleHash({ version: 1, segments: [{ kind: "constant", startTime: 0, endTime: null, bps: 500 }], publishedAt: "1970-01-01T00:00:00.000Z" });
const profile = { address: TEST_WALLET, role: "protocol-author", scheduleHash: HASH, ipId: "TEST_ip", metadataUri: "ipfs://TEST" };
const manifest = (bps: number) => ({ modelIpId: "TEST_model", datasetWeights: [{ datasetIpId: "TEST_dataset", weightBps: bps }] });

describe("contributors: a profile and its shares are written by that contributor", () => {
  it("walks the profile and manifest writes as nobody, a stranger and the contributor", async () => {
    // Nobody.
    expect((await app.inject({ method: "POST", url: "/api/contributors", payload: profile })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/contributors/training-manifests", payload: manifest(5000) })).statusCode).toBe(401);
    // A key that only claims the wallet, and a stranger's proven wallet: neither writes the profile.
    const plain = await app.inject({ method: "POST", url: "/api/contributors", payload: profile, headers: bearer(TEST_PLAIN_KEY) });
    expect(plain.statusCode).toBe(403);
    const stranger = await app.inject({ method: "POST", url: "/api/contributors", payload: profile, headers: bearer(TEST_STRANGER_KEY) });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error).toBe("profile_not_callers");
    // The contributor writes its own.
    expect((await app.inject({ method: "POST", url: "/api/contributors", payload: profile, headers: bearer(TEST_WALLET_KEY) })).statusCode).toBe(201);

    // A manifest is written once by a proven wallet; a stranger can't replace the shares.
    expect((await app.inject({ method: "POST", url: "/api/contributors/training-manifests", payload: manifest(5000), headers: bearer(TEST_PLAIN_KEY) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/contributors/training-manifests", payload: manifest(5000), headers: bearer(TEST_WALLET_KEY) })).statusCode).toBe(200);
    const replace = await app.inject({ method: "POST", url: "/api/contributors/training-manifests", payload: manifest(10000), headers: bearer(TEST_STRANGER_KEY) });
    expect(replace.statusCode).toBe(409);
    const read = await app.inject({ method: "GET", url: "/api/contributors/training-manifests/TEST_model", headers: bearer(TEST_STRANGER_KEY) });
    expect(JSON.stringify(read.json())).toContain("5000");
    // The administrator may replace it.
    const admin = await app.inject({ method: "POST", url: "/api/contributors/training-manifests", payload: manifest(10000), headers: { ...bearer(TEST_STRANGER_KEY), "x-admin-key": TEST_CALLER_ADMIN } });
    expect(admin.statusCode).toBe(200);
  });

  it("walks the schedule writes and the public reads as nobody, a stranger and the publisher", async () => {
    const schedule = (bps: number) => ({ version: 1, segments: [{ kind: "constant", startTime: 0, endTime: null, bps }], publishedAt: "1970-01-01T00:00:00.000Z" });
    const body = (bps: number, publishedBy = TEST_WALLET) => ({ publishedBy, schedule: schedule(bps) });
    const post = (payload: object, headers: Record<string, string> = {}) => app.inject({ method: "POST", url: "/api/contributors/schedules", payload, headers });
    // Nobody; a key that only claims the wallet; a stranger naming the contributor as publisher.
    expect((await post(body(600))).statusCode).toBe(401);
    expect((await post(body(600), bearer(TEST_PLAIN_KEY))).statusCode).toBe(403);
    const named = await post(body(600), bearer(TEST_STRANGER_KEY));
    expect(named.statusCode).toBe(403);
    expect(named.json().error).toBe("schedule_not_callers");
    // The contributor publishes under its own wallet.
    const own = await post(body(600), bearer(TEST_WALLET_KEY));
    expect(own.statusCode).toBe(200);
    const hash = own.json().scheduleHash;
    const read = await app.inject({ method: "GET", url: `/api/contributors/schedules/${hash}`, headers: bearer(TEST_STRANGER_KEY) });
    expect(read.json().publishedBy.toLowerCase()).toBe(TEST_WALLET);
    // The administrator may publish for anybody.
    const admin = await post(body(700, TEST_WALLET), { ...bearer(TEST_STRANGER_KEY), "x-admin-key": TEST_CALLER_ADMIN });
    expect(admin.statusCode).toBe(200);
    // Reads stay open to every caller and refuse nobody by name.
    for (const [method, url, payload] of [
      ["POST", `/api/contributors/schedules/${hash}/evaluate`, { now: 0 }],
      ["GET", "/api/contributors/by-role/protocol-author", undefined],
      ["GET", `/api/contributors/${TEST_WALLET}`, undefined],
      ["GET", "/api/contributors/training-manifests/TEST_model", undefined],
    ] as const) {
      expect((await app.inject({ method, url, payload, headers: bearer(TEST_STRANGER_KEY) })).statusCode, url).toBe(200);
      expect((await app.inject({ method, url, payload })).statusCode, url).toBe(401);
    }
  });
});
