import { canonicalize, type AssuranceTier } from "@pcc/spec";
import { createHash } from "node:crypto";

export type Purpose =
  | "verification"
  | "challenge"
  | "demonstration"
  | "training"
  | "portable_history";

export interface Candidate {
  readonly recordId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly performedBy: { readonly kernelId: string; readonly operatorId: string | null };
  readonly issuer: string;
  readonly authentication: "verified" | "unverified" | "placeholder";
  readonly claim: { readonly capabilityId: string; readonly outcome: "completed" | "failed" };
  readonly requiredTier: AssuranceTier | null;
  readonly evidenceTier: AssuranceTier;
  readonly decidedAt: string;
  readonly disputeStatus: "none" | "pending" | "upheld" | "rejected" | "withdrawn" | "not_checked";
  readonly supersedes?: string;
  readonly bundleHash: string;
  readonly eventHashes: readonly string[];
  readonly payload?: unknown;
}

export interface Grant {
  readonly recordId: string;
  readonly purposes: readonly Purpose[];
  readonly disclosure: "summary" | "digests";
  readonly retainUntil: string;
  readonly revokedAt?: string;
}

export interface PerformanceRecordExportInput {
  readonly subject: { readonly kernelId: string; readonly operatorId: string | null };
  readonly request: { readonly purpose: string; readonly from?: string; readonly to?: string };
  readonly candidates: readonly Candidate[];
  readonly grants: readonly Grant[];
  readonly now: number;
}

export type WithheldReason =
  | "other_host"
  | "unauthenticated"
  | "no_grant"
  | "purpose_not_granted"
  | "expired"
  | "revoked";

export interface PerformanceRecord {
  recordId: string;
  jobId: string;
  stepId: string;
  subject: { kernelId: string };
  responsibleRole: { operator: string };
  issuer: string;
  claim: { capabilityId: string; outcome: "completed" | "failed" };
  requiredTier: AssuranceTier | null;
  evidenceTier: AssuranceTier;
  decidedAt: string;
  disputeStatus: Candidate["disputeStatus"];
  correction: "none_recorded" | "replaces_earlier" | "superseded";
  bundleHash?: string;
  eventHashes?: string[];
}

export interface ExportResult {
  records: PerformanceRecord[];
  coverage: {
    purpose: Purpose;
    from: string | null;
    to: string | null;
    candidates: number;
    included: number;
    withheld: Partial<Record<WithheldReason, number>>;
  };
  bodyDigest: string;
}

export interface ExportRefusal {
  refused: "unknown_purpose";
}

const PURPOSES: readonly Purpose[] = [
  "verification", "challenge", "demonstration", "training", "portable_history",
];

export function isPerformanceRecordPurpose(p: string): p is Purpose {
  return PURPOSES.some((known) => known === p);
}

/** Project supplied records only; the caller supplies authentication, grants and time. */
export function projectPerformanceRecords(
  input: PerformanceRecordExportInput,
): ExportResult | ExportRefusal {
  const { subject, request, now } = input;
  const { purpose } = request;
  if (!isPerformanceRecordPurpose(purpose)) return { refused: "unknown_purpose" };

  const from = request.from === undefined ? -Infinity : Date.parse(request.from);
  const to = request.to === undefined ? Infinity : Date.parse(request.to);
  // Bounds are inclusive. Rows outside the window contribute no coverage or corrections.
  const candidates = input.candidates.filter((candidate) => {
    const decidedAt = Date.parse(candidate.decidedAt);
    return decidedAt >= from && decidedAt <= to;
  });
  const superseded = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.supersedes !== undefined) superseded.add(candidate.supersedes);
  }
  const grantsByRecord = new Map<string, Grant[]>();
  for (const grant of input.grants) {
    const grants = grantsByRecord.get(grant.recordId);
    if (grants) grants.push(grant);
    else grantsByRecord.set(grant.recordId, [grant]);
  }

  const records: PerformanceRecord[] = [];
  const withheld: Partial<Record<WithheldReason, number>> = {};
  const withhold = (reason: WithheldReason) => {
    withheld[reason] = (withheld[reason] ?? 0) + 1;
  };
  for (const candidate of candidates) {
    if (candidate.performedBy.kernelId !== subject.kernelId) {
      withhold("other_host");
      continue;
    }
    if (candidate.authentication !== "verified") {
      withhold("unauthenticated");
      continue;
    }
    const grants = grantsByRecord.get(candidate.recordId);
    if (!grants) {
      withhold("no_grant");
      continue;
    }
    const purposeGrants = grants.filter((grant) => grant.purposes.includes(purpose));
    if (purposeGrants.length === 0) {
      withhold("purpose_not_granted");
      continue;
    }
    const retainedGrants = purposeGrants.filter((grant) => now < Date.parse(grant.retainUntil));
    if (retainedGrants.length === 0) {
      withhold("expired");
      continue;
    }
    const activeGrants = retainedGrants.filter((grant) =>
      grant.revokedAt === undefined || now < Date.parse(grant.revokedAt));
    if (activeGrants.length === 0) {
      withhold("revoked");
      continue;
    }

    const record: PerformanceRecord = {
      recordId: candidate.recordId,
      jobId: candidate.jobId,
      stepId: candidate.stepId,
      subject: { kernelId: subject.kernelId },
      responsibleRole: { operator: candidate.performedBy.operatorId ?? "unattributed" },
      issuer: candidate.issuer,
      claim: { capabilityId: candidate.claim.capabilityId, outcome: candidate.claim.outcome },
      requiredTier: candidate.requiredTier,
      evidenceTier: candidate.evidenceTier,
      decidedAt: candidate.decidedAt,
      disputeStatus: candidate.disputeStatus,
      correction: superseded.has(candidate.recordId) ? "superseded"
        : candidate.supersedes !== undefined ? "replaces_earlier" : "none_recorded",
    };
    // Digests require an explicit surviving grant for this purpose, even with multiple grants.
    if (activeGrants.some((grant) => grant.disclosure === "digests")) {
      record.bundleHash = candidate.bundleHash;
      record.eventHashes = [...candidate.eventHashes];
    }
    records.push(record);
  }
  records.sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt)
    || (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0));

  const body = {
    records,
    coverage: {
      purpose,
      from: request.from ?? null,
      to: request.to ?? null,
      candidates: candidates.length,
      included: records.length,
      withheld,
    },
  };
  return {
    ...body,
    bodyDigest: `sha256:${createHash("sha256").update(canonicalize(body)).digest("hex")}`,
  };
}
