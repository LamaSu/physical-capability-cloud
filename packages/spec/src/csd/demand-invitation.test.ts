import { describe, expect, it, vi } from "vitest";
import {
  InvitationGrantSchema,
  RedactedNoticeSchema,
  ReplySchema,
  SubmittedRequestSchema,
  VisitSchema,
  acceptReply,
  canReadRequest,
  introductionsFor,
  openDemandSummary,
  redactedNotice,
  type InvitationGrant,
  type RecipientContext,
  type Reply,
  type SubmittedRequest,
} from "./demand-invitation.js";

const NOW = "2026-01-01T12:00:00.000Z";
const LATER = "2026-01-02T12:00:00.000Z";
const EARLIER = "2026-01-01T11:00:00.000Z";
const request = (overrides: Partial<SubmittedRequest> = {}): SubmittedRequest => ({
  requestId: "r1", revision: 1, principal: "buyer", capability: "cnc",
  serviceAreas: ["area-a"],
  timeWindow: { start: "2026-01-03T12:00:00.000Z", end: "2026-01-04T12:00:00.000Z" },
  visibility: "private", expiresAt: LATER, state: "open", ...overrides,
});
const grant = (overrides: Partial<InvitationGrant> = {}): InvitationGrant => ({
  grantId: "g1", requestId: "r1", requestRevision: 1, recipients: ["a"],
  allowedFields: ["capability", "serviceAreas"], purpose: "prepare a quote",
  contactMethod: "reply", expiresAt: LATER, ...overrides,
});
const reply = (overrides: Partial<Reply> = {}): Reply => ({
  grantId: "g1", requestId: "r1", requestRevision: 1, responder: "a",
  body: "We can quote this work.", at: NOW, ...overrides,
});
const read = (submitted = request(), invitation = grant(), recipient = "a", now = NOW) =>
  canReadRequest({ request: submitted, grant: invitation, recipient, now });
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("revision-bound demand invitations", () => {
  it("three invitations for one request count as one open request", () => {
    const invitations = ["a", "b", "c"].map((recipient) =>
      grant({ grantId: `g-${recipient}`, recipients: [recipient] }));
    expect(openDemandSummary([request()], invitations, NOW))
      .toEqual({ asOf: NOW, openRequests: 1, invitations: 3 });
  });

  it("revising the request revokes grants bound to the old revision", () => {
    const revised = request({ revision: 2 });
    expect(read(revised)).toEqual({ allowed: false, reason: "revision-mismatch" });
    expect(acceptReply(reply(), { request: revised, grant: grant() }))
      .toEqual({ accepted: false, reason: "revision-mismatch" });
    const renewed = grant({ grantId: "g2", requestRevision: 2 });
    expect(read(revised, renewed)).toMatchObject({ allowed: true });
    expect(acceptReply(reply({ grantId: "g2", requestRevision: 2 }), { request: revised, grant: renewed }))
      .toMatchObject({ accepted: true, access: { grantId: "g2", at: NOW } });
    expect(redactedNotice(revised, grant(), NOW, { recipient: "a" })).toBeUndefined();
  });

  it("withdrawing the request or the grant blocks further reads and replies", () => {
    const withdrawn = request({ state: "withdrawn" });
    expect(read(withdrawn)).toEqual({ allowed: false, reason: "request-not-open" });
    expect(acceptReply(reply(), { request: withdrawn, grant: grant() }))
      .toEqual({ accepted: false, reason: "request-not-open" });
    for (const withdrawnAt of [EARLIER, NOW]) {
      const revoked = grant({ withdrawnAt });
      expect(read(request(), revoked)).toEqual({ allowed: false, reason: "grant-withdrawn" });
      expect(acceptReply(reply(), { request: request(), grant: revoked }))
        .toEqual({ accepted: false, reason: "grant-withdrawn" });
      expect(redactedNotice(request(), revoked, NOW, { recipient: "a" })).toBeUndefined();
    }
  });

  it("eligibility is rechecked on every read", () => {
    const invitation = grant({ recipients: [], eligibleClass: "qualified-shops" });
    const isEligible = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const context = { request: request(), grant: invitation, recipient: "a", isEligible, now: NOW };
    expect(canReadRequest(context)).toMatchObject({ allowed: true });
    expect(canReadRequest(context)).toEqual({ allowed: false, reason: "not-eligible" });
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect(isEligible).toHaveBeenNthCalledWith(1, "a", "qualified-shops");
    expect(isEligible).toHaveBeenNthCalledWith(2, "a", "qualified-shops");
    expect(canReadRequest({ ...context, recipient: "d", isEligible: () => false }))
      .toEqual({ allowed: false, reason: "not-eligible" });
  });

  it("expired and fulfilled requests leave open demand", () => {
    expect(openDemandSummary([
      request(), request({ requestId: "fulfilled", state: "fulfilled" }),
      request({ requestId: "expired", expiresAt: EARLIER }),
    ], [], NOW)).toEqual({ asOf: NOW, openRequests: 1, invitations: 0 });
    expect(openDemandSummary([request(), request({ revision: 2 })], [], NOW).openRequests).toBe(1);
    expect(openDemandSummary([request({ serviceAreas: ["area-a", "area-overlapping-a"] })], [], NOW)
      .openRequests).toBe(1);
  });

  it("a visit yields no request and no introduction", () => {
    const visit = VisitSchema.parse({ kind: "visit", at: NOW, query: "cnc near me" });
    expect(introductionsFor(visit)).toEqual([]);
    expect(openDemandSummary([visit], [], NOW)).toEqual({ asOf: NOW, openRequests: 0, invitations: 0 });
    expect(openDemandSummary([visit, request()], [], NOW).openRequests).toBe(1);
    expect(SubmittedRequestSchema.safeParse(visit).success).toBe(false);
  });

  it("a stated budget leaves the request open, with no funded state", () => {
    const submitted = request({ budget: { amountMinor: 50000, currency: "USD", basis: "ceiling" } });
    expect(SubmittedRequestSchema.parse(submitted).state).toBe("open");
    expect(openDemandSummary([submitted], [], NOW).openRequests).toBe(1);
    expect(read(submitted, grant(), "d")).toEqual({ allowed: false, reason: "not-eligible" });
    expect(redactedNotice(submitted, grant(), NOW, { recipient: "a" }))
      .toEqual({ capability: "cnc", serviceAreas: ["area-a"] });
    expect(redactedNotice(submitted, grant({ allowedFields: ["budget"] }), NOW, { recipient: "a" }))
      .toEqual({ budget: submitted.budget });
    expect(acceptReply(reply(), { request: submitted, grant: grant() }).accepted).toBe(true);
    expect(submitted.state).toBe("open");
    expect(SubmittedRequestSchema.safeParse({ ...submitted, state: "funded" }).success).toBe(false);
    expect(SubmittedRequestSchema.safeParse({ ...submitted, funded: true }).success).toBe(false);
  });

  it("redacted notice carries only allowed fields", () => {
    const submitted = request({ budget: { amountMinor: 100, currency: "USD", basis: "estimate" } });
    const invitation = grant({ allowedFields: ["capability", "timeWindow"] });
    const notice = redactedNotice(submitted, invitation, NOW, { recipient: "a" });
    expect(notice).toEqual({ capability: "cnc", timeWindow: submitted.timeWindow });
    expect(Object.keys(notice ?? {})).toEqual(["capability", "timeWindow"]);
    expect(notice).not.toHaveProperty("principal");
    expect(notice).not.toHaveProperty("budget");
    expect(notice).not.toHaveProperty("grantId");
    expect(redactedNotice(submitted, grant({ allowedFields: ["principal"] }), NOW, { recipient: "a" }))
      .toEqual({ principal: "buyer" });
    const access = read(submitted, invitation);
    expect(access).toEqual({
      allowed: true, fields: notice,
      access: { recipient: "a", grantId: "g1", fields: ["capability", "timeWindow"], at: NOW },
    });
    expect(RedactedNoticeSchema.safeParse(notice).success).toBe(true);
  });

  it("grant expiry denies with grant-expired", () => {
    for (const expiresAt of [EARLIER, NOW]) {
      const invitation = grant({ expiresAt });
      expect(read(request(), invitation)).toEqual({ allowed: false, reason: "grant-expired" });
      expect(acceptReply(reply(), { request: request(), grant: invitation }))
        .toEqual({ accepted: false, reason: "grant-expired" });
      expect(redactedNotice(request(), invitation, NOW, { recipient: "a" })).toBeUndefined();
    }
  });

  it("request expiry denies with request-expired", () => {
    for (const expiresAt of [EARLIER, NOW]) {
      const submitted = request({ expiresAt });
      expect(read(submitted)).toEqual({ allowed: false, reason: "request-expired" });
      expect(acceptReply(reply(), { request: submitted, grant: grant() }))
        .toEqual({ accepted: false, reason: "request-expired" });
      expect(redactedNotice(submitted, grant(), NOW, { recipient: "a" })).toBeUndefined();
      expect(openDemandSummary([submitted], [], NOW).openRequests).toBe(0);
    }
  });

  it("defaults visibility to private and never derives access from visibility", () => {
    const { visibility: _visibility, ...withoutVisibility } = request();
    expect(SubmittedRequestSchema.parse(withoutVisibility).visibility).toBe("private");
    for (const visibility of ["private", "restricted", "public"] as const) {
      expect(read(request({ visibility }), grant(), "d"))
        .toEqual({ allowed: false, reason: "not-eligible" });
    }
  });

  it("keeps all record schemas strict, including nested request fields", () => {
    const submitted = request({ budget: { amountMinor: 0, currency: "USD", basis: "estimate" } });
    for (const [schema, record] of [
      [SubmittedRequestSchema, submitted], [VisitSchema, { kind: "visit", at: NOW, query: "cnc" }],
      [InvitationGrantSchema, grant()], [ReplySchema, reply()], [RedactedNoticeSchema, { capability: "cnc" }],
    ] as const) {
      expect(schema.safeParse(record).success).toBe(true);
      expect(schema.safeParse({ ...record, funded: true }).success).toBe(false);
    }
    expect(SubmittedRequestSchema.safeParse({
      ...submitted, timeWindow: { ...submitted.timeWindow, timezone: "UTC" },
    }).success).toBe(false);
    expect(SubmittedRequestSchema.safeParse({
      ...submitted, budget: { ...submitted.budget, spendAuthorized: true },
    }).success).toBe(false);
  });

  it("validates positive safe revisions and nonnegative safe budget amounts", () => {
    for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expect(SubmittedRequestSchema.safeParse(request({ revision })).success).toBe(false);
      expect(InvitationGrantSchema.safeParse(grant({ requestRevision: revision })).success).toBe(false);
      expect(ReplySchema.safeParse(reply({ requestRevision: revision })).success).toBe(false);
    }
    for (const amountMinor of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
      expect(SubmittedRequestSchema.safeParse(request({ budget: { amountMinor, currency: "USD", basis: "ceiling" } }))
        .success).toBe(false);
    }
    for (const amountMinor of [0, Number.MAX_SAFE_INTEGER]) {
      expect(SubmittedRequestSchema.safeParse(request({ budget: { amountMinor, currency: "USD", basis: "ceiling" } }))
        .success).toBe(true);
    }
    expect(SubmittedRequestSchema.safeParse({ ...request(), serviceAreas: [] }).success).toBe(false);
    expect(SubmittedRequestSchema.safeParse(request({ serviceAreas: [""] })).success).toBe(false);
    expect(SubmittedRequestSchema.safeParse(request({ requestId: "" })).success).toBe(false);
  });

  it("requires ISO timestamp offsets and compares timestamps as instants", () => {
    const offset = "2026-01-01T04:00:00.000-08:00";
    expect(read(request(), grant(), "a", offset)).toMatchObject({ allowed: true, access: { at: offset } });
    expect(read(request({ expiresAt: offset }))).toEqual({ allowed: false, reason: "request-expired" });
    for (const at of ["2026-01-01T12:00:00", "not-a-date", "2026-13-01T12:00:00Z"]) {
      expect(SubmittedRequestSchema.safeParse(request({ expiresAt: at })).success).toBe(false);
      expect(InvitationGrantSchema.safeParse(grant({ expiresAt: at })).success).toBe(false);
      expect(ReplySchema.safeParse(reply({ at })).success).toBe(false);
      expect(VisitSchema.safeParse({ kind: "visit", at, query: "cnc" }).success).toBe(false);
      expect(() => read(request(), grant(), "a", at)).toThrow();
    }
    const window = request().timeWindow;
    expect(SubmittedRequestSchema.safeParse(request({ timeWindow: { start: window.end, end: window.start } }))
      .success).toBe(false);
    expect(SubmittedRequestSchema.safeParse(request({ timeWindow: { start: NOW, end: NOW } })).success).toBe(false);
  });

  it("requires a grant audience and limits allowed fields to request field names", () => {
    expect(InvitationGrantSchema.safeParse(grant({ recipients: [], eligibleClass: undefined })).success).toBe(false);
    expect(InvitationGrantSchema.safeParse(grant({ recipients: undefined, eligibleClass: "qualified" })).success).toBe(true);
    expect(InvitationGrantSchema.safeParse(grant({ recipients: [""] })).success).toBe(false);
    expect(InvitationGrantSchema.safeParse(grant({ allowedFields: ["capability", "capability"] })).success).toBe(false);
    expect(InvitationGrantSchema.safeParse({ ...grant(), allowedFields: ["contactMethod"] }).success).toBe(false);
  });

  it("treats unknown eligibility as denial", () => {
    const invitation = grant({ recipients: [], eligibleClass: "qualified" });
    expect(read(request(), invitation)).toEqual({ allowed: false, reason: "not-eligible" });
    for (const eligible of [undefined, null, false, 0, 1, "true", {}, []]) {
      expect(canReadRequest({ request: request(), grant: invitation, recipient: "a", now: NOW, isEligible: () => eligible }))
        .toEqual({ allowed: false, reason: "not-eligible" });
    }
  });

  it("denies class eligibility failures without disclosing fields", () => {
    const invitation = grant({ recipients: [], eligibleClass: "qualified" });
    const isEligible = vi.fn(() => { throw new Error("eligibility unavailable"); });
    expect(canReadRequest({ request: request(), grant: invitation, recipient: "a", now: NOW, isEligible }))
      .toEqual({ allowed: false, reason: "not-eligible" });
    expect(redactedNotice(request(), invitation, NOW, { recipient: "a", isEligible })).toBeUndefined();
    expect(acceptReply(reply(), { request: request(), grant: invitation, isEligible }))
      .toEqual({ accepted: false, reason: "not-eligible" });
    expect(isEligible).toHaveBeenCalledTimes(3);
  });

  it("authorizes a named recipient even if its optional class check is unknown", () => {
    const isEligible = vi.fn(() => undefined);
    expect(canReadRequest({ request: request(), grant: grant({ eligibleClass: "qualified" }), recipient: "a", now: NOW, isEligible }))
      .toMatchObject({ allowed: true });
    expect(isEligible).toHaveBeenCalledWith("a", "qualified");
  });

  it("allows an empty projection without leaking optional or defaulted fields", () => {
    expect(read(request(), grant({ allowedFields: [] }))).toEqual({
      allowed: true, fields: {}, access: { recipient: "a", grantId: "g1", fields: [], at: NOW },
    });
    expect(redactedNotice(request(), grant({ allowedFields: ["budget"] }), NOW, { recipient: "a" })).toEqual({});
    expect(redactedNotice(request(), grant({ allowedFields: [] }), NOW, { recipient: "a" })).toEqual({});
  });

  it("requires a recipient context for every redacted notice", () => {
    expect(redactedNotice(request(), grant(), NOW)).toBeUndefined();
    expect(redactedNotice(request(), grant(), NOW, { recipient: "d" })).toBeUndefined();
    const invitation = grant({ recipients: [], eligibleClass: "qualified" });
    const isEligible = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(redactedNotice(request(), invitation, NOW, { recipient: "a", isEligible }))
      .toEqual({ capability: "cnc", serviceAreas: ["area-a"] });
    expect(redactedNotice(request(), invitation, NOW, { recipient: "a", isEligible })).toBeUndefined();
    expect(isEligible).toHaveBeenCalledTimes(2);
  });

  it("does not let extra recipient context override authoritative request, grant, or time", () => {
    const spoofed = {
      recipient: "a", request: request(), grant: grant(), now: EARLIER,
    } as RecipientContext;
    expect(redactedNotice(request({ state: "withdrawn" }), grant(), NOW, spoofed)).toBeUndefined();
    expect(redactedNotice(request({ expiresAt: NOW }), grant(), NOW, spoofed)).toBeUndefined();
    expect(redactedNotice(request(), grant({ requestRevision: 2 }), NOW, spoofed)).toBeUndefined();
  });

  it("requires both grant request identity and revision to match", () => {
    expect(read(request(), grant({ requestId: "r2" })))
      .toEqual({ allowed: false, reason: "revision-mismatch" });
    expect(read(request(), grant({ requestRevision: 2 })))
      .toEqual({ allowed: false, reason: "revision-mismatch" });
  });

  it("accepts replies using the responder and the reply timestamp", () => {
    const invitation = grant({ recipients: [], eligibleClass: "qualified" });
    const isEligible = vi.fn((recipient, eligibleClass) => recipient === "b" && eligibleClass === "qualified");
    const response = reply({ responder: "b", at: EARLIER });
    expect(acceptReply(response, { request: request(), grant: invitation, isEligible })).toEqual({
      accepted: true, reply: response,
      access: { recipient: "b", grantId: "g1", fields: ["capability", "serviceAreas"], at: EARLIER },
    });
    expect(isEligible).toHaveBeenCalledWith("b", "qualified");
    expect(acceptReply(reply({ responder: "d" }), { request: request(), grant: grant() }))
      .toEqual({ accepted: false, reason: "not-eligible" });
  });

  it("rejects replies bound to a different request or grant", () => {
    expect(acceptReply(reply({ requestId: "r2" }), { request: request(), grant: grant() }))
      .toEqual({ accepted: false, reason: "revision-mismatch" });
    expect(acceptReply(reply({ grantId: "g2" }), { request: request(), grant: grant() }))
      .toEqual({ accepted: false, reason: "grant-mismatch" });
    expect(acceptReply(reply(), { request: request(), grant: grant({ requestRevision: 2 }) }))
      .toEqual({ accepted: false, reason: "revision-mismatch" });
  });

  it("rechecks expiry, withdrawal, state, and eligibility for every reply", () => {
    const invitation = grant({ recipients: [], eligibleClass: "qualified" });
    const isEligible = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const context = { request: request(), grant: invitation, isEligible };
    expect(acceptReply(reply(), context).accepted).toBe(true);
    expect(acceptReply(reply(), context)).toEqual({ accepted: false, reason: "not-eligible" });
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect(acceptReply(reply({ at: LATER }), { request: request(), grant: grant() }))
      .toEqual({ accepted: false, reason: "request-expired" });
    expect(acceptReply(reply(), { request: request({ state: "fulfilled" }), grant: grant() }))
      .toEqual({ accepted: false, reason: "request-not-open" });
  });

  it("allows reads before a future withdrawal and rejects them at withdrawal", () => {
    const invitation = grant({ withdrawnAt: "2026-01-01T13:00:00.000Z" });
    expect(read(request(), invitation)).toMatchObject({ allowed: true });
    expect(acceptReply(reply(), { request: request(), grant: invitation }).accepted).toBe(true);
    expect(read(request(), invitation, "a", invitation.withdrawnAt))
      .toEqual({ allowed: false, reason: "grant-withdrawn" });
  });

  it("selects the latest revision before filtering regardless of input order", () => {
    const older = request();
    for (const state of ["withdrawn", "fulfilled"] as const) {
      const newer = request({ revision: 2, state });
      expect(openDemandSummary([older, newer], [], NOW).openRequests).toBe(0);
      expect(openDemandSummary([newer, older], [], NOW).openRequests).toBe(0);
    }
    const expired = request({ revision: 2, expiresAt: EARLIER });
    expect(openDemandSummary([expired, older], [], NOW).openRequests).toBe(0);
    expect(openDemandSummary([request({ state: "withdrawn" }), request({ revision: 2 })], [], NOW)
      .openRequests).toBe(1);
  });

  it("counts supplied invitations separately including historical grants", () => {
    const invitations = [grant(), grant({ grantId: "g2", withdrawnAt: NOW }), grant({ grantId: "g3", expiresAt: EARLIER })];
    expect(openDemandSummary([], invitations, NOW)).toEqual({ asOf: NOW, openRequests: 0, invitations: 3 });
    expect(openDemandSummary([request({ state: "fulfilled" })], invitations, NOW))
      .toEqual({ asOf: NOW, openRequests: 0, invitations: 3 });
  });

  it("is deterministic, uses the supplied clock, and does not mutate inputs", () => {
    const clock = vi.spyOn(Date, "now").mockImplementation(() => { throw new Error("implicit clock used"); });
    try {
      const submitted = deepFreeze(request({ budget: { amountMinor: 100, currency: "USD", basis: "estimate" } }));
      const invitation = deepFreeze(grant());
      const response = deepFreeze(reply());
      const records = deepFreeze([submitted]);
      const invitations = deepFreeze([invitation]);
      const before = structuredClone({ submitted, invitation, response, records, invitations });
      expect(read(submitted, invitation)).toEqual(read(submitted, invitation));
      expect(redactedNotice(submitted, invitation, NOW, { recipient: "a" }))
        .toEqual(read(submitted, invitation).allowed ? { capability: "cnc", serviceAreas: ["area-a"] } : undefined);
      expect(acceptReply(response, { request: submitted, grant: invitation }))
        .toEqual(acceptReply(response, { request: submitted, grant: invitation }));
      expect(openDemandSummary(records, invitations, NOW))
        .toEqual(openDemandSummary(records, invitations, NOW));
      expect({ submitted, invitation, response, records, invitations }).toEqual(before);
      expect(clock).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("returns detached nested fields and audit data", () => {
    const submitted = request({ budget: { amountMinor: 100, currency: "USD", basis: "estimate" } });
    const invitation = grant({ allowedFields: ["serviceAreas", "timeWindow", "budget"] });
    const result = read(submitted, invitation);
    expect(result.allowed).toBe(true);
    if (!result.allowed) throw new Error(result.reason);
    result.fields.serviceAreas?.push("other-area");
    if (result.fields.timeWindow) result.fields.timeWindow.start = EARLIER;
    if (result.fields.budget) result.fields.budget.amountMinor = 999;
    result.access.fields.push("principal");
    expect(submitted.serviceAreas).toEqual(["area-a"]);
    expect(submitted.timeWindow.start).toBe("2026-01-03T12:00:00.000Z");
    expect(submitted.budget?.amountMinor).toBe(100);
    expect(invitation.allowedFields).toEqual(["serviceAreas", "timeWindow", "budget"]);
    const notice = redactedNotice(submitted, invitation, NOW, { recipient: "a" });
    notice?.serviceAreas?.push("notice-area");
    expect(submitted.serviceAreas).toEqual(["area-a"]);
    const response = reply();
    const accepted = acceptReply(response, { request: submitted, grant: invitation });
    expect(accepted.accepted).toBe(true);
    if (!accepted.accepted) throw new Error(accepted.reason);
    accepted.reply.body = "Changed output";
    expect(response.body).toBe("We can quote this work.");
    expect(read(submitted, invitation)).toMatchObject({ allowed: true, fields: { serviceAreas: ["area-a"] } });
  });
});
