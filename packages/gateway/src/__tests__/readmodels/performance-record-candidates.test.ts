import nacl from "tweetnacl";
import { describe, expect, it, vi } from "vitest";
import {
  hashBundle,
  hashEvent,
  hashKernelWrittenEvent,
  sessionKeyDelegationPreimage,
  signingPreimage,
  verifyEventHash,
  type EvidenceEvent,
  type SessionKey,
  type SessionKeyAuthorization,
} from "@pcc/spec";
import {
  collectPerformanceCandidates,
  PerformanceCandidateSourceError,
} from "../../readmodels/performance-record-candidates.js";
import {
  projectPerformanceRecords,
  type Candidate,
  type ExportResult,
  type Grant,
} from "../../readmodels/performance-record-export.js";
import {
  naclEd25519Verify,
  registeredSignerInputFromColumns,
  verifyDeviceSignedEvidence,
} from "../../services/device-evidence-settlement.js";

type Dependencies = Parameters<typeof collectPerformanceCandidates>[1];
type Kernel = NonNullable<ReturnType<Dependencies["kernels"]["findById"]>>;
type Job = ReturnType<Dependencies["jobs"]["findByKernel"]>[number];
type Bundle = ReturnType<Dependencies["evidence"]["findByJob"]>[number];

const KERNEL_ID = "kernel-1";
// Preserve the stored spelling when the address has an owner.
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

async function fixture() {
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
  const events: EvidenceEvent[] = [];
  for (const [index, type] of ["execution_started", "execution_completed"].entries()) {
    const body: Omit<EvidenceEvent, "id" | "hash"> = {
      type: type as EvidenceEvent["type"],
      timestamp: `2026-06-01T08:0${index}:00.000Z`,
      source: { deviceId: "device-1", deviceType: "controller", kernelId: KERNEL_ID },
      payload: { jobId: job.id, progress: index * 100 },
    };
    events.push({ ...body, id: `event-${index}`, hash: await hashEvent(body) });
  }
  // Deliberately store hashes in descending order to exercise the output copy.
  events.sort((a, b) => a.hash < b.hash ? 1 : a.hash > b.hash ? -1 : 0);
  const bundleHash = await hashBundle(events);
  const bundle: Bundle = {
    id: "bundle-1",
    stepId: "step-1",
    kernelId: KERNEL_ID,
    assuranceTier: 3,
    bundleHash,
    kernelSignature: sign(bundleHash, keys),
  };
  const deps = {
    kernels: { findById: vi.fn((id: string) => id === KERNEL_ID ? kernel : undefined) },
    jobs: { findByKernel: vi.fn((_id: string): Job[] => [job]) },
    evidence: {
      findByJob: vi.fn((_jobId: string): Bundle[] => [bundle]),
      findEventsByBundle: vi.fn((_bundleId: string) => events),
    },
  } satisfies Dependencies;
  return { keys, kernel, job, events, bundle, deps };
}

const verificationGrant = (recordId = "bundle-1"): Grant => ({
  recordId,
  purposes: ["verification"],
  disclosure: "digests",
  retainUntil: "2026-07-01T00:00:00.000Z",
});

function project(candidates: Candidate[], purpose = "verification"): ExportResult {
  const result = projectPerformanceRecords({
    subject: { kernelId: KERNEL_ID, operatorId: OPERATOR },
    request: { purpose },
    candidates,
    grants: candidates.map((candidate) => verificationGrant(candidate.recordId)),
    now: NOW,
  });
  if ("refused" in result) throw new Error(`Unexpected refusal: ${result.refused}`);
  return result;
}

describe("collectPerformanceCandidates", () => {
  it("collects every field of a completed, genuinely signed bundle without exposing payload", async () => {
    const f = await fixture();
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates).toEqual([{
      recordId: "bundle-1",
      jobId: "job-1",
      stepId: "step-1",
      performedBy: { kernelId: "kernel-1", operatorId: OPERATOR },
      issuer: "kernel:kernel-1",
      authentication: "verified",
      claim: { capabilityId: "capability-1", outcome: "completed" },
      requiredTier: 2,
      evidenceTier: 3,
      decidedAt: DECIDED_AT,
      disputeStatus: "not_checked",
      bundleHash: f.bundle.bundleHash,
      eventHashes: [...f.events.map((event) => event.hash)].sort(),
    }]);
    expect(candidates[0]).not.toHaveProperty("payload");
    expect(candidates[0]).not.toHaveProperty("supersedes");
    expect(f.deps.kernels.findById).toHaveBeenCalledWith("kernel-1");
    expect(f.deps.jobs.findByKernel).toHaveBeenCalledWith("kernel-1");
    expect(f.deps.evidence.findByJob).toHaveBeenCalledWith("job-1");
    expect(f.deps.evidence.findEventsByBundle).toHaveBeenCalledWith("bundle-1");
  });

  it("rejects a signature from another key even when its claimed signer is registered", async () => {
    const f = await fixture();
    f.bundle.kernelSignature = {
      ...sign(f.bundle.bundleHash, nacl.sign.keyPair()),
      signer: f.kernel.signingKeyPublicKey!,
    };
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => [candidate.recordId, candidate.authentication]))
      .toEqual([["bundle-1", "unverified"]]);
  });

  it("rechecks event hashes when a stored payload changed after hashing", async () => {
    const f = await fixture();
    f.events[0].payload.progress = 999;
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => candidate.authentication)).toEqual(["unverified"]);
    expect(candidates[0].bundleHash).toBe(f.bundle.bundleHash);
  });

  it("rechecks the bundle hash even when a mismatched digest has a valid signature", async () => {
    const f = await fixture();
    f.bundle.bundleHash = await hashBundle([]);
    f.bundle.kernelSignature = sign(f.bundle.bundleHash, f.keys);
    expect(naclEd25519Verify(f.bundle.bundleHash, f.bundle.kernelSignature.value,
      f.kernel.signingKeyPublicKey!)).toBe(true);
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => candidate.authentication)).toEqual(["unverified"]);
  });

  it("marks an otherwise valid bundle placeholder when any source is simulated", async () => {
    const f = await fixture();
    f.events[1].source.simulated = true;
    f.events[1].hash = await hashEvent(f.events[1]);
    f.bundle.bundleHash = await hashBundle(f.events);
    f.bundle.kernelSignature = sign(f.bundle.bundleHash, f.keys);
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => candidate.authentication)).toEqual(["placeholder"]);
    // The marker wins even if other authentication checks would fail.
    f.bundle.kernelId = "another-kernel";
    f.events[0].payload.progress = 999;
    expect((await collectPerformanceCandidates(KERNEL_ID, f.deps))[0].authentication).toBe("placeholder");
  });

  it("leaves every bundle unverified when no signer is registered", async () => {
    const f = await fixture();
    f.kernel.signingKeyAlgorithm = null;
    f.kernel.signingKeyPublicKey = null;
    f.deps.evidence.findByJob.mockReturnValue([f.bundle, { ...f.bundle, id: "bundle-2" }]);
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => [candidate.recordId, candidate.authentication])).toEqual([
      ["bundle-1", "unverified"], ["bundle-2", "unverified"],
    ]);
  });

  it("keeps a foreign bundle's host visible so projection withholds it as other_host", async () => {
    const f = await fixture();
    f.bundle.kernelId = "kernel-other";
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates[0].performedBy).toEqual({ kernelId: "kernel-other", operatorId: OPERATOR });
    expect(candidates[0].issuer).toBe("kernel:kernel-other");
    expect(candidates[0].authentication).toBe("unverified");
    const result = project(candidates);
    expect(result.records).toEqual([]);
    expect(result.coverage).toEqual({
      purpose: "verification", from: null, to: null,
      candidates: 1, included: 0, withheld: { other_host: 1 },
    });
  });

  it("skips queued, executing, cancelled and undated completed jobs before reading bundles", async () => {
    const f = await fixture();
    f.deps.jobs.findByKernel.mockReturnValue([
      ...["queued", "executing", "cancelled"].map((status) => ({ ...f.job, id: status, status })),
      { ...f.job, id: "undated", completedAt: null },
    ]);
    expect(await collectPerformanceCandidates(KERNEL_ID, f.deps)).toEqual([]);
    expect(f.deps.evidence.findByJob).toHaveBeenCalledTimes(0);
    expect(f.deps.evidence.findEventsByBundle).toHaveBeenCalledTimes(0);
  });

  it("collects failed jobs with outcome failed and preserves a null required tier", async () => {
    const f = await fixture();
    f.job.status = "failed";
    f.job.assuranceTier = null;
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].claim).toEqual({ capabilityId: "capability-1", outcome: "failed" });
    expect(candidates[0].requiredTier).toBeNull();
    expect(candidates[0].decidedAt).toBe(DECIDED_AT);
    expect(candidates[0].authentication).toBe("verified");
  });

  it.each(["", "   ", "0x0000000000000000000000000000000000000000"])(
    "keeps ownerless address %j unattributed and the dispute status unchecked in projection",
    async (operatorAddress) => {
      const f = await fixture();
      f.kernel.operatorAddress = operatorAddress;
      const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
      expect(candidates[0].performedBy).toEqual({ kernelId: "kernel-1", operatorId: null });
      expect(candidates[0].authentication).toBe("verified");
      expect(candidates[0].disputeStatus).toBe("not_checked");
      const result = project(candidates);
      expect(result.coverage.included).toBe(1);
      expect(result.records[0].responsibleRole).toEqual({ operator: "unattributed" });
      expect(result.records[0].disputeStatus).toBe("not_checked");
    },
  );

  it("includes a verified candidate for a granted purpose and withholds it for training", async () => {
    const f = await fixture();
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    const verification = project(candidates);
    expect(verification.coverage).toEqual({
      purpose: "verification", from: null, to: null, candidates: 1, included: 1, withheld: {},
    });
    expect(verification.records).toEqual([{
      recordId: "bundle-1", jobId: "job-1", stepId: "step-1",
      subject: { kernelId: "kernel-1" }, responsibleRole: { operator: OPERATOR },
      issuer: "kernel:kernel-1", claim: { capabilityId: "capability-1", outcome: "completed" },
      requiredTier: 2, evidenceTier: 3, decidedAt: DECIDED_AT,
      disputeStatus: "not_checked", correction: "none_recorded",
      bundleHash: f.bundle.bundleHash, eventHashes: f.events.map((event) => event.hash).sort(),
    }]);
    const training = project(candidates, "training");
    expect(training.records).toEqual([]);
    expect(training.coverage).toEqual({
      purpose: "training", from: null, to: null,
      candidates: 1, included: 0, withheld: { purpose_not_granted: 1 },
    });
  });

  it.each(["kernel", "jobs", "bundles", "events"] as const)(
    "rejects with PerformanceCandidateSourceError when the %s dependency throws",
    async (dependency) => {
      const f = await fixture();
      const cause = new Error(`${dependency} unavailable`);
      const fail = () => { throw cause; };
      if (dependency === "kernel") f.deps.kernels.findById.mockImplementation(fail);
      if (dependency === "jobs") f.deps.jobs.findByKernel.mockImplementation(fail);
      if (dependency === "bundles") f.deps.evidence.findByJob.mockImplementation(fail);
      if (dependency === "events") {
        f.deps.evidence.findByJob.mockReturnValue([f.bundle, { ...f.bundle, id: "bundle-2" }]);
        f.deps.evidence.findEventsByBundle.mockImplementation((id) => id === "bundle-1" ? f.events : fail());
      }
      const result = collectPerformanceCandidates(KERNEL_ID, f.deps);
      await expect(result).rejects.toBeInstanceOf(PerformanceCandidateSourceError);
      await expect(result).rejects.toMatchObject({ name: "PerformanceCandidateSourceError", cause });
      if (dependency === "events") expect(f.deps.evidence.findEventsByBundle.mock.calls)
        .toEqual([["bundle-1"], ["bundle-2"]]);
    },
  );

  it("rejects an unknown kernel with PerformanceCandidateSourceError before reading jobs", async () => {
    const f = await fixture();
    const result = collectPerformanceCandidates("unknown-kernel", f.deps);
    await expect(result).rejects.toBeInstanceOf(PerformanceCandidateSourceError);
    await expect(result).rejects.toMatchObject({
      name: "PerformanceCandidateSourceError", message: "Unknown kernel: unknown-kernel",
    });
    expect(f.deps.jobs.findByKernel).toHaveBeenCalledTimes(0);
  });

  it("leaves a genuinely authorized session signature unverified without trusted session context", async () => {
    const f = await fixture();
    const session = nacl.sign.keyPair();
    const receivedAt = Math.floor(Date.parse(DECIDED_AT) / 1000);
    const body: Omit<SessionKey, "parentSignature"> = {
      sessionId: "session-1", parentAgentId: OPERATOR as SessionKey["parentAgentId"],
      publicKey: session.publicKey, issuedAt: receivedAt - 60, expiresAt: receivedAt + 60,
      scope: { allowedActions: ["evidence_submit"], contractIds: ["job-1"], maxSignatures: 10 },
    };
    const authorization: SessionKeyAuthorization = {
      ...body,
      publicKey: toHex(session.publicKey),
      parentSignature: toHex(nacl.sign.detached(sessionKeyDelegationPreimage(body), f.keys.secretKey)),
    };
    const bundle = { ...f.bundle, kernelSignature: sign(f.bundle.bundleHash, session),
      sessionKeyAuthorization: authorization };
    f.deps.evidence.findByJob.mockReturnValue([bundle]);
    expect(await verifyDeviceSignedEvidence({
      signature: bundle.kernelSignature, bundleHash: bundle.bundleHash,
      registeredSigner: registeredSignerInputFromColumns(f.kernel),
      sessionKeyAuthorization: authorization, contractId: "job-1",
      operatorPrincipalId: OPERATOR, receivedAt, sessionSignedEventCount: 2,
    })).toMatchObject({ ok: true });
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => [candidate.recordId, candidate.authentication]))
      .toEqual([["bundle-1", "unverified"]]);
  });

  it("passes an injected verifier the stored digest, signature and registered public key", async () => {
    const f = await fixture();
    const verifyEd25519 = vi.fn(naclEd25519Verify);
    const candidates = await collectPerformanceCandidates(KERNEL_ID, { ...f.deps, verifyEd25519 });
    expect(candidates[0].authentication).toBe("verified");
    expect(verifyEd25519.mock.calls).toEqual([[
      f.bundle.bundleHash, f.bundle.kernelSignature.value, f.kernel.signingKeyPublicKey,
    ]]);
  });

  it.each(["false", "throw", "reject"] as const)("keeps a verifier %s result unverified", async (mode) => {
    const f = await fixture();
    const verifyEd25519 = vi.fn(() => {
      if (mode === "throw") throw new Error("verification unavailable");
      if (mode === "reject") return Promise.reject(new Error("verification unavailable"));
      return false;
    });
    const candidates = await collectPerformanceCandidates(KERNEL_ID, { ...f.deps, verifyEd25519 });
    expect(candidates.map((candidate) => candidate.authentication)).toEqual(["unverified"]);
    expect(verifyEd25519).toHaveBeenCalledTimes(1);
  });

  it("keeps a thrown event hash check unverified", async () => {
    const f = await fixture();
    f.events[0].payload.invalid = Number.NaN;
    await expect(verifyEventHash(f.events[0])).rejects.toMatchObject({ name: "NonCanonicalValueError" });
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => candidate.authentication)).toEqual(["unverified"]);
  });

  it("verifies kernel-written events using the spec's v2 hash helper", async () => {
    const f = await fixture();
    f.events[0].source.writer = "kernel";
    f.events[0].hash = await hashKernelWrittenEvent(f.events[0]);
    f.bundle.bundleHash = await hashBundle(f.events);
    f.bundle.kernelSignature = sign(f.bundle.bundleHash, f.keys);
    expect((await collectPerformanceCandidates(KERNEL_ID, f.deps))[0].authentication).toBe("verified");
  });

  it("sorts all bundles chronologically then by code units without mutating stored inputs", async () => {
    const f = await fixture();
    const jobs = [f.job, { ...f.job, id: "job-earlier", completedAt: "2026-05-01T09:00:00.000Z" }];
    const bundles = [{ ...f.bundle, id: "bundle-a" }, { ...f.bundle, id: "bundle-Z" }];
    const earlier = { ...f.bundle, id: "bundle-earlier", stepId: "step-earlier" };
    f.deps.jobs.findByKernel.mockReturnValue(jobs);
    f.deps.evidence.findByJob.mockImplementation((id) => id === "job-1" ? bundles : [earlier]);
    const snapshot = structuredClone({ kernel: f.kernel, jobs, bundles, earlier, events: f.events });
    const candidates = await collectPerformanceCandidates(KERNEL_ID, f.deps);
    expect(candidates.map((candidate) => [candidate.recordId, candidate.jobId, candidate.stepId, candidate.decidedAt]))
      .toEqual([
        ["bundle-earlier", "job-earlier", "step-earlier", "2026-05-01T09:00:00.000Z"],
        ["bundle-Z", "job-1", "step-1", DECIDED_AT],
        ["bundle-a", "job-1", "step-1", DECIDED_AT],
      ]);
    expect(candidates.map((candidate) => candidate.authentication)).toEqual(["verified", "verified", "verified"]);
    expect({ kernel: f.kernel, jobs, bundles, earlier, events: f.events }).toEqual(snapshot);
    expect(candidates[0].eventHashes).toEqual(f.events.map((event) => event.hash).sort());
    expect(candidates[0].eventHashes).not.toBe(f.events);
  });
});
