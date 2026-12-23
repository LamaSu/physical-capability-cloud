import nacl from "tweetnacl";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { hashBundle, hashEvent, signingPreimage, type EvidenceEvent } from "@pcc/spec";
import { PerformanceCandidateSourceError } from "../../readmodels/performance-record-candidates.js";
import type { DisputeFacts } from "../../readmodels/performance-record-dispute-status.js";
import type { Candidate, ExportRefusal, ExportResult, Grant } from "../../readmodels/performance-record-export.js";
import {
  exportPerformanceRecords,
  PerformanceRecordExportSourceError,
} from "../../readmodels/performance-record-portable-export.js";
import { naclEd25519Verify } from "../../services/device-evidence-settlement.js";

type Dependencies = Parameters<typeof exportPerformanceRecords>[2];
type Kernel = NonNullable<ReturnType<Dependencies["kernels"]["findById"]>>;
type Job = ReturnType<Dependencies["jobs"]["findByKernel"]>[number];
type Bundle = ReturnType<Dependencies["evidence"]["findByJob"]>[number];

const KERNEL_ID = "kernel-1";
const OPERATOR = "0xAbCd000000000000000000000000000000000001";
const DECIDED_AT = "2026-06-01T09:00:00.000Z";
const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function sign(bundleHash: string, keys: nacl.SignKeyPair): Bundle["kernelSignature"] {
  return {
    signer: `0x${toHex(keys.publicKey)}`,
    algorithm: "ed25519",
    value: toHex(nacl.sign.detached(signingPreimage(bundleHash), keys.secretKey)),
  };
}

const verificationGrant = (recordId: string): Grant => ({
  recordId,
  purposes: ["verification"],
  disclosure: "digests",
  retainUntil: "2026-07-01T00:00:00.000Z",
});

// Local signed fixture, following performance-record-candidates.test.ts.
async function fixture(count = 2) {
  const keys = nacl.sign.keyPair();
  const kernel: Kernel = {
    operatorAddress: OPERATOR,
    signingKeyAlgorithm: "ed25519",
    signingKeyPublicKey: `0x${toHex(keys.publicKey)}`,
    signingAddress: null,
  };
  const job: Job = {
    id: "job-1",
    status: "completed",
    completedAt: DECIDED_AT,
    assuranceTier: 2,
    capabilityId: "capability-1",
  };
  const jobs = [job];
  const bundles: Bundle[] = [];
  const eventsByBundle: Record<string, EvidenceEvent[]> = {};
  for (let number = 1; number <= count; number += 1) {
    const events: EvidenceEvent[] = [];
    for (const [index, type] of ["execution_started", "execution_completed"].entries()) {
      const body: Omit<EvidenceEvent, "id" | "hash"> = {
        type: type as EvidenceEvent["type"],
        timestamp: `2026-06-01T08:0${index}:00.000Z`,
        source: { deviceId: "device-1", deviceType: "controller", kernelId: KERNEL_ID },
        payload: { jobId: job.id, progress: index * 100, bundle: number, private: "PRIVATE-payload" },
      };
      events.push({ ...body, id: `event-${number}-${index}`, hash: await hashEvent(body) });
    }
    events.sort((a, b) => a.hash < b.hash ? 1 : a.hash > b.hash ? -1 : 0);
    const bundleHash = await hashBundle(events);
    const bundle: Bundle = {
      id: `bundle-${number}`,
      stepId: `step-${number}`,
      kernelId: KERNEL_ID,
      assuranceTier: 3,
      bundleHash,
      kernelSignature: sign(bundleHash, keys),
    };
    bundles.push(bundle);
    eventsByBundle[bundle.id] = events;
  }
  // Collector sorting, rather than repository order, controls grant lookup order.
  bundles.reverse();
  const grants = bundles.map((bundle) => verificationGrant(bundle.id));
  const facts: Record<string, DisputeFacts | undefined> = {
    "bundle-1": { ok: true, statuses: ["filed"] },
    "bundle-2": { ok: true, statuses: [] },
  };
  const deps = {
    kernels: { findById: vi.fn((id: string) => id === KERNEL_ID ? kernel : undefined) },
    jobs: { findByKernel: vi.fn((_id: string): Job[] => jobs) },
    evidence: {
      findByJob: vi.fn((_jobId: string): Bundle[] => bundles),
      findEventsByBundle: vi.fn((bundleId: string) => eventsByBundle[bundleId]),
    },
    verifyEd25519: vi.fn(naclEd25519Verify),
    disputeFactsFor: vi.fn((candidate: Candidate): DisputeFacts | undefined => facts[candidate.recordId]),
    grants: { forRecords: vi.fn((_recordIds: readonly string[]): readonly Grant[] => grants) },
    now: vi.fn(() => NOW),
  } satisfies Dependencies;
  return { keys, kernel, job, jobs, bundles, eventsByBundle, grants, facts, deps };
}

function exported(result: ExportResult | ExportRefusal): ExportResult {
  if ("refused" in result) throw new Error(`Unexpected refusal: ${result.refused}`);
  return result;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("exportPerformanceRecords", () => {
  let testCount = 0;
  let assertionCount = 0;

  afterEach(() => {
    testCount += 1;
    assertionCount += expect.getState().assertionCalls;
  });

  afterAll(() => {
    console.info(`performance-record-portable-export: ${testCount} tests, ${assertionCount} assertions`);
  });

  it("A refuses an unknown purpose before consulting any dependency", async () => {
    const f = await fixture();
    expect(await exportPerformanceRecords(KERNEL_ID, { purpose: "resale" }, f.deps))
      .toEqual({ refused: "unknown_purpose" });
    for (const dependency of [
      f.deps.kernels.findById,
      f.deps.jobs.findByKernel,
      f.deps.evidence.findByJob,
      f.deps.evidence.findEventsByBundle,
      f.deps.verifyEd25519,
      f.deps.disputeFactsFor,
      f.deps.grants.forRecords,
      f.deps.now,
    ]) expect(dependency).not.toHaveBeenCalled();
  });

  it("B composes verified bundles, dispute facts and digest grants", async () => {
    const f = await fixture();
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.records).toHaveLength(2);
    expect(result.records.map((record) => ({
      recordId: record.recordId,
      disputeStatus: record.disputeStatus,
      bundleHash: record.bundleHash,
      eventHashes: record.eventHashes,
    }))).toEqual(["bundle-1", "bundle-2"].map((id, index) => ({
      recordId: id,
      disputeStatus: index === 0 ? "pending" : "none",
      bundleHash: f.bundles.find((bundle) => bundle.id === id)!.bundleHash,
      eventHashes: f.eventsByBundle[id].map((event) => event.hash).sort(),
    })));
    expect(result.coverage).toEqual({
      purpose: "verification", from: null, to: null, candidates: 2, included: 2, withheld: {},
    });
    expect(result.bodyDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("C withholds training when only verification was granted", async () => {
    const f = await fixture();
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "training" }, f.deps));
    expect(result.records).toEqual([]);
    expect(result.coverage).toEqual({
      purpose: "training", from: null, to: null,
      candidates: 2, included: 0, withheld: { purpose_not_granted: 2 },
    });
  });

  it("D preserves an unattributed operator and an upheld dispute", async () => {
    const f = await fixture(1);
    f.kernel.operatorAddress = "";
    f.deps.disputeFactsFor.mockReturnValue({ ok: true, statuses: ["resolved_for_challenger"] });
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.records).toHaveLength(1);
    expect(result.records[0].responsibleRole).toEqual({ operator: "unattributed" });
    expect(result.records[0].disputeStatus).toBe("upheld");
  });

  it("E withholds a foreign host and simulated evidence for their respective reasons", async () => {
    const f = await fixture();
    f.bundles[1].kernelId = "kernel-other";
    const simulated = f.bundles[0];
    const events = f.eventsByBundle[simulated.id];
    events[0].source.simulated = true;
    events[0].hash = await hashEvent(events[0]);
    simulated.bundleHash = await hashBundle(events);
    simulated.kernelSignature = sign(simulated.bundleHash, f.keys);
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.records).toEqual([]);
    expect(result.coverage).toEqual({
      purpose: "verification", from: null, to: null,
      candidates: 2, included: 0, withheld: { other_host: 1, unauthenticated: 1 },
    });
  });

  it("F retains both records when dispute reads throw or return no facts", async () => {
    const f = await fixture();
    f.deps.disputeFactsFor.mockImplementation((candidate) => {
      if (candidate.recordId === "bundle-1") throw new Error("disputes unavailable");
      return undefined;
    });
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.records.map((record) => [record.recordId, record.disputeStatus])).toEqual([
      ["bundle-1", "not_checked"], ["bundle-2", "not_checked"],
    ]);
    expect(result.coverage.included).toBe(2);
    expect(f.deps.disputeFactsFor).toHaveBeenCalledTimes(2);
  });

  it("G rejects a failed grant read with its cause and never fulfills an export", async () => {
    const f = await fixture();
    const cause = new Error("grants unavailable");
    f.deps.grants.forRecords.mockImplementation(() => { throw cause; });
    const fulfilled = vi.fn();
    const result = exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps).then(fulfilled);
    await expect(result).rejects.toBeInstanceOf(PerformanceRecordExportSourceError);
    await expect(result).rejects.toMatchObject({ name: "PerformanceRecordExportSourceError", cause });
    expect(fulfilled).not.toHaveBeenCalled();
    expect(f.deps.grants.forRecords).toHaveBeenCalledTimes(1);
    expect(f.deps.now).not.toHaveBeenCalled();
  });

  it("H rejects a failed evidence read before consulting grants", async () => {
    const f = await fixture();
    const cause = new Error("evidence unavailable");
    f.deps.evidence.findByJob.mockImplementation(() => { throw cause; });
    const result = exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps);
    await expect(result).rejects.toBeInstanceOf(PerformanceCandidateSourceError);
    await expect(result).rejects.toMatchObject({ name: "PerformanceCandidateSourceError", cause });
    expect(f.deps.grants.forRecords).not.toHaveBeenCalled();
    expect(f.deps.now).not.toHaveBeenCalled();
  });

  it("I looks up collected IDs once in collector order, ignores unrelated grants and reads time once", async () => {
    const f = await fixture();
    const baseline = await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps);
    const forRecords = vi.fn((_recordIds: readonly string[]): readonly Grant[] => [
      ...f.grants, verificationGrant("unrelated-record"),
    ]);
    const now = vi.fn(() => NOW);
    const result = await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, {
      ...f.deps, grants: { forRecords }, now,
    });
    expect(f.bundles.map((bundle) => bundle.id)).toEqual(["bundle-2", "bundle-1"]);
    expect(forRecords.mock.calls).toEqual([[["bundle-1", "bundle-2"]]]);
    expect(forRecords).toHaveBeenCalledTimes(1);
    expect(now).toHaveBeenCalledTimes(1);
    expect(result).toEqual(baseline);
  });

  it("J never includes private event payloads in the portable output", async () => {
    const f = await fixture();
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.records).toHaveLength(2);
    expect(JSON.stringify(f.eventsByBundle)).toContain("PRIVATE-payload");
    expect(JSON.stringify(result)).not.toContain("PRIVATE-payload");
  });

  it("K exports empty history without reading grants", async () => {
    const f = await fixture();
    f.deps.jobs.findByKernel.mockReturnValue([]);
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.records).toEqual([]);
    expect(result.coverage).toEqual({
      purpose: "verification", from: null, to: null, candidates: 0, included: 0, withheld: {},
    });
    expect(f.deps.evidence.findByJob).not.toHaveBeenCalled();
    expect(f.deps.disputeFactsFor).not.toHaveBeenCalled();
    expect(f.deps.grants.forRecords).not.toHaveBeenCalled();
    expect(f.deps.now).toHaveBeenCalledTimes(1);
  });

  it("propagates an existing collector source error unchanged", async () => {
    const f = await fixture();
    const error = new PerformanceCandidateSourceError("stored source failed");
    f.deps.evidence.findByJob.mockImplementation(() => { throw error; });
    await expect(exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps)).rejects.toBe(error);
    expect(f.deps.grants.forRecords).not.toHaveBeenCalled();
  });

  it("forwards the inclusive request window while grant lookup still covers all collected IDs", async () => {
    const f = await fixture();
    const later = { ...f.job, id: "job-later", completedAt: "2026-06-02T09:00:00.000Z" };
    f.deps.jobs.findByKernel.mockReturnValue([later, f.job]);
    f.deps.evidence.findByJob.mockImplementation((id) => id === f.job.id ? [f.bundles[1]] : [f.bundles[0]]);
    const request = { purpose: "verification", from: later.completedAt, to: later.completedAt };
    const result = exported(await exportPerformanceRecords(KERNEL_ID, request, f.deps));
    expect(result.records.map((record) => record.recordId)).toEqual(["bundle-2"]);
    expect(result.coverage).toEqual({ ...request, candidates: 1, included: 1, withheld: {} });
    expect(f.deps.grants.forRecords.mock.calls).toEqual([[["bundle-1", "bundle-2"]]]);
  });

  it("leaves frozen stored rows, grants, dispute facts and requests unchanged", async () => {
    const f = await fixture();
    const request = { purpose: "verification" };
    const input = deepFreeze({
      kernel: f.kernel, jobs: f.jobs, bundles: f.bundles, eventsByBundle: f.eventsByBundle,
      grants: f.grants, facts: f.facts, request,
    });
    const before = structuredClone(input);
    const result = exported(await exportPerformanceRecords(KERNEL_ID, request, f.deps));
    expect(result.coverage.included).toBe(2);
    expect(input).toEqual(before);
    expect(Object.isFrozen(input.bundles)).toBe(true);
    expect(Object.isFrozen(input.eventsByBundle["bundle-1"][0].payload)).toBe(true);
  });

  it("forwards the optional Ed25519 verifier to the existing collector", async () => {
    const f = await fixture(1);
    const result = exported(await exportPerformanceRecords(KERNEL_ID, { purpose: "verification" }, f.deps));
    expect(result.coverage.included).toBe(1);
    expect(f.deps.verifyEd25519.mock.calls).toEqual([[
      f.bundles[0].bundleHash, f.bundles[0].kernelSignature.value, f.kernel.signingKeyPublicKey,
    ]]);
  });
});
