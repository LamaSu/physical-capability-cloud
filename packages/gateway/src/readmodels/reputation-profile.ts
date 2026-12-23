/** Read-only stored-record profile; unavailable sources never become zeroes. */
import { eq, schema } from "@pcc/store";
import { ownerOf } from "../auth/kernel-authority.js";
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
 * Only a confirmed absence of a kernel and composition history is a 404. If
 * neither identifies the subject and either source failed, existence is unknown.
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
  const kernel = read(() => repos.kernels.findById(agentId));
  const row = kernel.ok ? kernel.value : undefined;
  const noOperator = !!row && ownerOf(row.operatorAddress) === null;
  // The composition engine credits the step's operator, shared by its kernels.
  const compositionAgentId = row ? row.operatorAddress : agentId;
  // Do not call getOrInitReputation: a profile read must never create a row.
  const reputation = read(() => {
    if (ownerOf(compositionAgentId) === null) return undefined;
    const db = getStore().db;
    const record = db.select().from(schema.agentReputations)
      .where(eq(schema.agentReputations.agentId, compositionAgentId)).get();
    if (!record) return undefined;
    const delta = db.select({ seq: schema.reputationDeltas.seq }).from(schema.reputationDeltas)
      .where(eq(schema.reputationDeltas.agentId, compositionAgentId)).get();
    const hasCounts = record.positiveContributions > 0 || record.negativeContributions > 0
      || record.disputesUpheld > 0 || record.disputesRejected > 0;
    return { record, hasHistory: hasCounts && delta !== undefined };
  });

  if (!row && !(reputation.ok && reputation.value?.hasHistory)) {
    if (!kernel.ok || !reputation.ok) throw new ReputationProfileSourceError();
    return undefined;
  }

  const kernelUnavailable = !kernel.ok ? "source_unreadable" : "not_a_kernel";
  const record = reputation.ok ? reputation.value?.record : undefined;
  const operatorScore = !!row || record?.kind === "operator-kernel";
  const compositionScore = !reputation.ok
    ? unavailable("source_unreadable")
    : !record
      ? unavailable(noOperator ? "no_operator" : "no_record")
      : !reputation.value?.hasHistory
        ? unavailable("no_history")
        : {
          state: "measured" as const,
          agentId: record.agentId,
          score: record.score,
          positiveContributions: record.positiveContributions,
          negativeContributions: record.negativeContributions,
          disputesUpheld: record.disputesUpheld,
          disputesRejected: record.disputesRejected,
          lastUpdatedAt: record.lastUpdatedAt,
          basis: operatorScore ? "operator_composition_deltas_shared_across_kernels" : "composition_deltas",
          rule: `${operatorScore ? "This is the operator's stored lifetime composition score and contribution and dispute counts, shared by all of that operator's kernels" : "This is the stored lifetime composition score and contribution and dispute counts"}; only delta presence was checked, the deltas were not replayed and physical work was not checked.`,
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
    subject: { id: agentId, kind: row ? "kernel" : record?.kind === "operator-kernel" ? "operator" : record?.kind },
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
