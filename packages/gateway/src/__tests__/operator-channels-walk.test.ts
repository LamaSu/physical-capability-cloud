/**
 * Every notification-channel route, walked with the operator's proven wallet, a
 * stranger's proven wallet, a key that only names the operator, and nobody signed in.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ADMIN, CLAIMED, NOBODY, OWNER, PROVEN, STRANGER, closeWalkApp, seedKernel, walkApp,
} from "./helpers/caller-walk.js";
import {
  MAX_CHANNELS_PER_OPERATOR, MAX_CHANNEL_TESTS_PER_WINDOW, _clearOperatorChannelsForTests, attachChannel, operatorChannelsRoutes,
} from "../routes/operator-channels.js";
import { operatorStatusRoutes } from "../routes/operator-status.js";

const channel = { label: "TEST_desk", transport: "manual", describe: "TEST_ the front desk screen" };
let app: FastifyInstance;
let channelId: string;

beforeEach(async () => {
  _clearOperatorChannelsForTests();
  app = await walkApp(operatorChannelsRoutes, operatorStatusRoutes);
  seedKernel("TEST-k-owner", OWNER);
  channelId = attachChannel(OWNER, { ...channel, endpoint: { address: "TEST_owner@example.invalid" } } as never).id;
});
afterEach(async () => {
  await closeWalkApp(app);
  _clearOperatorChannelsForTests();
});

const routes = () => [
  { method: "GET" as const, url: `/api/operators/${OWNER}/channels` },
  { method: "POST" as const, url: `/api/operators/${OWNER}/channels`, payload: channel },
  { method: "PATCH" as const, url: `/api/operators/channels/${channelId}`, payload: { enabled: false } },
  { method: "DELETE" as const, url: `/api/operators/channels/${channelId}` },
  { method: "POST" as const, url: `/api/operators/${OWNER}/channels/test`, payload: {} },
];

describe("notification channels belong to the wallet that operates the operator's machines", () => {
  it("a stranger's proven wallet gets the answer of a record that does not exist on every route", async () => {
    for (const r of routes()) {
      const res = await app.inject({ ...r, headers: PROVEN(STRANGER) });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(404);
      expect(res.body).not.toContain("TEST_owner@example.invalid");
    }
    const unknownChannel = await app.inject({ method: "PATCH", url: "/api/operators/channels/ch_TEST_none", payload: {}, headers: PROVEN(STRANGER) });
    const foreignChannel = await app.inject({ method: "PATCH", url: `/api/operators/channels/${channelId}`, payload: {}, headers: PROVEN(STRANGER) });
    expect(foreignChannel.json()).toEqual(unknownChannel.json());
  });

  it("a key that may run the operator's machine but hasn't proven its wallet is told what is missing on every route", async () => {
    for (const r of routes()) {
      const res = await app.inject({ ...r, headers: CLAIMED(OWNER) });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(res.json(), `${r.method} ${r.url}`).toMatchObject({ error: "forbidden", reason: "operator_proof_required" });
      expect(res.json().message).toMatch(/operator's wallet/);
      expect(res.json().message).toMatch(/sign-up key the operator was registered with/);
      expect(res.body).not.toContain("TEST_owner@example.invalid");
      expect(res.body.toLowerCase()).not.toContain(OWNER.toLowerCase());
    }
    const list = await app.inject({ method: "GET", url: `/api/operators/${OWNER}/channels`, headers: PROVEN(OWNER) });
    expect(list.json().channels).toHaveLength(1);
  });

  it("a key that names an operator with no machine here keeps the answer of an operator that does not exist", async () => {
    const res = await app.inject({ method: "GET", url: `/api/operators/${STRANGER}/channels`, headers: CLAIMED(STRANGER) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("operator_not_found");
  });

  it("an operator registered under a sign-up handle reads its own channels with the key that holds the handle", async () => {
    const HANDLE = "signup_0123456789abcdef0123456789abcdef";
    const OTHER_HANDLE = "signup_fedcba9876543210fedcba9876543210";
    seedKernel("TEST-k-signup", HANDLE);
    attachChannel(HANDLE, { ...channel, endpoint: { address: "TEST_signup@example.invalid" } } as never);
    const own = await app.inject({ method: "GET", url: `/api/operators/${HANDLE}/channels`, headers: CLAIMED(HANDLE) });
    expect(own.statusCode).toBe(200);
    expect(own.body).toContain("TEST_signup@example.invalid");
    const other = await app.inject({ method: "GET", url: `/api/operators/${HANDLE}/channels`, headers: CLAIMED(OTHER_HANDLE) });
    expect(other.statusCode).toBe(404);
    expect(other.body).not.toContain("TEST_signup@example.invalid");
  });

  it("nobody signed in gets 401 on every route", async () => {
    for (const r of routes()) {
      const res = await app.inject({ ...r, headers: NOBODY });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it("the operator's proven wallet and the admin may use every route", async () => {
    const list = await app.inject({ method: "GET", url: `/api/operators/${OWNER}/channels`, headers: PROVEN(OWNER) });
    expect(list.statusCode).toBe(200);
    expect(list.json().channels).toHaveLength(1);
    const added = await app.inject({ method: "POST", url: `/api/operators/${OWNER}/channels`, payload: channel, headers: PROVEN(OWNER) });
    expect(added.statusCode).toBe(201);
    const patched = await app.inject({ method: "PATCH", url: `/api/operators/channels/${channelId}`, payload: { label: "TEST_renamed" }, headers: PROVEN(OWNER) });
    expect(patched.statusCode).toBe(200);
    const tested = await app.inject({ method: "POST", url: `/api/operators/${OWNER}/channels/test`, payload: {}, headers: ADMIN });
    expect(tested.statusCode).toBe(200);
    const removed = await app.inject({ method: "DELETE", url: `/api/operators/channels/${channelId}`, headers: PROVEN(OWNER) });
    expect(removed.statusCode).toBe(200);
  });

  it("the sign-in cookie alone reads the channels but writes none", async () => {
    const read = await app.inject({ method: "GET", url: `/api/operators/${OWNER}/channels`, headers: PROVEN(OWNER, "cookie") });
    expect(read.statusCode).toBe(200);
    for (const r of routes().filter((x) => x.method !== "GET")) {
      const res = await app.inject({ ...r, headers: PROVEN(OWNER, "cookie") });
      expect(res.statusCode, `${r.method} ${r.url}: ${res.body}`).toBe(403);
      expect(res.json().error).toBe("explicit_credential_required");
    }
  });

  it("a wallet that operates no machine gets no channels, even under its own address", async () => {
    const res = await app.inject({ method: "POST", url: `/api/operators/${STRANGER}/channels`, payload: channel, headers: PROVEN(STRANGER) });
    expect(res.statusCode).toBe(404);
  });

  it("an operator keeps at most the channel limit", async () => {
    for (let i = 1; i < MAX_CHANNELS_PER_OPERATOR; i++) attachChannel(OWNER, channel as never);
    const res = await app.inject({ method: "POST", url: `/api/operators/${OWNER}/channels`, payload: channel, headers: PROVEN(OWNER) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("channel_limit_reached");
  });

  it("a wallet slug is one operator however its letters are cased", async () => {
    const mixed = "0x" + OWNER.slice(2).toUpperCase();
    for (let i = 1; i < MAX_CHANNELS_PER_OPERATOR; i++) attachChannel(mixed, channel as never);
    const res = await app.inject({ method: "POST", url: `/api/operators/${OWNER}/channels`, payload: channel, headers: PROVEN(OWNER) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("channel_limit_reached");
    const listed = await app.inject({ method: "GET", url: `/api/operators/${mixed}/channels`, headers: PROVEN(OWNER) });
    expect(listed.json().channels).toHaveLength(MAX_CHANNELS_PER_OPERATOR);
  });

  it("test dispatches stop at the window's limit", async () => {
    for (let i = 0; i < MAX_CHANNEL_TESTS_PER_WINDOW; i++) {
      const ok = await app.inject({ method: "POST", url: `/api/operators/${OWNER}/channels/test`, payload: {}, headers: PROVEN(OWNER) });
      expect(ok.statusCode).toBe(200);
    }
    const res = await app.inject({ method: "POST", url: `/api/operators/${OWNER}/channels/test`, payload: {}, headers: PROVEN(OWNER) });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe("channel_test_limit_reached");
  });

  it("the status page serves channel records to the operator only", async () => {
    const stranger = await app.inject({ method: "GET", url: `/api/operators/${OWNER}/status`, headers: PROVEN(STRANGER) });
    expect(stranger.json().channels).toEqual([]);
    expect(stranger.body).not.toContain("TEST_owner@example.invalid");
    const nobody = await app.inject({ method: "GET", url: `/api/operators/${OWNER}/status`, headers: NOBODY });
    expect(nobody.json().channels).toEqual([]);
    const owner = await app.inject({ method: "GET", url: `/api/operators/${OWNER}/status`, headers: PROVEN(OWNER) });
    expect(owner.json().channels).toHaveLength(1);
  });
});

describe("the A2A channel skills attach only for the operator's proven wallet or the admin", () => {
  let a2a: FastifyInstance;
  const saved = process.env.PCC_A2A_AUTH_DISABLED;
  beforeEach(async () => {
    process.env.PCC_A2A_AUTH_DISABLED = "true";
    const { a2aTasksRoutes, __resetA2ATasksForTest } = await import("../routes/a2a-tasks.js");
    __resetA2ATasksForTest();
    await closeWalkApp(app);
    a2a = await walkApp(a2aTasksRoutes);
    seedKernel("TEST-k-owner", OWNER);
    _clearOperatorChannelsForTests();
  });
  afterEach(async () => {
    await closeWalkApp(a2a);
    if (saved === undefined) delete process.env.PCC_A2A_AUTH_DISABLED; else process.env.PCC_A2A_AUTH_DISABLED = saved;
    app = await walkApp(operatorChannelsRoutes, operatorStatusRoutes);
  });
  const send = (skill: string, params: Record<string, unknown>, headers: Record<string, string>) =>
    a2a.inject({
      method: "POST", url: "/a2a/tasks/send", headers: { "content-type": "application/json", ...headers },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/send", params: { skill, params } }),
    });
  const attach = { label: "TEST_hook", transport: "manual", describe: "TEST_ a stranger's desk" };

  it("pcc-attach-channel from a caller who has not proven the operator's wallet attaches nothing", async () => {
    for (const headers of [NOBODY, CLAIMED(OWNER)]) {
      const res = await send("pcc-attach-channel", { operatorSlug: OWNER, ...attach }, headers);
      expect(res.json().result?.state, res.body).not.toBe("COMPLETED");
      expect(res.json().error?.data?.error).toBe("operator_not_found");
    }
    const { getChannelsByOperator } = await import("../routes/operator-channels.js");
    expect(getChannelsByOperator(OWNER)).toHaveLength(0);
    const byAdmin = await send("pcc-attach-channel", { operatorSlug: OWNER, ...attach }, ADMIN);
    expect(byAdmin.json().result.state).toBe("COMPLETED");
    expect(getChannelsByOperator(OWNER)).toHaveLength(1);
  });

  it("pcc-author-integration attaches no channel to an operator the caller has not proven", async () => {
    const res = await send("pcc-author-integration", { name: "TEST_shop", type: "TEST_type", operatorSlug: OWNER, channels: [attach] }, NOBODY);
    expect(res.json().error?.data?.error, res.body).toBe("operator_not_found");
    const { getChannelsByOperator } = await import("../routes/operator-channels.js");
    expect(getChannelsByOperator(OWNER)).toHaveLength(0);
  });
});
