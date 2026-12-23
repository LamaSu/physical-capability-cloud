import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readStoredDisputeFacts } from "../../readmodels/performance-record-dispute-facts.js";

type Dependencies = Parameters<typeof readStoredDisputeFacts>[1];
type Dispute = ReturnType<Dependencies["escrows"]["findDisputesByEscrow"]>[number];

const candidate = { jobId: "job-1", stepId: "step-1" };

function fixture(disputes: Dispute[] = []) {
  const deps = {
    jobs: {
      findById: vi.fn((_id: string): ReturnType<Dependencies["jobs"]["findById"]> => ({ cwmId: "cwm-1" })),
    },
    escrows: {
      findByCwm: vi.fn((_cwmId: string): ReturnType<Dependencies["escrows"]["findByCwm"]> => ({ id: "escrow-1" })),
      findDisputesByEscrow: vi.fn((_escrowId: string) => disputes),
    },
  } satisfies Dependencies;
  return { deps };
}

describe("readStoredDisputeFacts", () => {
  let testCount = 0;
  let assertionCount = 0;

  afterEach(() => {
    testCount += 1;
    assertionCount += expect.getState().assertionCalls;
  });

  afterAll(() => {
    console.info(`readStoredDisputeFacts: ${testCount} tests, ${assertionCount} assertions`);
  });

  it("fails closed for an unknown job without reading escrows", () => {
    const { deps } = fixture();
    deps.jobs.findById.mockReturnValue(undefined);

    expect(readStoredDisputeFacts(candidate, deps)).toEqual({ ok: false });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.escrows.findByCwm).not.toHaveBeenCalled();
    expect(deps.escrows.findDisputesByEscrow).not.toHaveBeenCalled();
  });

  it("returns empty statuses for a job without an escrow without reading disputes", () => {
    const { deps } = fixture();
    deps.escrows.findByCwm.mockReturnValue(undefined);

    expect(readStoredDisputeFacts(candidate, deps)).toEqual({ ok: true, statuses: [] });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.escrows.findByCwm.mock.calls).toEqual([["cwm-1"]]);
    expect(deps.escrows.findDisputesByEscrow).not.toHaveBeenCalled();
  });

  it("returns only the candidate step's unchanged status words in stored order", () => {
    const { deps } = fixture([
      { milestoneStepId: "step-1", status: "filed" },
      { milestoneStepId: "step-2", status: "dismissed" },
      { milestoneStepId: "step-1", status: " Under_Review " },
    ]);

    expect(readStoredDisputeFacts(candidate, deps)).toEqual({
      ok: true,
      statuses: ["filed", " Under_Review "],
    });
  });

  it("returns empty statuses when disputes belong only to another step", () => {
    const { deps } = fixture([{ milestoneStepId: "step-2", status: "dismissed" }]);

    expect(readStoredDisputeFacts(candidate, deps)).toEqual({ ok: true, statuses: [] });
  });

  it("does not match step-10 to step-1", () => {
    const { deps } = fixture([{ milestoneStepId: "step-10", status: "filed" }]);

    expect(readStoredDisputeFacts(candidate, deps)).toEqual({ ok: true, statuses: [] });
  });

  it.each(["findById", "findByCwm", "findDisputesByEscrow"] as const)(
    "fails closed when %s throws",
    (reader) => {
      const { deps } = fixture();
      const failingReader = reader === "findById" ? deps.jobs.findById : deps.escrows[reader];
      failingReader.mockImplementation(() => {
        throw new Error("storage unavailable");
      });

      expect(readStoredDisputeFacts(candidate, deps)).toEqual({ ok: false });
      expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
      expect(deps.escrows.findByCwm.mock.calls).toEqual(reader === "findById" ? [] : [["cwm-1"]]);
      expect(deps.escrows.findDisputesByEscrow.mock.calls).toEqual(
        reader === "findDisputesByEscrow" ? [["escrow-1"]] : [],
      );
    },
  );

  it("returns only ok and status words without leaking extra dispute fields", () => {
    const row = {
      milestoneStepId: "step-1",
      status: "filed",
      reason: "PRIVATE-REASON",
      challengerBond: "PRIVATE-BOND",
      resolution: { decision: "PRIVATE-RESOLUTION" },
      amount: "PRIVATE-AMOUNT",
      challenger: "PRIVATE-CHALLENGER",
      arbiters: ["PRIVATE-ARBITER"],
    };
    const { deps } = fixture([row]);

    const result = readStoredDisputeFacts(candidate, deps);

    expect(result).toEqual({ ok: true, statuses: ["filed"] });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-/);
  });

  it("uses only the three reader methods supplied by the call-recording fakes", () => {
    const { deps } = fixture([{ milestoneStepId: "step-1", status: "filed" }]);

    expect(Object.keys(deps.jobs)).toEqual(["findById"]);
    expect(Object.keys(deps.escrows)).toEqual(["findByCwm", "findDisputesByEscrow"]);
    expect(readStoredDisputeFacts(candidate, deps)).toEqual({ ok: true, statuses: ["filed"] });
    expect(deps.jobs.findById.mock.calls).toEqual([["job-1"]]);
    expect(deps.escrows.findByCwm.mock.calls).toEqual([["cwm-1"]]);
    expect(deps.escrows.findDisputesByEscrow.mock.calls).toEqual([["escrow-1"]]);
  });
});
