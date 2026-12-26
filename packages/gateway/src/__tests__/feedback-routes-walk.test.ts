/**
 * Every route of routes/feedback.ts, walked by nobody signed in and by a stranger's proven wallet:
 * the public sink takes their report, the administrator's export refuses them exactly as it refuses
 * a wrong token. No stored report, audit row, analytics event, export or log line carries the
 * caller's address; the per-address limit still reads it.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditService } from "../services/audit-service.js";
import * as posthog from "../services/posthog-service.js";
import { GATEWAY_LOGGER_OPTIONS } from "../services/telemetry-privacy.js";

const TEST_TOKEN = "TEST_feedback_review_token";
const TEST_STRANGER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // local chain 31337 test account 3
const TEST_CALLER_ADDRESS = "127.0.0.87";
const TEST_OLD_ROW_ADDRESS = "127.0.0.86";

let dir: string;
let feedback: typeof import("../routes/feedback.js");
let app: FastifyInstance;
let logs: string[];
let audit: { mock: { calls: unknown[][] } };
let track: { mock: { calls: unknown[][] } };

/** Stands in for the API gate's proof: a request with this header carries a stranger's proven wallet. */
function STAND_IN_strangerProof(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    if (req.headers["x-test-stranger"] !== "1") return;
    const r = req as unknown as Record<string, unknown>;
    r.provenWallet = TEST_STRANGER.toLowerCase();
    r.provenWalletCarrier = "key";
    r.userId = TEST_STRANGER.toLowerCase();
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "feedback-walk-"));
  vi.stubEnv("PCC_DB_PATH", join(dir, "pcc.sqlite"));
  vi.stubEnv("DISCORD_WEBHOOK_URL", "");
  delete process.env.DISCORD_WEBHOOK_URL;
  feedback = await import("../routes/feedback.js");
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  // A report stored before reports stopped recording the caller's address.
  writeFileSync(join(dir, "feedback.jsonl"), `${JSON.stringify({ id: "fb-old", summary: "TEST old report", ip: TEST_OLD_ROW_ADDRESS })}\n`);
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", TEST_TOKEN);
  feedback.__resetFeedbackRateLimit();
  feedback.__resetFeedbackDedup();
  audit = vi.spyOn(auditService, "log").mockReturnValue(true);
  track = vi.spyOn(posthog, "trackServerEvent").mockImplementation(() => undefined);
  logs = [];
  app = Fastify({ logger: { ...GATEWAY_LOGGER_OPTIONS, level: "info", stream: { write: (l: string) => { logs.push(l); } } } });
  STAND_IN_strangerProof(app);
  await app.register(feedback.feedbackRoutes);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});

const CALLERS: Array<[string, Record<string, string>]> = [
  ["nobody signed in", {}],
  ["a stranger's wallet", { "x-test-stranger": "1", authorization: "Bearer TEST_stranger_session" }],
];

function inject(opts: InjectOptions) {
  return app.inject({ remoteAddress: TEST_CALLER_ADDRESS, ...opts });
}

const stored = () => (existsSync(join(dir, "feedback.jsonl")) ? readFileSync(join(dir, "feedback.jsonl"), "utf8") : "");

describe("feedback routes, walked by callers without the review token", () => {
  it.each(CALLERS)("%s: the sink takes the report, the administrator's export refuses as for a wrong token", async (who, headers) => {
    const filed = await inject({
      method: "POST", url: "/api/feedback?TEST_query_marker=1", headers,
      payload: { summary: `TEST walk report from ${who}`, endpoint: "/api/jobs/TEST_job" },
    });
    expect(filed.statusCode).toBe(201);
    const refusal = { error: "forbidden", message: "Admin token required (X-Admin-Token)." };
    const listed = await inject({ method: "GET", url: "/api/admin/feedback", headers });
    expect({ status: listed.statusCode, body: listed.json() }).toEqual({ status: 403, body: refusal });
    const wrong = await inject({ method: "GET", url: "/api/admin/feedback", headers: { ...headers, "x-admin-token": `${TEST_TOKEN}x` } });
    expect({ status: wrong.statusCode, body: wrong.json() }).toEqual({ status: 403, body: refusal });

    expect(stored()).toContain(`TEST walk report from ${who}`);
    const lastRow = JSON.parse(stored().trimEnd().split("\n").at(-1)!);
    expect(lastRow).not.toHaveProperty("ip");
    const reportAudit = audit.mock.calls.map((c) => c[0] as Record<string, unknown>).find((a) => a.eventType === "agent.report");
    expect(reportAudit).toBeDefined();
    expect(reportAudit).not.toHaveProperty("ip");
    const sinks = JSON.stringify([stored(), audit.mock.calls, track.mock.calls]) + logs.join("");
    expect(sinks).not.toContain(TEST_CALLER_ADDRESS);
    expect(logs.join("")).toContain("request completed");
    for (const leak of ["TEST_query_marker", TEST_STRANGER.toLowerCase(), "remoteAddress"]) expect(logs.join("")).not.toContain(leak);
  });

  it("the administrator's export carries no caller address, also of a report stored with one", async () => {
    await inject({ method: "POST", url: "/api/feedback", payload: { summary: "TEST new report" } });
    const res = await inject({ method: "GET", url: "/api/admin/feedback", headers: { "x-admin-token": TEST_TOKEN } });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.summary)).toEqual(["TEST old report", "TEST new report"]);
    for (const item of items) expect(item).not.toHaveProperty("ip");
    expect(res.body).not.toContain(TEST_OLD_ROW_ADDRESS);
  });

  it("the per-address limit still reads the caller's address", async () => {
    const post = (remoteAddress: string, n: number) => app.inject({
      method: "POST", url: "/api/feedback", remoteAddress, payload: { summary: `TEST limit report ${n}` },
    });
    for (let n = 0; n < 60; n++) expect((await post(TEST_CALLER_ADDRESS, n)).statusCode).toBe(201);
    expect((await post(TEST_CALLER_ADDRESS, 60)).statusCode).toBe(429);
    expect((await post("127.0.0.88", 61)).statusCode).toBe(201);
    expect(stored()).not.toContain(TEST_CALLER_ADDRESS);
  });
});
