import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  resolveDisputeStatus,
  withDisputeStatus,
  type DisputeFacts,
} from "../../readmodels/performance-record-dispute-status.js";
import {
  projectPerformanceRecords,
  type Candidate,
} from "../../readmodels/performance-record-export.js";

const DECIDED_AT = "2026-06-01T09:00:00.000Z";
const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const RETAIN_UNTIL = "2026-07-01T00:00:00.000Z";
const SUBJECT = { kernelId: "kernel-1", operatorId: null };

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
    disputeStatus: "none",
    bundleHash: "sha256:bundle-1",
    eventHashes: ["sha256:event-1"],
    ...overrides,
  };
}

describe("performance record dispute status", () => {
  let testCount = 0;
  let assertionCount = 0;

  afterEach(() => {
    testCount += 1;
    assertionCount += expect.getState().assertionCalls;
  });

  afterAll(() => {
    console.info(`performance-record-dispute-status: ${testCount} tests, ${assertionCount} assertions`);
  });

  it.each<[DisputeFacts | undefined, Candidate["disputeStatus"]]>([
    [undefined, "not_checked"],
    [{ ok: false }, "not_checked"],
    [{ ok: true, statuses: [] }, "none"],
    [{ ok: true, statuses: ["filed"] }, "pending"],
    [{ ok: true, statuses: [" Under_Review "] }, "pending"],
    [{ ok: true, statuses: ["resolved_for_challenger"] }, "upheld"],
    [{ ok: true, statuses: ["resolved_for_operator"] }, "rejected"],
    [{ ok: true, statuses: ["dismissed", "resolved_for_operator"] }, "rejected"],
    [{ ok: true, statuses: ["filed", "resolved_for_challenger"] }, "upheld"],
    [{ ok: true, statuses: ["dismissed", "filed"] }, "pending"],
    [{ ok: true, statuses: ["settled"] }, "not_checked"],
    [{ ok: true, statuses: ["filed", ""] }, "not_checked"],
    [{ ok: true, statuses: ["resolved_for_challenger", "mystery"] }, "not_checked"],
  ])("resolves %j to %s", (facts, expected) => {
    expect(resolveDisputeStatus(facts)).toBe(expected);
  });

  it("replaces only disputeStatus on new objects in input order despite a failed read", () => {
    const candidates: readonly Candidate[] = [
      candidate({ payload: { nested: ["payload-1"] } }),
      candidate({ recordId: "record-2", disputeStatus: "rejected", supersedes: "record-0" }),
      candidate({ recordId: "record-3", disputeStatus: "upheld" }),
    ];
    const before = structuredClone(candidates);
    const actual = withDisputeStatus(candidates, (value) => {
      if (value.recordId === "record-1") return { ok: true, statuses: ["filed"] };
      if (value.recordId === "record-2") throw new Error("Synthetic dispute read failure");
      return undefined;
    });
    const statuses = ["pending", "not_checked", "not_checked"] as const;

    expect(actual.map((value) => value.disputeStatus)).toEqual(statuses);
    expect(candidates).toEqual(before);
    expect(actual).toEqual(candidates.map((value, index) => ({
      ...value,
      disputeStatus: statuses[index],
    })));
    for (const [index, value] of actual.entries()) {
      expect(value).not.toBe(candidates[index]);
    }
  });

  it("projects a pending summary with unattributed operator only for the granted purpose", () => {
    const candidates = withDisputeStatus([candidate()], () => ({
      ok: true,
      statuses: ["filed"],
    }));
    const input = {
      subject: { ...SUBJECT },
      candidates,
      grants: [{
        recordId: "record-1",
        purposes: ["verification"] as const,
        disclosure: "summary" as const,
        retainUntil: RETAIN_UNTIL,
      }],
      now: NOW,
    };
    const actual = projectPerformanceRecords({ ...input, request: { purpose: "verification" } });
    if ("refused" in actual) throw new Error("Unexpected verification refusal");

    expect(actual.coverage.included).toBe(1);
    expect(actual.records[0]?.disputeStatus).toBe("pending");
    expect(actual.records[0]?.responsibleRole).toEqual({ operator: "unattributed" });
    expect(actual.records[0]).not.toHaveProperty("bundleHash");
    expect(actual.records[0]).not.toHaveProperty("eventHashes");

    const training = projectPerformanceRecords({ ...input, request: { purpose: "training" } });
    if ("refused" in training) throw new Error("Unexpected training refusal");

    expect(training.records).toEqual([]);
    expect(training.coverage.withheld).toEqual({ purpose_not_granted: 1 });
  });

  it("withholds another host even when its dispute is upheld", () => {
    const candidates = withDisputeStatus([candidate({
      performedBy: { kernelId: "kernel-other", operatorId: null },
    })], () => ({ ok: true, statuses: ["resolved_for_challenger"] }));
    const actual = projectPerformanceRecords({
      subject: { ...SUBJECT },
      request: { purpose: "verification" },
      candidates,
      grants: [{
        recordId: "record-1",
        purposes: ["verification"],
        disclosure: "summary",
        retainUntil: RETAIN_UNTIL,
      }],
      now: NOW,
    });
    if ("refused" in actual) throw new Error("Unexpected verification refusal");

    expect(candidates[0]?.disputeStatus).toBe("upheld");
    expect(actual.records).toEqual([]);
    expect(actual.coverage.withheld).toEqual({ other_host: 1 });
  });
});
