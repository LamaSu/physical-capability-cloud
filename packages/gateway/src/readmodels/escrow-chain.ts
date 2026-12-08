/** Chain attribution from each escrow's own funding link; no configuration or chain reads. */
import type { EscrowChainView } from "@pcc/spec";
import { and, eq, or, schema, sql } from "@pcc/store";
import { isBuyerFundedEscrowRow } from "../services/buyer-funded-escrow.js";
import { chainClassOf } from "./recorded-deployment.js";
import type { JobExecutionDb } from "./job-execution.js";

export interface EscrowChainEvidence {
  sessions: ReadonlyArray<{ cwmId: string | null; jobId: string | null }>;
  prepares: ReadonlyArray<{ jobId: string; chainId: number; escrow: string }>;
  finalized: ReadonlyArray<{ chainId: number; escrow: string }>;
}

type Escrow = { cwmId?: string | null; contractAddress?: string | null; version?: string | null };
const nonBlank = (value: string | null | undefined): value is string => typeof value === "string" && value.trim() !== "";
const fundingKey = (chainId: number, escrow: string) => `${chainId}:${escrow.toLowerCase()}`;

export const UNKNOWN_CHAIN: EscrowChainView = Object.freeze({ chainId: null, chainClass: "unknown", basis: "none" });

export function buildEscrowChainIndex(evidence: EscrowChainEvidence) {
  const jobsByCwm = new Map<string, Set<string>>();
  for (const session of evidence.sessions) {
    if (!nonBlank(session.cwmId) || !nonBlank(session.jobId)) continue;
    const jobs = jobsByCwm.get(session.cwmId) ?? new Set<string>();
    jobs.add(session.jobId);
    jobsByCwm.set(session.cwmId, jobs);
  }
  const preparesByJob = new Map<string, EscrowChainEvidence["prepares"][number][]>();
  for (const prepare of evidence.prepares) {
    const rows = preparesByJob.get(prepare.jobId) ?? [];
    rows.push(prepare);
    preparesByJob.set(prepare.jobId, rows);
  }
  const finalized = new Set(evidence.finalized.map((row) => fundingKey(row.chainId, row.escrow)));
  return { jobsByCwm, preparesByJob, finalized };
}

export function resolveEscrowChain(escrow: Escrow, index: ReturnType<typeof buildEscrowChainIndex>): EscrowChainView {
  if (!isBuyerFundedEscrowRow(escrow) || !nonBlank(escrow.cwmId)) return UNKNOWN_CHAIN;
  const jobs = index.jobsByCwm.get(escrow.cwmId);
  if (!jobs?.size) return UNKNOWN_CHAIN;
  const prepares = [...jobs].flatMap((job) => index.preparesByJob.get(job) ?? []);
  if (prepares.length !== 1) return UNKNOWN_CHAIN;
  const prepare = prepares[0]!;
  if (!nonBlank(escrow.contractAddress) || prepare.escrow.toLowerCase() !== escrow.contractAddress.toLowerCase()) return UNKNOWN_CHAIN;
  return {
    chainId: prepare.chainId,
    chainClass: chainClassOf(prepare.chainId),
    basis: index.finalized.has(fundingKey(prepare.chainId, prepare.escrow)) ? "funding_record" : "prepare_row",
  };
}

export function readAllEscrowChainEvidence(db: JobExecutionDb): EscrowChainEvidence {
  const s = schema.negotiationSessions;
  const p = schema.fundingPrepares;
  const f = schema.escrowFunding;
  return {
    sessions: db.select({ cwmId: s.cwmId, jobId: s.jobId }).from(s).where(sql`${s.cwmId} is not null`).all(),
    prepares: db.select({ jobId: p.jobId, chainId: p.chainId, escrow: p.escrow }).from(p).all(),
    finalized: db.select({ chainId: f.chainId, escrow: f.escrow }).from(f).where(eq(f.finality, "finalized")).all(),
  };
}

export function readEscrowChainEvidenceFor(db: JobExecutionDb, escrow: Escrow): EscrowChainEvidence {
  if (!isBuyerFundedEscrowRow(escrow) || !nonBlank(escrow.cwmId)) return { sessions: [], prepares: [], finalized: [] };
  const s = schema.negotiationSessions;
  const p = schema.fundingPrepares;
  const f = schema.escrowFunding;
  const sessions: EscrowChainEvidence["sessions"] = db.select({ cwmId: s.cwmId, jobId: s.jobId }).from(s).where(eq(s.cwmId, escrow.cwmId)).all();
  const jobs = [...new Set(sessions.map((row) => row.jobId).filter(nonBlank))];
  const prepares: EscrowChainEvidence["prepares"][number][] = [];
  for (let offset = 0; offset < jobs.length; offset += 500) {
    prepares.push(...db.select({ jobId: p.jobId, chainId: p.chainId, escrow: p.escrow }).from(p)
      .where(sql`${p.jobId} in (${sql.join(jobs.slice(offset, offset + 500).map((jobId) => sql`${jobId}`), sql`, `)})`).all());
  }
  const finalized: EscrowChainEvidence["finalized"][number][] = [];
  const identities = [...new Map(prepares.map((row) => [fundingKey(row.chainId, row.escrow), row])).values()];
  // Each identity uses two SQL parameters, keeping every query below SQLite's parameter limit.
  for (let offset = 0; offset < identities.length; offset += 250) {
    finalized.push(...db.select({ chainId: f.chainId, escrow: f.escrow }).from(f).where(and(
      eq(f.finality, "finalized"),
      or(...identities.slice(offset, offset + 250).map((row) => and(eq(f.chainId, row.chainId), eq(sql`lower(${f.escrow})`, row.escrow.toLowerCase())))),
    )).all());
  }
  return { sessions, prepares, finalized };
}

