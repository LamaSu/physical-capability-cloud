/**
 * A notification channel lives in memory only. Every answer that attaches one says so in the same
 * sentence, over HTTP and over both A2A skills, and the way back that sentence names attaches the
 * channel again after the store is emptied (what a restart leaves).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { actAsAdmin } from "./helpers/act-as-admin.js";
import { operatorChannelsRoutes, getChannelsByOperator, _clearOperatorChannelsForTests } from "../routes/operator-channels.js";
import { a2aTasksRoutes, __resetA2ATasksForTest } from "../routes/a2a-tasks.js";
import { initStore, closeStore } from "../db.js";

const TEST_CHANNEL = { label: "TEST_counter", transport: "manual", describe: "TEST_ staff watch the dashboard" };
let app: FastifyInstance;
const savedAuth = process.env.PCC_A2A_AUTH_DISABLED;

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  process.env.PCC_A2A_AUTH_DISABLED = "true";
  initStore({ seed: true });
  app = Fastify({ logger: false });
  actAsAdmin(app);
  await app.register(operatorChannelsRoutes);
  await app.register(a2aTasksRoutes);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeStore();
  _clearOperatorChannelsForTests();
  if (savedAuth === undefined) delete process.env.PCC_A2A_AUTH_DISABLED; else process.env.PCC_A2A_AUTH_DISABLED = savedAuth;
});
beforeEach(() => {
  _clearOperatorChannelsForTests();
  __resetA2ATasksForTest();
});

const send = async (skill: string, params: Record<string, unknown>) => {
  const res = await app.inject({
    method: "POST", url: "/a2a/tasks/send", headers: { "content-type": "application/json" },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/send", params: { skill, params } }),
  });
  expect(res.json().result?.state, res.body).toBe("COMPLETED");
  return res.json().result.artifacts[0].data as Record<string, unknown>;
};

/** Attaches the channel again exactly the two ways the sentence names, read from the sentence itself. */
async function attachAgainAsTheSentenceSays(note: string): Promise<void> {
  const http = /POST (\/api\/operators\/[^/\s]+\/channels) with the same body/.exec(note);
  const a2a = /A2A tasks\/send with skill ([a-z-]+) and operatorSlug "([^"]+)"/.exec(note);
  expect(http, note).not.toBeNull();
  expect(a2a, note).not.toBeNull();
  const byHttp = await app.inject({ method: "POST", url: http![1]!, payload: TEST_CHANNEL });
  expect(byHttp.statusCode, byHttp.body).toBe(201);
  await send(a2a![1]!, { operatorSlug: a2a![2]!, ...TEST_CHANNEL });
}

describe("a channel's restart notice is the same over HTTP and A2A", () => {
  it("each way of attaching a channel says it ends with the restart, and the way back it names restores it", async () => {
    const byHttp = await app.inject({ method: "POST", url: "/api/operators/test-kept-http/channels", payload: TEST_CHANNEL });
    expect(byHttp.statusCode).toBe(201);
    const byAttach = await send("pcc-attach-channel", { operatorSlug: "test-kept-attach", ...TEST_CHANNEL });
    const byAuthor = await send("pcc-author-integration", {
      lane: "human", name: "TEST kept shop", type: "make_test_kept", description: "TEST",
      operatorSlug: "test-kept-author", channels: [TEST_CHANNEL],
    });
    const answers = [
      { slug: "test-kept-http", data: byHttp.json() as Record<string, unknown> },
      { slug: "test-kept-attach", data: byAttach },
      { slug: "test-kept-author", data: byAuthor },
    ];
    for (const { slug, data } of answers) {
      expect(data.kept).toBe("until the server restarts");
      const note = String(data.keptNote);
      // The same sentence everywhere: only the operator it names differs.
      expect(note.replaceAll(slug, "SLUG")).toBe(String(answers[0]!.data.keptNote).replaceAll("test-kept-http", "SLUG"));
      expect(note).toMatch(/^Notification channels live in the server's memory\. After a restart, attach this channel again/);
      expect(getChannelsByOperator(slug)).toHaveLength(1);
    }

    _clearOperatorChannelsForTests(); // what a restart leaves: no channels
    for (const { slug, data } of answers) {
      expect(getChannelsByOperator(slug)).toHaveLength(0);
      await attachAgainAsTheSentenceSays(String(data.keptNote));
      expect(getChannelsByOperator(slug).map((channel) => channel.label)).toEqual(["TEST_counter", "TEST_counter"]);
    }
  });
});
