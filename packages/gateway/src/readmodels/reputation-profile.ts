/** Read-only stored-record profile; unavailable sources never become zeroes. */
import { eq, schema } from "@pcc/store";
import { getRepos, getStore } from "../db.js";
import { isTenantEnforceOn } from "../config/tenant-enforce.js";
import { isKernelStale } from "../facades/populators/staleness.js";

const WINDOW_DAYS = 30;
const MIN_SAMPLES = 5;

function read<T>(source: () => T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: source() };
  } catch {
    return { ok: false };
  }
}

const unavailable = (reason: string) => ({ state: "unavailable" as const, reason });

/**
 * Only a confirmed absence from both identity sources is a 404. If neither
 * source identifies the subject and either failed, its existence is unknown.
 */
export class ReputationProfileSourceError extends Error {}

export function readReputationProfile(agentId: string, now = Date.now()) {
  const asOf = new Date(now).toISOString();
  const from = now - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const inWindow = (timestamp: string | null) => {
    const at = timestamp === null ? NaN : Date.parse(timestamp);
    return at >= from && at <= now;
  };
  const repos = getRepos();
  // Do not call getOrInitReputation: a profile read must never create a row.
  const reputation = read(() => getStore().db.select().from(schema.agentReputations)
    .where(eq(schema.agentReputations.agentId, agentId)).get());
  const kernel = read(() => repos.kernels.findById(agentId));

  if (!(kernel.ok && kernel.value) && !(reputation.ok && reputation.value)) {
    if (!kernel.ok || !reputation.ok) throw new ReputationProfileSourceError();
    return undefined;
  }

  const kernelUnavailable = !kernel.ok ? "source_unreadable" : "not_a_kernel";
  const row = kernel.ok ? kernel.value : undefined;
  const compositionScore = !reputation.ok
    ? unavailable("source_unreadable")
    : !reputation.value
      ? unavailable("no_record")
      : {
          state: "measured" as const,
          score: reputation.value.score,
          positiveContributions: reputation.value.positiveContributions,
          negativeContributions: reputation.value.negativeContributions,
          disputesUpheld: reputation.value.disputesUpheld,
          disputesRejected: reputation.value.disputesRejected,
          lastUpdatedAt: reputation.value.lastUpdatedAt,
          basis: "composition_deltas",
          rule: "This is the stored lifetime composition score and contribution and dispute counts; the deltas and physical work were not checked.",
        };

  const assuranceTier = row ? {
    state: "declared" as const,
    tier: row.maxAssuranceTier,
    basis: "kernel_record",
    rule: "This is the maximum assurance tier declared in the kernel record; the tier is not checked.",
  } : unavailable(kernelUnavailable);

  // These repositories cannot supply a tenant-independent count under enforcement.
  // Withhold the fields rather than publishing a tenant's slice as kernel history.
  const countsUnavailable = !row ? kernelUnavailable
    : isTenantEnforceOn() ? "tenant_scoped" : undefined;
  const bundles = countsUnavailable ? undefined
    : read(() => repos.evidence.findByKernel(agentId));
  const jobs = countsUnavailable ? undefined
    : read(() => repos.jobs.findByKernelAndStatus(agentId, "completed"));

  const evidenceTiers = (() => {
    if (countsUnavailable) return unavailable(countsUnavailable);
    if (!bundles?.ok) return unavailable("source_unreadable");
    const recent = bundles.value.filter((bundle) => inWindow(bundle.createdAt));
    if (recent.length < MIN_SAMPLES) return unavailable("insufficient_sample");
    const byTier: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
    for (const bundle of recent) {
      byTier[bundle.assuranceTier] = (byTier[bundle.assuranceTier] ?? 0) + 1;
    }
    return {
      state: "measured" as const,
      total: recent.length,
      byTier,
      basis: "stored_records",
      rule: "Stored bundles for this kernel created within the inclusive 30-day window are counted once by their recorded tier; the count does not check whether any bundle verified.",
    };
  })();

  const evidenceCompleteness = (() => {
    if (countsUnavailable) return unavailable(countsUnavailable);
    if (!jobs?.ok || !bundles?.ok) return unavailable("source_unreadable");
    const completed = jobs.value.filter((job) => inWindow(job.completedAt));
    if (completed.length < MIN_SAMPLES) return unavailable("insufficient_sample");
    const bestTierByJob = new Map<string, number>();
    for (const bundle of bundles.value) {
      // A qualifying bundle may predate the window, but cannot postdate this read.
      if (!(Date.parse(bundle.createdAt) <= now)) continue;
      bestTierByJob.set(bundle.jobId,
        Math.max(bestTierByJob.get(bundle.jobId) ?? -1, bundle.assuranceTier));
    }
    const withEvidence = completed.filter((job) =>
      (bestTierByJob.get(job.id) ?? -1) >= (job.assuranceTier ?? 0)).length;
    return {
      state: "measured" as const,
      completedJobs: completed.length,
      withEvidence,
      ratio: withEvidence / completed.length,
      basis: "stored_records",
      rule: "Each kernel job recorded completed within the inclusive 30-day window is counted once and covered when a bundle for that job and kernel stored by asOf meets or exceeds its tier, with a missing job tier treated as 0; bundles may predate the window and verification and evidence contents were not checked.",
    };
  })();

  const uptime = (() => {
    if (!row) return unavailable(kernelUnavailable);
    const listings = read(() => repos.capabilities.findByKernel(agentId));
    return {
      state: "unavailable" as const,
      reason: "no_heartbeat_history",
      rule: "Only the current heartbeat is stored; heartbeat history and an uptime rate were not measured.",
      current: listings.ok ? {
        state: "measured" as const,
        status: row.status,
        lastHeartbeat: row.lastHeartbeat,
        isStale: isKernelStale(row.status, row.lastHeartbeat, listings.value.length > 0, now),
        basis: "kernel_record",
        rule: "Current status and last heartbeat come from the kernel record; isKernelStale uses a 24-hour grace with a capability listing and 5 minutes otherwise, treats a missing or invalid heartbeat as infinitely old, and only flags online kernels; uptime history was not checked.",
      } : {
        ...unavailable("source_unreadable"),
        status: row.status,
        lastHeartbeat: row.lastHeartbeat,
        basis: "kernel_record",
        rule: "Current status and last heartbeat come from the kernel record; staleness could not be determined because capability listings were unreadable, and uptime history was not checked.",
      },
    };
  })();

  return {
    subject: { id: agentId, kind: row ? "kernel" : reputation.ok ? reputation.value?.kind : undefined },
    asOf,
    window: { days: WINDOW_DAYS, from: new Date(from).toISOString(), to: asOf },
    compositionScore,
    assuranceTier,
    evidenceTiers,
    evidenceCompleteness,
    uptime,
    qualityRating: { ...unavailable("not_read"), see: "GET /api/registry/reputation/:entityId" },
    responseTime: unavailable("not_measured"),
  };
}
