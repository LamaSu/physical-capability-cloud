import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, index, check } from "drizzle-orm/sqlite-core";

/** One permanent claim per job; only the token's digest is persisted. */
export const jobClaims = sqliteTable("job_claims", {
  jobId: text("job_id").primaryKey(),
  kernelId: text("kernel_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  claimedAt: text("claimed_at").notNull(),
  leaseExpiresAt: text("lease_expires_at").notNull(),
  endedAt: text("ended_at"),
  endReason: text("end_reason"),
}, (table) => [index("job_claims_lease_expires_at_idx").on(table.leaseExpiresAt)]);

/** Absent rows mean accepting; only boolean heartbeats write this flag. */
export const kernelAcceptingJobs = sqliteTable("kernel_accepting_jobs", {
  kernelId: text("kernel_id").primaryKey(),
  accepting: integer("accepting").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [check("kernel_accepting_jobs_boolean", sql`${table.accepting} IN (0, 1)`)]);
