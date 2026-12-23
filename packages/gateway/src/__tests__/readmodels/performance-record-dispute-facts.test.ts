import { readFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readStoredDisputeFacts } from "../../readmodels/performance-record-dispute-facts.js";
import { withDisputeStatus } from "../../readmodels/performance-record-dispute-status.js";
import type { Candidate } from "../../readmodels/performance-record-export.js";

type Dependencies = Parameters<typeof readStoredDisputeFacts>[1];
type FindById = Dependencies["jobs"]["findById"];
type FindByCwm = Dependencies["disputeSource"]["findByCwm"];
type FindDisputesByEscrow = Dependencies["disputeSource"]["findDisputesByEscrow"];

const CANDIDATE = { jobId: "job-1", stepId: "step-1" };

function dependencies() {
  const findById = vi.fn<Parameters<FindById>, ReturnType<FindById>>()
    .mockReturnValue({ cwmId: "cwm-1" });
  const findByCwm = vi.fn<Parameters<FindByCwm>, ReturnType<FindByCwm>>()
    .mockReturnValue({ id: "record-1" });
  const findDisputesByEscrow = vi.fn<Parameters<FindDisputesByEscrow>, ReturnType<FindDisputesByEscrow>>()
    .mockReturnValue([]);
  return {
    jobs: { findById },
    disputeSource: { findByCwm, findDisputesByEscrow },
  } satisfies Dependencies;
}

function candidate(stepId: string, jobId = "job-1"): Candidate {
  return {
    recordId: `record-${jobId}-${stepId}`,
    jobId,
    stepId,
    performedBy: { kernelId: "kernel-1", operatorId: "operator-1" },
    issuer: "kernel:kernel-1",
    authentication: "verified",
    claim: { capabilityId: "capability-1", outcome: "completed" },
    requiredTier: 2,
    evidenceTier: 2,
    decidedAt: "2026-06-01T09:00:00.000Z",
    disputeStatus: "pending",
    supersedes: "record-earlier",
    bundleHash: "sha256:bundle-1",
    eventHashes: ["sha256:event-1"],
    payload: { detail: "candidate payload" },
  };
}

describe("readStoredDisputeFacts", () => {
  let testCount = 0;
  let assertionCount = 0;

  afterEach(() => {
    testCount += 1;
    assertionCount += expect.getState().assertionCalls;
  });

  afterAll(() => {
    console.info(`performance-record-dispute-facts: ${testCount} tests, ${assertionCount} assertions`);
  });

  it("fails closed for an unknown job before calling later readers", () => {
    const deps = dependencies();
    deps.jobs.findById.mockReturnValue(undefined);

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: false });
    expect(deps.jobs.findById).toHaveBeenCalledTimes(1);
    expect(deps.jobs.findById).toHaveBeenCalledWith("job-1");
    expect(deps.disputeSource.findByCwm).not.toHaveBeenCalled();
    expect(deps.disputeSource.findDisputesByEscrow).not.toHaveBeenCalled();
  });

  it("returns no words when the job has no stored record", () => {
    const deps = dependencies();
    deps.disputeSource.findByCwm.mockReturnValue(undefined);

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: true, statuses: [] });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.disputeSource.findByCwm).toHaveBeenCalledTimes(1);
    expect(deps.disputeSource.findByCwm).toHaveBeenCalledWith("cwm-1");
    expect(deps.disputeSource.findDisputesByEscrow).not.toHaveBeenCalled();
  });

  it("reads only the matching step's words in stored order without changing rows", () => {
    const deps = dependencies();
    const rows = [
      { milestoneStepId: "step-1", status: "filed" },
      { milestoneStepId: "step-2", status: "dismissed" },
      { milestoneStepId: "step-1", status: " Under_Review " },
    ];
    const before = structuredClone(rows);
    deps.disputeSource.findDisputesByEscrow.mockReturnValue(rows);

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({
      ok: true, statuses: ["filed", " Under_Review "],
    });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.disputeSource.findByCwm.mock.calls).toEqual([["cwm-1"]]);
    expect(deps.disputeSource.findDisputesByEscrow.mock.calls).toEqual([["record-1"]]);
    expect(rows).toEqual(before);
  });

  it("returns no words when the stored record has no disputes", () => {
    const deps = dependencies();

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: true, statuses: [] });
    expect(deps.disputeSource.findDisputesByEscrow.mock.calls).toEqual([["record-1"]]);
  });

  it.each(["step-2", "step-10"])("ignores disputes for %s when reading step-1", (milestoneStepId) => {
    const deps = dependencies();
    deps.disputeSource.findDisputesByEscrow.mockReturnValue([
      { milestoneStepId, status: "filed" },
    ]);

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: true, statuses: [] });
  });

  it("fails closed when findById throws without calling later readers", () => {
    const deps = dependencies();
    deps.jobs.findById.mockImplementation(() => { throw new Error("job read failed"); });

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: false });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.disputeSource.findByCwm).not.toHaveBeenCalled();
    expect(deps.disputeSource.findDisputesByEscrow).not.toHaveBeenCalled();
  });

  it("fails closed when findByCwm throws without reading disputes", () => {
    const deps = dependencies();
    deps.disputeSource.findByCwm.mockImplementation(() => { throw new Error("record read failed"); });

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: false });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.disputeSource.findByCwm.mock.calls).toEqual([["cwm-1"]]);
    expect(deps.disputeSource.findDisputesByEscrow).not.toHaveBeenCalled();
  });

  it("fails closed when findDisputesByEscrow throws", () => {
    const deps = dependencies();
    deps.disputeSource.findDisputesByEscrow.mockImplementation(() => {
      throw new Error("dispute read failed");
    });

    expect(readStoredDisputeFacts(CANDIDATE, deps)).toEqual({ ok: false });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.disputeSource.findByCwm.mock.calls).toEqual([["cwm-1"]]);
    expect(deps.disputeSource.findDisputesByEscrow.mock.calls).toEqual([["record-1"]]);
  });

  it("returns only status words even when the stored row includes private fields", () => {
    const deps = dependencies();
    const row = {
      milestoneStepId: "step-1",
      status: "filed",
      reason: "PRIVATE-reason",
      amount: "PRIVATE-amount",
      bondAmount: "PRIVATE-bond",
      challenger: "PRIVATE-challenger",
      arbiters: ["PRIVATE-arbiter"],
      resolution: "PRIVATE-resolution",
    };
    deps.disputeSource.findDisputesByEscrow.mockReturnValue([row]);

    const result = readStoredDisputeFacts(CANDIDATE, deps);

    expect(result).toEqual({ ok: true, statuses: ["filed"] });
    expect(JSON.stringify(result)).not.toContain("PRIVATE-");
  });

  it("composes with withDisputeStatus for empty, upheld, unknown-word and unknown-job facts", () => {
    const deps = dependencies();
    deps.jobs.findById.mockImplementation((id) => id === "job-1" ? { cwmId: "cwm-1" } : undefined);
    deps.disputeSource.findDisputesByEscrow.mockReturnValue([
      { milestoneStepId: "step-2", status: "resolved_for_challenger" },
      { milestoneStepId: "step-3", status: "appealed" },
    ]);
    const candidates: Candidate[] = [
      candidate("step-1"),
      candidate("step-2"),
      candidate("step-3"),
      candidate("step-4", "unknown-job"),
    ];
    const before = structuredClone(candidates);

    const result = withDisputeStatus(candidates, (c) => readStoredDisputeFacts(c, deps));

    expect(result.map((c) => c.disputeStatus)).toEqual(["none", "upheld", "not_checked", "not_checked"]);
    expect(candidates).toEqual(before);
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"], ["job-1"], ["job-1"], ["unknown-job"]]);
    expect(deps.disputeSource.findByCwm.mock.calls).toEqual([["cwm-1"], ["cwm-1"], ["cwm-1"]]);
    expect(deps.disputeSource.findDisputesByEscrow.mock.calls).toEqual([
      ["record-1"], ["record-1"], ["record-1"],
    ]);
  });

  it("does not add production mentions to the writer inventory", () => {
    const source = readFileSync(
      new URL("../../readmodels/performance-record-dispute-facts.ts", import.meta.url), "utf8",
    );

    expect(source).not.toMatch(/\b(?:escrows|escrowMilestones|escrow_milestones|EscrowRepository)\b/);
  });
});
