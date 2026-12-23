import { hashBundle, verifyEventHash, type AssuranceTier, type EvidenceEvent } from "@pcc/spec";
import type { schema } from "@pcc/store";
import { ownerOf } from "../auth/kernel-authority.js";
import {
  registeredSignerInputFromColumns,
  verifyDeviceSignedEvidence,
  type VerifyEd25519,
} from "../services/device-evidence-settlement.js";
import type { Candidate } from "./performance-record-export.js";

type KernelSource = Pick<typeof schema.shopKernels.$inferSelect,
  "operatorAddress" | "signingKeyAlgorithm" | "signingKeyPublicKey" | "signingAddress">;
type JobSource = Pick<typeof schema.jobs.$inferSelect,
  "id" | "status" | "completedAt" | "assuranceTier" | "capabilityId">;
type BundleSource = Pick<typeof schema.evidenceBundles.$inferSelect,
  "id" | "stepId" | "kernelId" | "assuranceTier" | "bundleHash" | "kernelSignature">;
type EventSource = Pick<typeof schema.evidenceEvents.$inferSelect,
  "id" | "type" | "timestamp" | "source" | "payload" | "hash">;

export class PerformanceCandidateSourceError extends Error {
  override name = "PerformanceCandidateSourceError";
}

async function authenticate(
  kernelId: string,
  kernel: KernelSource,
  bundle: BundleSource,
  events: EventSource[],
  verifyEd25519?: VerifyEd25519,
): Promise<Candidate["authentication"]> {
  try {
    if (events.some((event) => event.source.simulated === true)) return "placeholder";
    if (bundle.kernelId !== kernelId) return "unverified";

    // Stored enum strings are wider than the spec types; the helpers check the
    // original stored content, including source.writer and simulated markers.
    const specEvents = events as EvidenceEvent[];
    for (const event of specEvents) {
      if (!await verifyEventHash(event)) return "unverified";
    }
    if (await hashBundle(specEvents) !== bundle.bundleHash) return "unverified";

    const result = await verifyDeviceSignedEvidence({
      signature: bundle.kernelSignature,
      bundleHash: bundle.bundleHash,
      registeredSigner: registeredSignerInputFromColumns(kernel),
      ...(verifyEd25519 !== undefined ? { verifyEd25519 } : {}),
      // No trusted session context is available in this read model. A session
      // signature must fail verification against the registered principal.
    });
    return result.ok ? "verified" : "unverified";
  } catch {
    return "unverified";
  }
}

/** Read stored candidates, rechecking their authentication without changing storage. */
export async function collectPerformanceCandidates(
  kernelId: string,
  deps: {
    kernels: { findById(id: string): KernelSource | undefined };
    jobs: { findByKernel(id: string): JobSource[] };
    evidence: {
      findByJob(jobId: string): BundleSource[];
      findEventsByBundle(bundleId: string): EventSource[];
    };
    verifyEd25519?: VerifyEd25519;
  },
): Promise<Candidate[]> {
  try {
    const kernel = deps.kernels.findById(kernelId);
    if (kernel === undefined) {
      throw new PerformanceCandidateSourceError(`Unknown kernel: ${kernelId}`);
    }
    const operatorId = ownerOf(kernel.operatorAddress) === null ? null : kernel.operatorAddress;
    const candidates: Candidate[] = [];
    for (const job of deps.jobs.findByKernel(kernelId)) {
      if ((job.status !== "completed" && job.status !== "failed") || job.completedAt === null) continue;
      for (const bundle of deps.evidence.findByJob(job.id)) {
        // Repository failures reject the whole collection, even after other
        // bundles were collected. Only authentication failures are downgraded.
        const events = deps.evidence.findEventsByBundle(bundle.id);
        const authentication = await authenticate(kernelId, kernel, bundle, events, deps.verifyEd25519);
        candidates.push({
          recordId: bundle.id,
          jobId: job.id,
          stepId: bundle.stepId,
          performedBy: { kernelId: bundle.kernelId, operatorId },
          issuer: `kernel:${bundle.kernelId}`,
          authentication,
          claim: { capabilityId: job.capabilityId, outcome: job.status },
          requiredTier: job.assuranceTier as AssuranceTier | null,
          evidenceTier: bundle.assuranceTier as AssuranceTier,
          decidedAt: job.completedAt,
          disputeStatus: "not_checked",
          bundleHash: bundle.bundleHash,
          eventHashes: events.map((event) => event.hash).sort(),
        });
      }
    }
    return candidates.sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt)
      || (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0));
  } catch (cause) {
    if (cause instanceof PerformanceCandidateSourceError) throw cause;
    throw new PerformanceCandidateSourceError(`Could not read performance candidates for kernel: ${kernelId}`, { cause });
  }
}
