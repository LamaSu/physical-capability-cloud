/**
 * Live commentary carries only what its caller may read: each event passes the record rule of
 * the telemetry and sensor streams (jobRecordFilterOf) before it is shown or narrated. The model
 * is the server's own, a window is at least 1500 ms, a caller holds at most two streams, and a
 * window with no event the caller may read makes no model call.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { sql } from "@pcc/store";
import { actAsJobParty, SEED_OPERATORS } from "./helpers/job-read-party.js";

const STAND_IN_MODEL = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class STAND_IN_Anthropic {
    messages = { stream: STAND_IN_MODEL.stream };
  },
}));
vi.setConfig({ testTimeout: 30_000 });

const OPERATOR = SEED_OPERATORS["kernel-nyc"];
const STRANGER = "0x9999999999999999999999999999999999999999";
const JOB = "TEST_job_commentary_a";
const now = "2026-12-01T10:00:00.000Z";

let app: FastifyInstance;
let base = "";
let streamHub: typeof import("../sse/stream-hub.js").streamHub;
let narrator: typeof import("../services/commentary-narrator.js");
let budget: typeof import("../services/paid-call-budget.js");
let commentary: typeof import("../routes/commentary.js");

interface OpenStream {
  status: number;
  text: () => string;
  close: () => Promise<void>;
  ended?: () => boolean;
}

async function open(headers: Record<string, string>, body: Record<string, unknown> = {}): Promise<OpenStream> {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/commentary/stream`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const text = await res.text();
    return { status: res.status, text: () => text, close: async () => {} };
  }
  let text = "";
  let ended = false;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
    } catch { /* aborted */ }
    ended = true;
  })();
  return {
    status: res.status,
    text: () => text,
    ended: () => ended,
    close: async () => {
      controller.abort();
      await pump;
      await new Promise((r) => setTimeout(r, 50));
    },
  };
}

const as = (wallet: string) => ({ "x-test-principal": wallet });
const until = async (check: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
};
const publishJobEvent = () =>
  streamHub.publish([{ type: "job", id: JOB }], {
    id: "TEST_event_1",
    type: "sensor.reading",
    timestamp: new Date().toISOString(),
    topic: { type: "job", id: JOB },
    payload: { jobId: JOB, value: "TEST_reading_value" },
  });

beforeAll(async () => {
  process.env.PCC_DB_PATH = ":memory:";
  const db = await import("../db.js");
  db.initStore({ seed: true });
  db.getStore().repos.jobs.insert({
    id: JOB, stepId: "TEST_step", cwmId: "TEST_cwm", capabilityId: "cap-nyc-fdm", kernelId: "kernel-nyc",
    status: "executing", assignedDevices: [], startedAt: now, progress: 10,
  } as any);
  db.getStore().db.run(sql`CREATE TABLE IF NOT EXISTS feature_switches (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT)`);
  db.getStore().db.run(sql`INSERT OR REPLACE INTO feature_switches VALUES ('commentary', 1, ${now}, NULL)`);
  ({ streamHub } = await import("../sse/stream-hub.js"));
  narrator = await import("../services/commentary-narrator.js");
  budget = await import("../services/paid-call-budget.js");
  commentary = await import("../routes/commentary.js");
  app = Fastify({ logger: false });
  actAsJobParty(app, null);
  await app.register(commentary.commentaryRoutes);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "TEST_anthropic_key");
  narrator._resetAnthropicCache();
  budget.__resetPaidCallBudgetForTest();
  commentary.__resetCommentaryStreamsForTest();
  STAND_IN_MODEL.stream.mockReset().mockImplementation(async function* () {
    yield { type: "content_block_delta", delta: { text: "TEST narration." } };
  });
});

afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { await app?.close(); });

describe("live commentary hears only what its caller may read", () => {
  it("a stranger's stream carries no event of another's job, and no model call is made for it", async () => {
    const stranger = await open(as(STRANGER), { model: "TEST_caller_model", windowMs: 250 });
    expect(stranger.status).toBe(200);
    await until(() => stranger.text().includes("event: ready"));
    publishJobEvent();
    await new Promise((r) => setTimeout(r, 1800));
    await stranger.close();
    expect(stranger.text()).not.toContain(JOB);
    expect(stranger.text()).not.toContain("TEST_reading_value");
    expect(stranger.text()).not.toContain("event: window");
    expect(STAND_IN_MODEL.stream).not.toHaveBeenCalled();
  });

  it("the job's kernel operator hears the event, narrated by the server's model in a window of at least 1500 ms", async () => {
    const operator = await open(as(OPERATOR), { model: "TEST_caller_model", windowMs: 250 });
    expect(operator.status).toBe(200);
    await until(() => operator.text().includes("event: ready"));
    expect(operator.text()).toContain(`"windowMs":${narrator.COMMENTARY_MIN_WINDOW_MS}`);
    const published = Date.now();
    publishJobEvent();
    await until(() => STAND_IN_MODEL.stream.mock.calls.length > 0);
    expect(Date.now() - published).toBeGreaterThanOrEqual(narrator.COMMENTARY_MIN_WINDOW_MS - 300);
    await until(() => operator.text().includes("TEST narration."));
    await operator.close();
    expect(operator.text()).toContain("TEST_reading_value");
    expect(STAND_IN_MODEL.stream).toHaveBeenCalledTimes(1);
    expect(STAND_IN_MODEL.stream.mock.calls[0][0].model).toBe(narrator.COMMENTARY_MODEL);
    expect(STAND_IN_MODEL.stream.mock.calls[0][0].model).not.toBe("TEST_caller_model");
  });

  it("a stranger and nobody signed in walk both routes: the status names no record, the stream refuses or stays empty", async () => {
    for (const headers of [as(STRANGER), {}]) {
      const status = await fetch(`${base}/api/commentary/status`, { headers });
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual({
        route: "/api/commentary/stream",
        anthropic_configured: true,
        default_model: narrator.COMMENTARY_MODEL,
        default_window_ms: narrator.COMMENTARY_MIN_WINDOW_MS,
        supported_topics: ["jobs", "escrows", "attestations", "all"],
      });
    }
    const getNobody = await fetch(`${base}/api/commentary/stream`);
    expect(getNobody.status).toBe(401);
    expect(STAND_IN_MODEL.stream).not.toHaveBeenCalled();
  });

  it("nobody signed in gets 401 and an unproven key 403, before any stream opens", async () => {
    const nobody = await open({});
    expect(nobody.status).toBe(401);
    const unproven = await open({ "x-test-principal": "TEST_claimed_operator", "x-test-proven-wallet": "none" });
    expect(unproven.status).toBe(403);
    expect(STAND_IN_MODEL.stream).not.toHaveBeenCalled();
  });

  it("a caller holds at most two streams; a closed one frees its place", async () => {
    const first = await open(as(OPERATOR));
    const second = await open(as(OPERATOR));
    const third = await open(as(OPERATOR));
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(third.status).toBe(429);
    expect(JSON.parse(third.text()).error).toBe("too_many_streams");
    const other = await open(as(STRANGER));
    expect(other.status).toBe(200);
    await first.close();
    const again = await open(as(OPERATOR));
    expect(again.status).toBe(200);
    await Promise.all([second.close(), other.close(), again.close()]);
  });

  it("a stream ends after the lifetime every other stream has, and gives its place back", async () => {
    const streamSlots = await import("../sse/stream-slots.js");
    streamSlots.__setStreamLifetimeForTest(300);
    try {
      const first = await open(as(OPERATOR));
      const second = await open(as(OPERATOR));
      expect([first.status, second.status]).toEqual([200, 200]);
      await until(() => first.ended!() && second.ended!());
      expect(first.ended!()).toBe(true);
      expect(first.text()).toContain("event: connected");
      await new Promise((r) => setTimeout(r, 50));
      const again = await open(as(OPERATOR));
      expect(again.status).toBe(200);
      await again.close();
    } finally {
      streamSlots.__setStreamLifetimeForTest(streamSlots.STREAM_MAX_LIFETIME_MS);
    }
  });

  it("past the caller's commentary budget a window is shown but not narrated, and says when narration resumes", async () => {
    const caller = `wallet:${OPERATOR.toLowerCase()}`;
    for (let i = 0; i < budget.paidCallCallerLimit("commentary"); i++) expect(budget.reservePaidCall("commentary", caller).ok).toBe(true);
    const operator = await open(as(OPERATOR));
    await until(() => operator.text().includes("event: ready"));
    publishJobEvent();
    await until(() => operator.text().includes("event: budget"));
    await operator.close();
    expect(operator.text()).toContain("TEST_reading_value");
    expect(operator.text()).toMatch(/"retry_after_seconds":\d+/);
    expect(STAND_IN_MODEL.stream).not.toHaveBeenCalled();
  });
});
