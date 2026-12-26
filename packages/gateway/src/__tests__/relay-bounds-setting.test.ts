/**
 * The agent relay of the running gateway keeps as many conversations as PCC_RELAY_MAX_CONVERSATIONS
 * says: with it set to 2, a third conversation pushes out the first.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STRANGER, signIn } from "./route-table/route-walk.js";

let app: FastifyInstance;
const dataDir = mkdtempSync(join(tmpdir(), "relay-bounds-"));

beforeAll(async () => {
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("PCC_DB_PATH", join(dataDir, "pcc.sqlite"));
  vi.stubEnv("SERVE_DASHBOARD", "false");
  vi.stubEnv("PCC_RELAY_MAX_CONVERSATIONS", "2");
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("PCC_RELAY_MAX_CONVERSATIONS", () => {
  it("bounds the running relay: a third conversation pushes out the first", async () => {
    const headers = await signIn(app, STRANGER);
    const from = "TEST_relay_sender";
    for (const conversationId of ["TEST_conv_1", "TEST_conv_2", "TEST_conv_3"]) {
      const res = await app.inject({
        method: "POST", url: "/api/a2a/send", headers,
        payload: { id: `TEST_msg_${conversationId}`, from, to: "TEST_relay_recipient", intent: "TEST_intent", conversationId, payload: {}, timestamp: new Date().toISOString() },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().conversationId).toBe(conversationId);
    }
    const listed = await app.inject({ method: "GET", url: `/api/a2a/conversations/${from}`, headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().conversations.map((c: { id: string }) => c.id).sort()).toEqual(["TEST_conv_2", "TEST_conv_3"]);
  });
});
