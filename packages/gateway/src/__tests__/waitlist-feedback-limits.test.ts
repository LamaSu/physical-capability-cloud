/**
 * The two public forms (waitlist, feedback): small bodies, short texts of the
 * right type, every first step counted per IP and for all callers together, and a
 * file-size ceiling with a named refusal. The counters live in memory: the
 * whole file is read once, when the routes are registered.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let tmpDir: string;
let waitlistFile: string;
let feedbackFile: string;
let waitlist: typeof import("../routes/waitlist.js");
let feedback: typeof import("../routes/feedback.js");

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "public-forms-"));
  waitlistFile = join(tmpDir, "waitlist.jsonl");
  feedbackFile = join(tmpDir, "feedback.jsonl");
  vi.stubEnv("PCC_DB_PATH", join(tmpDir, "pcc.sqlite"));
  vi.stubEnv("DISCORD_WEBHOOK_URL", "");
  waitlist = await import("../routes/waitlist.js");
  feedback = await import("../routes/feedback.js");
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function build(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(waitlist.waitlistRoutes);
  await app.register(feedback.feedbackRoutes);
  await app.ready();
  return app;
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

beforeEach(() => {
  rmSync(waitlistFile, { force: true });
  rmSync(feedbackFile, { force: true });
  waitlist.__resetWaitlistLimits();
  waitlist.__waitlistShare().clear();
  feedback.__resetFeedbackRateLimit();
  feedback.__feedbackShare().clear();
  feedback.__resetFeedbackDedup();
});

describe("public waitlist form", () => {
  const signup = (app: FastifyInstance, payload: unknown, ip = "192.0.2.10") =>
    app.inject({ method: "POST", url: "/api/waitlist", payload: payload as Record<string, unknown>, remoteAddress: ip });

  it("refuses a long text, a text of the wrong type and a large body", async () => {
    const app = await build();
    const long = await signup(app, { email: "TEST_a@example.com", name: "n".repeat(2048) });
    expect(long.statusCode).toBe(400);
    expect(long.json().field).toBe("name");
    const typed = await signup(app, { email: "TEST_a@example.com", company: { nested: "x" } });
    expect(typed.statusCode).toBe(400);
    expect(typed.json().field).toBe("company");
    const big = await signup(app, { email: "TEST_a@example.com", useCase: "u".repeat(5000) });
    expect(big.statusCode).toBe(413);
    expect(lines(waitlistFile)).toHaveLength(0);
    await app.close();
  });

  it("thirty leads with five steps each from one address within a minute are all stored; the 81st first step is refused", async () => {
    const app = await build();
    for (let lead = 0; lead < 30; lead++) {
      for (const step of ["email", "name", "company", "role", "finish"]) {
        const res = await signup(app, { email: `TEST_${lead}@example.com`, leadId: `TEST_lead_${lead}`, name: step });
        expect(res.statusCode, res.body).toBe(200);
      }
    }
    expect(lines(waitlistFile)).toHaveLength(150);
    for (let lead = 30; lead < 80; lead++) {
      expect((await signup(app, { email: `TEST_${lead}@example.com`, leadId: `TEST_lead_${lead}` })).statusCode).toBe(200);
    }
    const refused = await signup(app, { email: "TEST_80@example.com", leadId: "TEST_lead_80" });
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toBe("rate_limited");
    // A lead id the server hasn't stored counts as a first step.
    expect((await signup(app, { email: "TEST_0@example.com", leadId: "TEST_never_stored" })).statusCode).toBe(429);
    expect((await signup(app, { email: "TEST_0@example.com", leadId: "TEST_lead_0", name: "later" })).statusCode).toBe(200);
    await app.close();
  });

  it("a later step is known only by the leadId a stored row carries, never by a row's id or e-mail address", async () => {
    // A row stored before rows carried an id or a leadId.
    writeFileSync(waitlistFile, JSON.stringify({ kind: "waitlist", email: "TEST_old@example.com" }) + "\n");
    const app = await build();
    const first = await signup(app, { email: "TEST_noid@example.com" });
    expect(first.statusCode).toBe(200);
    const rowId = first.json().id as string;
    for (let lead = 1; lead < 80; lead++) {
      expect((await signup(app, { email: `TEST_${lead}@example.com`, leadId: `TEST_lead_${lead}` })).statusCode).toBe(200);
    }
    const fresh = await signup(app, { email: "TEST_new@example.com", leadId: "TEST_never_stored" });
    expect(fresh.statusCode).toBe(429);
    for (const notALead of ["TEST_old@example.com", "TEST_noid@example.com", rowId]) {
      const res = await signup(app, { email: "TEST_new@example.com", leadId: notALead });
      expect(res.statusCode, notALead).toBe(429);
      expect(res.json(), notALead).toEqual(fresh.json());
    }
    expect((await signup(app, { email: "TEST_1@example.com", leadId: "TEST_lead_1", name: "later" })).statusCode).toBe(200);
    await app.close();
  });

  it("holds a limit for all callers together on first steps; a later step of a stored lead still gets in", async () => {
    const app = await build();
    expect((await signup(app, { email: "TEST_early@example.com", leadId: "TEST_early" }, "203.0.113.199")).statusCode).toBe(200);
    for (let i = 1; i < 600; i++) {
      const ip = `198.51.100.${Math.floor(i / 10)}`;
      expect((await signup(app, { email: `TEST_${i}@example.com` }, ip)).statusCode).toBe(200);
    }
    expect((await signup(app, { email: "TEST_last@example.com" }, "203.0.113.200")).statusCode).toBe(429);
    expect((await signup(app, { email: "TEST_early@example.com", leadId: "TEST_early", completed: true }, "203.0.113.199")).statusCode).toBe(200);
    await app.close();
  });

  it("refuses by name once the file reaches its size limit, and writes nothing", async () => {
    writeFileSync(waitlistFile, "");
    truncateSync(waitlistFile, 10 * 1024 * 1024);
    const app = await build();
    const res = await signup(app, { email: "TEST_a@example.com" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe("waitlist_full");
    expect(readFileSync(waitlistFile).length).toBe(10 * 1024 * 1024);
    await app.close();
  });

  it("holds an own share of the file for each address: past it that address is refused by name, another still signs up", async () => {
    const app = await build();
    const share = waitlist.__waitlistShare();
    const quarter = share.bounds.ownerShare!.maxBytes;
    share.set("192.0.2.10", quarter - 10, { owner: "192.0.2.10", bytes: quarter - 10 });
    const refused = await signup(app, { email: "TEST_a@example.com" });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "waitlist_share_full", store: "waitlist" });
    expect(lines(waitlistFile)).toHaveLength(0);
    expect((await signup(app, { email: "TEST_b@example.com" }, "192.0.2.11")).statusCode).toBe(200);
    expect(share.heldBy("192.0.2.11").bytes).toBe(readFileSync(waitlistFile).length);
    await app.close();
  });

  it("serves the count from memory, not from the file on each call", async () => {
    const app = await build();
    await signup(app, { email: "TEST_a@example.com", leadId: "TEST_one" });
    await signup(app, { email: "TEST_a@example.com", leadId: "TEST_one", name: "Ann" });
    await signup(app, { email: "TEST_b@example.com", leadId: "TEST_two" });
    expect((await app.inject({ method: "GET", url: "/api/waitlist/count" })).json()).toEqual({ count: 2, beta: 0 });
    rmSync(waitlistFile);
    expect((await app.inject({ method: "GET", url: "/api/waitlist/count" })).json()).toEqual({ count: 2, beta: 0 });
    await app.close();
  });
});

describe("public feedback form", () => {
  const report = (app: FastifyInstance, payload: Record<string, unknown>, ip = "192.0.2.20", headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: "/api/feedback", payload, remoteAddress: ip, headers });

  it("refuses a body over its limit and stores a shortened program name", async () => {
    const app = await build();
    expect((await report(app, { summary: "TEST_big", detail: "d".repeat(300 * 1024) })).statusCode).toBe(413);
    const ok = await report(app, { summary: "TEST_ua" }, "192.0.2.21", { "user-agent": `TEST_agent/${"x".repeat(5000)}` });
    expect(ok.statusCode).toBe(201);
    const rec = JSON.parse(lines(feedbackFile)[0]);
    expect(rec.userAgent.length).toBeLessThanOrEqual(200);
    await app.close();
  });

  it("holds a limit for all callers together on classic reports", async () => {
    const app = await build();
    for (let i = 0; i < 600; i++) {
      const res = await report(app, { summary: `TEST_report ${i}` }, `198.51.100.${Math.floor(i / 50)}`);
      expect(res.statusCode).toBe(201);
    }
    expect((await report(app, { summary: "TEST_report last" }, "203.0.113.201")).statusCode).toBe(429);
    expect(lines(feedbackFile)).toHaveLength(600);
    await app.close();
  });

  it("holds an own share of the file for each caller, for both kinds: past it that caller is refused by name, another still reports", async () => {
    const app = await build();
    const share = feedback.__feedbackShare();
    const quarter = share.bounds.ownerShare!.maxBytes;
    const owner = JSON.stringify(["ip", "192.0.2.20"]);
    share.set(owner, quarter - 10, { owner, bytes: quarter - 10 });
    const classic = await report(app, { summary: "TEST_share" });
    expect(classic.statusCode).toBe(429);
    expect(classic.json()).toMatchObject({ error: "feedback_share_full", store: "feedback" });
    const attempt = await report(app, { kind: "attempt", contract: 1, sessionId: "6f1c2a4e-8b7d-4c3f-9a21-0d5e6b7c8f90", seq: 1, phase: "register", outcome: "failed" });
    expect(attempt.statusCode).toBe(429);
    expect(attempt.json()).toMatchObject({ error: "feedback_share_full", store: "feedback" });
    expect(lines(feedbackFile)).toHaveLength(0);
    expect((await report(app, { summary: "TEST_other" }, "192.0.2.23")).statusCode).toBe(201);
    expect(share.heldBy(JSON.stringify(["ip", "192.0.2.23"])).bytes).toBe(readFileSync(feedbackFile).length);
    await app.close();
  });

  it("refuses by name once the sink reaches its size limit, for both kinds", async () => {
    writeFileSync(feedbackFile, "");
    truncateSync(feedbackFile, 200 * 1024 * 1024);
    const app = await build();
    const classic = await report(app, { summary: "TEST_full" });
    expect(classic.statusCode).toBe(503);
    expect(classic.json().error).toBe("feedback_full");
    const attempt = await report(app, { kind: "attempt", contract: 1, sessionId: "6f1c2a4e-8b7d-4c3f-9a21-0d5e6b7c8f90", seq: 1, phase: "register", outcome: "failed" }, "192.0.2.22");
    expect(attempt.statusCode).toBe(503);
    expect(attempt.json().error).toBe("feedback_full");
    rmSync(feedbackFile);
    await app.close();
  });
});
