import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, schema, sql } from "@pcc/store";
import { getStore } from "../db.js";
import { writeJobStatusGuarded } from "./settlement-owned-status.js";

export const JOB_CLAIM_LEASE_SECONDS = 120;
export const JOB_CLAIM_SWEEP_SECONDS = 60;
export const JOB_CLAIM_HOLD_SECONDS = 90_000;

const MESSAGES = {
  job_not_found: "The requested job does not exist.",
  kernel_mismatch: "The requested kernel does not match the job's kernel.",
  kernel_signer_required: "Register the kernel's signing key before claiming or renewing a job.",
  stopped: "The kernel's emergency stop is active.",
  stop_unavailable: "The kernel's emergency stop state is unavailable.",
  not_accepting_jobs: "Send a heartbeat with acceptingJobs true to accept new jobs again.",
  paid_job_not_claimable: "A job with a settlement record cannot be claimed.",
  not_claimable: "The job is not queued or already has a claim.",
  not_claimed: "The job has no claim to renew.",
  claim_token_required: "Supply the claim token as 64 lowercase hexadecimal characters.",
  token_mismatch: "The claim token does not match this job's claim.",
  lease_expired: "The job claim's lease has expired.",
  claim_ended: "The job claim has ended.",
  hold_cap_reached: "The job claim has reached its 25 hour hold cap.",
} as const;

export function jobClaimRefusal(error: keyof typeof MESSAGES) {
  return {
    status: error === "job_not_found" ? 404 : error === "stop_unavailable" ? 503 : 409,
    body: { error, message: MESSAGES[error] },
  };
}

export function isClaimToken(token: unknown): token is string {
  return typeof token === "string" && token.length === 64 && /^[0-9a-f]{64}$/.test(token);
}

export function hashClaimToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function claimTokenMatches(token: string, storedHash: string): boolean {
  const actual = Buffer.from(hashClaimToken(token), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function findJobClaim(jobId: string) {
  return getStore().db.select().from(schema.jobClaims).where(eq(schema.jobClaims.jobId, jobId)).get();
}

type JobClaim = NonNullable<ReturnType<typeof findJobClaim>>;

export function endJobClaim(jobId: string, reason: string, now = new Date()): number {
  return getStore().db.update(schema.jobClaims)
    .set({ endedAt: now.toISOString(), endReason: reason })
    .where(and(eq(schema.jobClaims.jobId, jobId), sql`${schema.jobClaims.endedAt} IS NULL`))
    .run().changes;
}

/** Fail only the originally claimed kernel's open job, then end the lease even if refused. */
export function expireJobClaim(claim: JobClaim, now = new Date()): number {
  return getStore().db.transaction(() => {
    const current = findJobClaim(claim.jobId);
    if (!current || current.endedAt !== null) return 0;
    writeJobStatusGuarded(claim.jobId, "failed", undefined, claim.kernelId);
    return endJobClaim(claim.jobId, "lease_expired", now);
  });
}

/** Shared ordered token gates for renew, job-status and evidence. */
export function checkClaimToken(claim: JobClaim, token: unknown, now = new Date()) {
  if (!isClaimToken(token)) return jobClaimRefusal("claim_token_required");
  if (!claimTokenMatches(token, claim.tokenHash)) return jobClaimRefusal("token_mismatch");
  if (claim.endedAt !== null) {
    return jobClaimRefusal(claim.endReason === "lease_expired" ? "lease_expired" : "claim_ended");
  }
  if (now.toISOString() >= claim.leaseExpiresAt) {
    expireJobClaim(claim, now);
    return jobClaimRefusal("lease_expired");
  }
  return null;
}

export function sweepExpiredJobClaims(now = new Date()): number {
  const claims = getStore().db.select().from(schema.jobClaims)
    .where(and(sql`${schema.jobClaims.endedAt} IS NULL`, sql`${schema.jobClaims.leaseExpiresAt} <= ${now.toISOString()}`))
    .all();
  return claims.reduce((count, claim) => count + expireJobClaim(claim, now), 0);
}

let activeTimer: NodeJS.Timeout | null = null;

export function startJobClaimSweeper() {
  if (!activeTimer) {
    activeTimer = setInterval(() => {
      try {
        sweepExpiredJobClaims();
      } catch (error) {
        console.error("[job-claim-sweeper] sweep failed:", error);
      }
    }, JOB_CLAIM_SWEEP_SECONDS * 1000);
    activeTimer.unref();
  }
  return { stop: stopJobClaimSweeper, intervalSec: JOB_CLAIM_SWEEP_SECONDS };
}

export function stopJobClaimSweeper(): void {
  if (activeTimer) clearInterval(activeTimer);
  activeTimer = null;
}
