import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditService } from "../services/audit-service.js";
import { writeAuditHook } from "../services/write-audit-hook.js";
import { GATEWAY_LOGGER_OPTIONS } from "../services/telemetry-privacy.js";

const ADMIN_TOKEN = "waitlist-admin-token";
const EMAIL = "ann@example.com";
const CONSENT_FIELDS = ["notifyConsent", "contactConsent"] as const;
let tmpDir: string;
let waitlistFile: string;
let waitlistRoutes: typeof import("../routes/waitlist.js").waitlistRoutes;
let app: FastifyInstance;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "waitlist-consent-"));
  waitlistFile = join(tmpDir, "waitlist.jsonl");
  vi.stubEnv("PCC_DB_PATH", join(tmpDir, "pcc.sqlite"));
  ({ waitlistRoutes } = await import("../routes/waitlist.js"));
});

beforeEach(async () => {
  rmSync(waitlistFile, { force: true });
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", ADMIN_TOKEN);
  app = Fastify({ logger: false });
  app.addHook("onSend", async (_request, _reply, payload) => { await new Promise(resolve => setImmediate(resolve)); return payload; });
  await app.register(waitlistRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function signup(payload: Record<string, unknown> = { email: EMAIL }) {
  return app.inject({ method: "POST", url: "/api/waitlist", payload,
    remoteAddress: "192.0.2.10" });
}

function adminRead(token: string | undefined = ADMIN_TOKEN) {
  return app.inject({ method: "GET", url: "/api/admin/waitlist",
    headers: token ? { "x-admin-token": token } : {}, remoteAddress: "192.0.2.10" });
}

async function expectConsents(notifyConsent: boolean | null, contactConsent: boolean | null) {
  const response = await adminRead();
  expect(response.statusCode).toBe(200);
  const { total, items } = response.json();
  expect(total).toBe(1);
  expect(items).toHaveLength(1);
  expect(items[0].email).toBe(EMAIL);
  // The existing coalescer omits null values; absent consent grants no permission.
  expect({
    notifyConsent: items[0].notifyConsent ?? null,
    contactConsent: items[0].contactConsent ?? null,
  }).toEqual({ notifyConsent, contactConsent });
}

function storedRows(): Record<string, unknown>[] {
  return readFileSync(waitlistFile, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

describe("waitlist consent", () => {
  it("records null consent for an email-only signup and leaves the other row fields unchanged", async () => {
    const response = await signup();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ok", id: expect.stringMatching(/^wl-/), leadId: null,
      message: "You're on the waitlist — we'll be in touch.",
    });
    await expectConsents(null, null);
    expect(storedRows()).toEqual([{
      id: response.json().id,
      leadId: null,
      kind: "waitlist",
      email: EMAIL,
      name: null,
      company: null,
      country: null,
      role: null,
      useCase: null,
      inviteCode: null,
      referral: null,
      source: null,
      completed: null,
      notifyConsent: null,
      contactConsent: null,
      status: "new",
      createdAt: expect.any(String),
      ip: "192.0.2.10",
    }]);
  });

  it.each(CONSENT_FIELDS)("records explicit %s independently", async (field) => {
    expect((await signup({ email: EMAIL, [field]: true })).statusCode).toBe(200);
    const notifyConsent = field === "notifyConsent" ? true : null;
    const contactConsent = field === "contactConsent" ? true : null;
    await expectConsents(notifyConsent, contactConsent);
    expect(storedRows()).toEqual([expect.objectContaining({ notifyConsent, contactConsent })]);
  });

  const invalidConsents = CONSENT_FIELDS.flatMap(field =>
    ["true", 1, "yes", {}, null].map(value => ({ field, value })),
  );
  it.each(invalidConsents)("stores null for $field = $value", async ({ field, value }) => {
    expect((await signup({ email: EMAIL, [field]: value })).statusCode).toBe(200);
    await expectConsents(null, null);
    expect(storedRows()).toEqual([expect.objectContaining({ notifyConsent: null, contactConsent: null })]);
  });

  it("keeps explicit false for both permissions", async () => {
    expect((await signup({ email: EMAIL, notifyConsent: false, contactConsent: false })).statusCode).toBe(200);
    await expectConsents(false, false);
    expect(storedRows()).toEqual([expect.objectContaining({ notifyConsent: false, contactConsent: false })]);
  });

  it("does not infer consent from completion, role, an invite or referral metadata", async () => {
    expect((await signup({ email: EMAIL, completed: true, role: "operator", inviteCode: "X",
      source: "synthetic-source", referral: "synthetic-referral" })).statusCode).toBe(200);
    await expectConsents(null, null);
    expect(storedRows()).toEqual([expect.objectContaining({ notifyConsent: null, contactConsent: null })]);
  });

  it.each(CONSENT_FIELDS)("preserves omitted %s on later steps and lets explicit false replace true", async (field) => {
    const payload = { email: EMAIL, leadId: `lead-${field}` };
    const granted = field === "notifyConsent" ? [true, null] as const : [null, true] as const;
    const declined = field === "notifyConsent" ? [false, null] as const : [null, false] as const;
    expect((await signup({ ...payload, [field]: true })).statusCode).toBe(200);
    await expectConsents(...granted);
    expect((await signup({ ...payload, name: "Ann Example" })).statusCode).toBe(200);
    await expectConsents(...granted);
    expect((await signup({ ...payload, [field]: false })).statusCode).toBe(200);
    await expectConsents(...declined);
    expect(storedRows().map(row => row[field])).toEqual([true, null, false]);
  });

  it.each(["hp", "website"])("stores nothing when the %s honeypot is filled", async (field) => {
    const response = await signup({ email: EMAIL, [field]: "x", notifyConsent: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(existsSync(waitlistFile)).toBe(false);
    const admin = await adminRead();
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toEqual({ total: 0, items: [] });
  });

  it("keeps the public count reply exactly numeric with no consent data", async () => {
    expect((await signup({ email: EMAIL, notifyConsent: true })).statusCode).toBe(200);
    expect((await signup({ email: "bob@example.com", contactConsent: true })).statusCode).toBe(200);
    const response = await app.inject({ method: "GET", url: "/api/waitlist/count", remoteAddress: "192.0.2.10" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ count: 2, beta: 0 });
  });

  it("writes no request-log lines for signup or admin read and keeps count logging", async () => {
    await app.close();
    const logged: string[] = [];
    const stream = { write: (line: string) => { logged.push(line); } };
    app = Fastify({ logger: { ...GATEWAY_LOGGER_OPTIONS, stream } });
    await app.register(waitlistRoutes);
    await app.ready();
    const email = "wl-marker@example.com";
    const headers = { "user-agent": "wl-ua-marker", "x-admin-token": ADMIN_TOKEN };
    const response = await app.inject({ method: "POST", url: "/api/waitlist", payload: { email }, headers });
    expect(response.statusCode).toBe(200);
    expect(logged).toEqual([]);
    const admin = await app.inject({ method: "GET", url: "/api/admin/waitlist", headers });
    expect(admin.statusCode).toBe(200);
    expect(logged).toEqual([]);
    const count = await app.inject({ method: "GET", url: "/api/waitlist/count", headers });
    expect(count.statusCode).toBe(200);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(email);
      expect(line).not.toContain("wl-ua-marker");
    }
  });

  it("keeps the write audit method, route and status without contact or client details", async () => {
    await app.close();
    const audit = vi.spyOn(auditService, "log").mockReturnValue(true);
    app = Fastify({ logger: false });
    app.addHook("onResponse", writeAuditHook);
    await app.register(waitlistRoutes);
    await app.ready();
    const response = await app.inject({
      method: "POST", url: "/api/waitlist", payload: { email: "wl-marker@example.com" },
      headers: { "user-agent": "wl-ua-marker" }, remoteAddress: "198.51.100.77",
    });
    expect(response.statusCode).toBe(200);
    expect(audit).toHaveBeenCalledTimes(1);
    const entry = audit.mock.calls[0][0];
    expect(entry.ip).toBeUndefined();
    expect(entry.userAgent).toBeUndefined();
    expect(entry.metadata).toMatchObject({ method: "POST", url: "/api/waitlist", statusCode: 200 });
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain("wl-marker@example.com");
    expect(serialized).not.toContain("198.51.100.77");
    expect(serialized).not.toContain("wl-ua-marker");
  });

  it("refuses a bearer token without the admin token without exposing the stored email", async () => {
    expect((await signup()).statusCode).toBe(200);
    const response = await app.inject({ method: "GET", url: "/api/admin/waitlist",
      headers: { authorization: "Bearer synthetic-token" } });
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain(EMAIL);
  });

  it.each(["missing", "wrong", "unset"])("refuses admin reads with a %s token configuration without exposing email", async (mode) => {
    expect((await signup({ email: EMAIL, notifyConsent: true, contactConsent: true })).statusCode).toBe(200);
    if (mode === "unset") delete process.env.WAITLIST_ADMIN_TOKEN;
    const response = await adminRead(mode === "missing" ? "" : mode === "wrong" ? "wrong-admin-token" : ADMIN_TOKEN);
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("forbidden");
    expect(response.body).not.toContain(EMAIL);
    expect(response.body).not.toContain("email");
  });
});
