import { collectPerformanceCandidates } from "./performance-record-candidates.js";
import {
  withDisputeStatus,
  type DisputeFacts,
} from "./performance-record-dispute-status.js";
import {
  isPerformanceRecordPurpose,
  projectPerformanceRecords,
  type Candidate,
  type ExportRefusal,
  type ExportResult,
  type Grant,
} from "./performance-record-export.js";

type Dependencies = Parameters<typeof collectPerformanceCandidates>[1] & {
  disputeFactsFor(candidate: Candidate): DisputeFacts | undefined;
  grants: { forRecords(recordIds: readonly string[]): readonly Grant[] };
  now(): number;
};

export class PerformanceRecordExportSourceError extends Error {
  override name = "PerformanceRecordExportSourceError";
}

/** Compose stored candidates, dispute facts and grants without changing storage. */
export async function exportPerformanceRecords(
  kernelId: string,
  request: { purpose: string; from?: string; to?: string },
  deps: Dependencies,
): Promise<ExportResult | ExportRefusal> {
  if (!isPerformanceRecordPurpose(request.purpose)) return { refused: "unknown_purpose" };

  const candidates = withDisputeStatus(
    await collectPerformanceCandidates(kernelId, deps),
    deps.disputeFactsFor,
  );
  let grants: readonly Grant[] = [];
  if (candidates.length > 0) {
    try {
      grants = deps.grants.forRecords(candidates.map((candidate) => candidate.recordId));
    } catch (cause) {
      throw new PerformanceRecordExportSourceError(
        `Could not read performance record grants for kernel: ${kernelId}`,
        { cause },
      );
    }
  }
  const now = deps.now();
  return projectPerformanceRecords({
    subject: { kernelId, operatorId: null },
    request,
    candidates,
    grants,
    now,
  });
}
