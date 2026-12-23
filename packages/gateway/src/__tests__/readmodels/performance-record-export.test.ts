import { createHash } from "node:crypto";
import { canonicalize } from "@pcc/spec";
import { describe, expect, it } from "vitest";
import {
  projectPerformanceRecords,
  type Candidate,
  type Grant,
  type PerformanceRecordExportInput,
  type ExportResult,
  type PerformanceRecord,
} from "../../readmodels/performance-record-export.js";

const DECIDED_AT = "2026-06-01T09:00:00.000Z";
const NOW_ISO = "2026-06-15T12:00:00.000Z";
const NOW = Date.parse(NOW_ISO);
const RETAIN_UNTIL = "2026-07-01T00:00:00.000Z";
const SUBJECT = { kernelId: "kernel-subject", operatorId: "operator-subject" };

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    recordId: "record-1",
    jobId: "job-1",
    stepId: "step-1",
    performedBy: { ...SUBJECT },
    issuer: "issuer-1",
    authentication: "verified",
    claim: { capabilityId: "capability-1", outcome: "completed" },
    requiredTier: null,
    evidenceTier: 2,
    decidedAt: DECIDED_AT,
    disputeStatus: "not_checked",
    bundleHash: "sha256:bundle-1",
    eventHashes: ["sha256:event-1"],
    ...overrides,
  };
}

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    recordId: "record-1",
    purposes: ["portable_history"],
    disclosure: "digests",
    retainUntil: RETAIN_UNTIL,
    ...overrides,
  };
}

function input(overrides: Partial<PerformanceRecordExportInput> = {}): PerformanceRecordExportInput {
  return {
    subject: { ...SUBJECT },
    request: { purpose: "portable_history" },
    candidates: [candidate()],
    grants: [grant()],
    now: NOW,
    ...overrides,
  };
}

function record(overrides: Partial<PerformanceRecord> = {}): PerformanceRecord {
  return {
    recordId: "record-1",
    jobId: "job-1",
    stepId: "step-1",
    subject: { kernelId: "kernel-subject" },
    responsibleRole: { operator: "operator-subject" },
    issuer: "issuer-1",
    claim: { capabilityId: "capability-1", outcome: "completed" },
    requiredTier: null,
    evidenceTier: 2,
    decidedAt: DECIDED_AT,
    disputeStatus: "not_checked",
    correction: "none_recorded",
    bundleHash: "sha256:bundle-1",
    eventHashes: ["sha256:event-1"],
    ...overrides,
  };
}

function summary(value: PerformanceRecord): PerformanceRecord {
  const { bundleHash: _bundleHash, eventHashes: _eventHashes, ...fields } = value;
  return fields;
}

function expectedResult(
  records: PerformanceRecord[],
  coverage: Partial<ExportResult["coverage"]> = {},
): ExportResult {
  const body: Omit<ExportResult, "bodyDigest"> = {
    records,
    coverage: {
      purpose: "portable_history",
      from: null,
      to: null,
      candidates: records.length,
      included: records.length,
      withheld: {},
      ...coverage,
    },
  };
  return {
    ...body,
    bodyDigest: `sha256:${createHash("sha256").update(canonicalize(body)).digest("hex")}`,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function allKeys(value: unknown): string[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(allKeys);
  return Object.entries(value).flatMap(([key, child]) => [key, ...allKeys(child)]);
}

describe("projectPerformanceRecords", () => {
  it("T1 exports the exact authorized history and coverage with disclosed digests", () => {
    const second = candidate({
      recordId: "record-2",
      jobId: "job-2",
      stepId: "step-2",
      issuer: "issuer-2",
      claim: { capabilityId: "capability-2", outcome: "completed" },
      requiredTier: 3,
      evidenceTier: 3,
      decidedAt: "2026-06-02T10:00:00.000Z",
      disputeStatus: "none",
      bundleHash: "sha256:bundle-2",
      eventHashes: ["sha256:event-2a", "sha256:event-2b"],
    });
    const actual = projectPerformanceRecords(input({
      candidates: [candidate(), second],
      grants: [grant(), grant({ recordId: "record-2" })],
    }));
    expect(actual).toEqual(expectedResult([
      record(),
      record({
        recordId: "record-2",
        jobId: "job-2",
        stepId: "step-2",
        issuer: "issuer-2",
        claim: { capabilityId: "capability-2", outcome: "completed" },
        requiredTier: 3,
        evidenceTier: 3,
        decidedAt: "2026-06-02T10:00:00.000Z",
        disputeStatus: "none",
        bundleHash: "sha256:bundle-2",
        eventHashes: ["sha256:event-2a", "sha256:event-2b"],
      }),
    ], { candidates: 2, included: 2, withheld: {} }));
  });

  it("T2 preserves a pending dispute and an unattributed responsible operator", () => {
    const actual = projectPerformanceRecords(input({
      candidates: [candidate({
        performedBy: { kernelId: "kernel-subject", operatorId: null },
        disputeStatus: "pending",
        payload: { operatorId: "operator-other" },
      })],
    }));
    expect(actual).toEqual(expectedResult([
      record({ responsibleRole: { operator: "unattributed" }, disputeStatus: "pending" }),
    ]));
    expect(JSON.stringify(actual).includes("operator-subject")).toBe(false);
    expect(JSON.stringify(actual).includes("operator-other")).toBe(false);
  });

  it("T3 never infers training permission from a verification grant", () => {
    const trainingInput = input({
      request: { purpose: "training" },
      grants: [grant({ purposes: ["verification"] })],
    });
    expect(projectPerformanceRecords(trainingInput)).toEqual(expectedResult([], {
      purpose: "training",
      candidates: 1,
      included: 0,
      withheld: { purpose_not_granted: 1 },
    }));
    expect(projectPerformanceRecords({
      ...trainingInput,
      request: { purpose: "verification" },
    })).toEqual(expectedResult([record()], { purpose: "verification" }));
  });

  it("T4 excludes raw payloads from both disclosure levels and omits summary digests", () => {
    for (const disclosure of ["summary", "digests"] as const) {
      const actual = projectPerformanceRecords(input({
        candidates: [candidate({ payload: { raw: "RAW-SECRET-MARKER" } })],
        grants: [grant({ disclosure })],
      }));
      expect(actual).toEqual(expectedResult([
        disclosure === "digests" ? record() : summary(record()),
      ]));
      expect(JSON.stringify(actual).includes("RAW-SECRET-MARKER")).toBe(false);
      if (disclosure === "summary") {
        expect(allKeys(actual).filter((key) => key === "bundleHash" || key === "eventHashes")).toEqual([]);
      }
    }
  });

  it("T5 keeps failed outcomes without adding scores, ratings, ratios or rates", () => {
    const actual = projectPerformanceRecords(input({
      candidates: [candidate({ claim: { capabilityId: "capability-1", outcome: "failed" } })],
    }));
    expect(actual).toEqual(expectedResult([
      record({ claim: { capabilityId: "capability-1", outcome: "failed" } }),
    ]));
    expect(allKeys(JSON.parse(JSON.stringify(actual))).filter((key) => /score|rating|ratio|rate/i.test(key))).toEqual([]);
  });

  it("T6 withholds another host even when its operator matches the subject", () => {
    expect(projectPerformanceRecords(input({
      candidates: [candidate({
        performedBy: { kernelId: "kernel-other", operatorId: "operator-subject" },
      })],
    }))).toEqual(expectedResult([], {
      candidates: 1,
      included: 0,
      withheld: { other_host: 1 },
    }));
  });

  it("T7 withholds placeholder and unverified authentication", () => {
    expect(projectPerformanceRecords(input({
      candidates: [
        candidate({ authentication: "placeholder" }),
        candidate({ recordId: "record-2", authentication: "unverified" }),
      ],
      grants: [grant(), grant({ recordId: "record-2" })],
    }))).toEqual(expectedResult([], {
      candidates: 2,
      included: 0,
      withheld: { unauthenticated: 2 },
    }));
  });

  it("T8 checks expiry, revocation at now, missing grants and future revocation exactly", () => {
    expect(projectPerformanceRecords(input({
      candidates: [
        candidate(),
        candidate({ recordId: "record-2" }),
        candidate({ recordId: "record-3" }),
        candidate({ recordId: "record-4" }),
      ],
      grants: [
        grant({ retainUntil: "2026-06-15T11:59:59.999Z" }),
        grant({ recordId: "record-2", revokedAt: NOW_ISO }),
        grant({ recordId: "record-4", revokedAt: "2026-06-15T12:00:00.001Z" }),
      ],
    }))).toEqual(expectedResult([record({ recordId: "record-4" })], {
      candidates: 4,
      included: 1,
      withheld: { expired: 1, revoked: 1, no_grant: 1 },
    }));
  });

  it("T9 marks correction chains with superseded taking precedence for a middle record", () => {
    expect(projectPerformanceRecords(input({
      candidates: [
        candidate({ recordId: "record-a" }),
        candidate({ recordId: "record-b", supersedes: "record-a" }),
        candidate({ recordId: "record-c", supersedes: "record-b" }),
      ],
      grants: [
        grant({ recordId: "record-a" }),
        grant({ recordId: "record-b" }),
        grant({ recordId: "record-c" }),
      ],
    }))).toEqual(expectedResult([
      record({ recordId: "record-a", correction: "superseded" }),
      record({ recordId: "record-b", correction: "superseded" }),
      record({ recordId: "record-c", correction: "replaces_earlier" }),
    ]));
  });

  it("T10 refuses an unknown purpose without returning records", () => {
    expect(projectPerformanceRecords(input({ request: { purpose: "resale" } }))).toEqual({
      refused: "unknown_purpose",
    });
  });

  it("T11 is deterministic for shuffled frozen candidates without changing any input", () => {
    const frozenInput = deepFreeze(input({
      candidates: [
        candidate({ recordId: "record-c", decidedAt: "2026-06-02T09:00:00.000Z" }),
        candidate({ recordId: "record-b", payload: { nested: ["raw-marker"] } }),
        candidate({ recordId: "record-a" }),
      ],
      grants: [
        grant({ recordId: "record-b" }),
        grant({ recordId: "record-c" }),
        grant({ recordId: "record-a" }),
      ],
    }));
    const before = structuredClone(frozenInput);
    const shuffledInput = deepFreeze({
      ...frozenInput,
      candidates: [frozenInput.candidates[2]!, frozenInput.candidates[0]!, frozenInput.candidates[1]!],
      grants: [...frozenInput.grants].reverse(),
    });
    const actual = projectPerformanceRecords(frozenInput);
    const shuffled = projectPerformanceRecords(shuffledInput);
    const expected = expectedResult([
      record({ recordId: "record-a" }),
      record({ recordId: "record-b" }),
      record({ recordId: "record-c", decidedAt: "2026-06-02T09:00:00.000Z" }),
    ]);
    expect(actual).toEqual(expected);
    expect(shuffled).toEqual(expected);
    expect(shuffled).toEqual(actual);
    expect(frozenInput).toEqual(before);
    expect(Object.isFrozen(frozenInput.candidates)).toBe(true);
    expect(Object.isFrozen(frozenInput.candidates[0]!.eventHashes)).toBe(true);
  });

  it("T12 drops rows outside the inclusive time window before counting", () => {
    const from = DECIDED_AT;
    const to = "2026-06-02T09:00:00.000Z";
    expect(projectPerformanceRecords(input({
      request: { purpose: "portable_history", from, to },
      candidates: [
        candidate({ recordId: "record-before", decidedAt: "2026-06-01T08:59:59.999Z", authentication: "unverified" }),
        candidate(),
        candidate({ recordId: "record-to", decidedAt: to }),
        candidate({ recordId: "record-after", decidedAt: "2026-06-02T09:00:00.001Z", authentication: "placeholder" }),
      ],
      grants: [grant(), grant({ recordId: "record-to" })],
    }))).toEqual(expectedResult([
      record(),
      record({ recordId: "record-to", decidedAt: to }),
    ], { from, to, candidates: 2, included: 2, withheld: {} }));
  });

  it("returns an empty export for empty history", () => {
    expect(projectPerformanceRecords(input({ candidates: [], grants: [] }))).toEqual(expectedResult([], {
      candidates: 0,
      included: 0,
      withheld: {},
    }));
  });

  it("reports exactly the first applicable withholding reason", () => {
    expect(projectPerformanceRecords(input({
      candidates: [
        candidate({
          recordId: "record-host",
          performedBy: { kernelId: "kernel-other", operatorId: null },
          authentication: "unverified",
        }),
        candidate({ recordId: "record-auth", authentication: "placeholder" }),
        candidate({ recordId: "record-missing" }),
        candidate({ recordId: "record-purpose" }),
        candidate({ recordId: "record-expired" }),
        candidate({ recordId: "record-revoked" }),
      ],
      grants: [
        grant({ recordId: "record-purpose", purposes: ["verification"], retainUntil: NOW_ISO, revokedAt: NOW_ISO }),
        grant({ recordId: "record-expired", retainUntil: NOW_ISO, revokedAt: NOW_ISO }),
        grant({ recordId: "record-revoked", revokedAt: NOW_ISO }),
      ],
    }))).toEqual(expectedResult([], {
      candidates: 6,
      included: 0,
      withheld: {
        other_host: 1,
        unauthenticated: 1,
        no_grant: 1,
        purpose_not_granted: 1,
        expired: 1,
        revoked: 1,
      },
    }));
  });

  it("includes only with a single grant that survives every permission check", () => {
    const grants = [
      grant({ purposes: ["training"], disclosure: "digests" }),
      grant({ retainUntil: NOW_ISO, disclosure: "digests" }),
      grant({ revokedAt: NOW_ISO, disclosure: "digests" }),
      grant({ disclosure: "summary" }),
    ];
    const actual = projectPerformanceRecords(input({ grants }));
    expect(actual).toEqual(expectedResult([summary(record())]));
    expect(projectPerformanceRecords(input({ grants: [...grants].reverse() }))).toEqual(actual);
    expect(projectPerformanceRecords(input({ grants: grants.slice(0, 3) }))).toEqual(expectedResult([], {
      candidates: 1,
      included: 0,
      withheld: { revoked: 1 },
    }));
    expect(projectPerformanceRecords(input({ grants: [...grants, grant()] }))).toEqual(expectedResult([record()]));
  });

  it("uses withheld in-window corrections and ignores corrections outside the window", () => {
    const from = DECIDED_AT;
    const to = "2026-06-02T09:00:00.000Z";
    const original = candidate();
    const correction = candidate({
      recordId: "record-correction",
      supersedes: "record-1",
      decidedAt: to,
      authentication: "unverified",
    });
    expect(projectPerformanceRecords(input({
      request: { purpose: "portable_history", from, to },
      candidates: [original, correction],
    }))).toEqual(expectedResult([record({ correction: "superseded" })], {
      from,
      to,
      candidates: 2,
      included: 1,
      withheld: { unauthenticated: 1 },
    }));
    expect(projectPerformanceRecords(input({
      request: { purpose: "portable_history", from, to },
      candidates: [original, { ...correction, decidedAt: "2026-06-02T09:00:00.001Z" }],
    }))).toEqual(expectedResult([record()], { from, to, candidates: 1, included: 1, withheld: {} }));
  });

  it("compares ISO instants and uses a code-unit record ID tie-break", () => {
    const from = "2026-06-01T08:00:00.000Z";
    const to = "2026-06-01T10:00:00.000Z";
    expect(projectPerformanceRecords(input({
      request: { purpose: "portable_history", from, to },
      candidates: [
        candidate({ recordId: "record-a", decidedAt: "2026-06-01T10:00:00.000Z" }),
        candidate({ recordId: "record-A", decidedAt: "2026-06-01T12:00:00.000+02:00" }),
        candidate({ recordId: "record-early", decidedAt: "2026-06-01T10:00:00.000+02:00" }),
      ],
      grants: [grant({ recordId: "record-a" }), grant({ recordId: "record-A" }), grant({ recordId: "record-early" })],
    }))).toEqual(expectedResult([
      record({ recordId: "record-early", decidedAt: "2026-06-01T10:00:00.000+02:00" }),
      record({ recordId: "record-A", decidedAt: "2026-06-01T12:00:00.000+02:00" }),
      record({ recordId: "record-a", decidedAt: "2026-06-01T10:00:00.000Z" }),
    ], { from, to, candidates: 3, included: 3, withheld: {} }));
  });
});
