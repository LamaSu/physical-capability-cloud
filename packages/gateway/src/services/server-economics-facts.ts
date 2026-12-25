/**
 * Resolve accept-time economics facts from trusted server inputs and sources.
 * Submission text supplies only an agreement and plan-node lookup keys. Missing
 * sources refuse by name; agreement values never substitute for registry facts.
 * This service stores nothing and does not consume reservations or wire routes.
 */

import { Buffer } from "node:buffer";
import { types as utilTypes } from "node:util";
import { RateScheduleSchema, SETTLEMENT_TOKEN_DECIMALS, assertScheduleIsWellFormed, computeScheduleHash, type RateSchedule } from "@pcc/spec";
import {
  EconomicAgreementSchema,
  IdSchema,
  HashSchema,
  LicenseSchema,
  ServerEconomicsFactsSchema,
  ZERO_ADDRESS,
  agreementUnitGross,
  netSplitterFor,
  type AcceptedAgreementHashes,
  type EconomicAgreement,
  type IntendedUse,
  type IpAnchor,
  type License,
  type ServerEconomicsFacts,
  type ServerUnitFacts,
} from "@pcc/spec/economics";
import { z } from "zod";
import { getRepos } from "../db.js";
import type { EconomicsBinding } from "./external-plan-seam.js";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_SCHEDULE_LOOKUPS = 64;
const MAX_FORBIDDEN_RECIPIENTS = 64;
const MAX_PLAN_NODES = 1024;
const MAX_REQUEST_JSON_BYTES = 1_048_576;

const setting = (value: unknown): string => (typeof value === "string" ? value : "");

/** Shared with the preview: an unset or malformed configured fee is unavailable. */
export function configuredProtocolFee(env: NodeJS.ProcessEnv = process.env): { feeBps: number; feeRecipient: string | null } | null {
  const raw = setting(env.PCC_PROTOCOL_FEE_BPS);
  if (raw.trim() === "") return null;
  const feeBps = Number(raw);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000) return null;
  const recipient = setting(env.PCC_PROTOCOL_FEE_RECIPIENT).trim();
  if (feeBps === 0) return { feeBps, feeRecipient: null };
  return ADDRESS.test(recipient) ? { feeBps, feeRecipient: recipient } : null;
}

export function protocolFeePolicy(env: NodeJS.ProcessEnv = process.env): { feeBps: number; feeRecipient: string } | null {
  const fee = configuredProtocolFee(env);
  // A nonzero fee must be receivable before accept-time facts can be resolved.
  if (fee === null || (fee.feeBps > 0 && fee.feeRecipient?.toLowerCase() === ZERO_ADDRESS)) return null;
  return { feeBps: fee.feeBps, feeRecipient: fee.feeRecipient ?? ZERO_ADDRESS };
}

type ForbiddenRead =
  | { ok: true; addresses: string[] }
  | { ok: false; refusal: EconomicsFactsRefusal };

function readForbiddenRecipients(env: NodeJS.ProcessEnv): ForbiddenRead {
  const entries = setting(env.PCC_FORBIDDEN_RECIPIENTS)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (entries.length === 0) return { ok: false, refusal: { code: "FORBIDDEN_RECIPIENTS_NOT_CONFIGURED" } };
  const bad = entries.findIndex((s) => !ADDRESS.test(s));
  if (bad >= 0) return { ok: false, refusal: { code: "FORBIDDEN_RECIPIENTS_INVALID", detail: `entry ${bad + 1}` } };
  const addresses = [...new Set(entries.map((s) => s.toLowerCase()))];
  if (addresses.length > MAX_FORBIDDEN_RECIPIENTS) {
    return { ok: false, refusal: { code: "FORBIDDEN_RECIPIENTS_INVALID", detail: `more than ${MAX_FORBIDDEN_RECIPIENTS} entries` } };
  }
  return { ok: true, addresses };
}

/** Schedule identifiers for lookup only; callers supply parsed or server-owned data. */
export function namedScheduleHashes(agreement: unknown): string[] {
  const hashes = new Set<string>();
  const visit = (rule: unknown) => {
    if (typeof rule !== "object" || rule === null) return;
    const r = rule as { kind?: unknown; scheduleHash?: unknown; rateSource?: { scheduleHash?: unknown } | null };
    if (r.kind === "percent_by_schedule" && typeof r.scheduleHash === "string") hashes.add(r.scheduleHash.toLowerCase());
    if (r.kind === "percent" && r.rateSource && typeof r.rateSource.scheduleHash === "string") hashes.add(r.rateSource.scheduleHash.toLowerCase());
  };
  const ag = agreement as { clauses?: unknown; licenses?: unknown } | null;
  if (ag && Array.isArray(ag.clauses)) for (const c of ag.clauses) visit((c as { rule?: unknown })?.rule);
  if (ag && Array.isArray(ag.licenses)) {
    for (const l of ag.licenses) {
      const payments = (l as { requires?: { payments?: unknown } })?.requires?.payments;
      if (Array.isArray(payments)) for (const p of payments) visit((p as { rule?: unknown })?.rule);
    }
  }
  return [...hashes].slice(0, MAX_SCHEDULE_LOOKUPS);
}

export interface SealedSchedules {
  available: boolean;
  schedules: RateSchedule[];
}

/** Only usable sealed bodies are returned; unavailable registries leave preview pins unverified. */
export function sealedSchedules(hashes: readonly string[]): SealedSchedules {
  const out: RateSchedule[] = [];
  if (hashes.length === 0) return { available: true, schedules: out };
  let repos: ReturnType<typeof getRepos>;
  try {
    repos = getRepos();
  } catch {
    return { available: false, schedules: out };
  }
  for (const h of hashes) {
    const record = repos.contributors.getSchedule(h);
    if (!record) continue;
    try {
      const body = {
        scheduleHash: record.scheduleHash,
        version: record.version,
        segments: JSON.parse(record.segmentsJson),
        ...(record.notes !== null ? { notes: record.notes } : {}),
        publishedAt: record.publishedAt,
      } as RateSchedule;
      assertScheduleIsWellFormed(body);
      if (computeScheduleHash(body).toLowerCase() !== record.scheduleHash.toLowerCase()) continue;
      out.push(body);
    } catch {
      // Skip corrupt stored bodies; the rate pins they would verify remain unverified.
    }
  }
  return { available: true, schedules: out };
}

const RATE_FACT_SEGMENT_KINDS: ReadonlySet<string> = new Set(["capture-class-indexed", "adoption-indexed"]);

export const ECONOMICS_FACTS_REFUSAL_CODES = [
  "AGREEMENT_UNREADABLE",
  "PLAN_INVALID",
  "CLOCK_INVALID",
  "CURRENCY_NOT_SUPPORTED",
  "FEE_NOT_CONFIGURED",
  "FORBIDDEN_RECIPIENTS_NOT_CONFIGURED",
  "FORBIDDEN_RECIPIENTS_INVALID",
  "SCHEDULE_REGISTRY_UNAVAILABLE",
  "RATE_FACTS_UNAVAILABLE",
  "LICENSE_REGISTRY_UNAVAILABLE",
  "PARTY_REGISTRY_UNAVAILABLE",
  "INTENDED_USE_UNAVAILABLE",
  "UNIT_FACTS_UNAVAILABLE",
  "SERVER_FACTS_INVALID",
] as const;
export type EconomicsFactsRefusalCode = (typeof ECONOMICS_FACTS_REFUSAL_CODES)[number];

export interface EconomicsFactsRefusal {
  code: EconomicsFactsRefusalCode;
  detail?: string;
}

export interface PlanNodeRef {
  nodeId: string;
  capabilityId: string;
}

/** The only fields admitted in the untrusted submission text. */
export interface EconomicsFactsRequest {
  agreement: unknown;
  nodes: readonly PlanNodeRef[];
}

/** Settlement context supplied separately by trusted server code. */
export interface EconomicsFactsServer {
  currency: string;
  now: number;
}

export type EconomicsAcceptance =
  | ({ kind: "accepted" } & AcceptedAgreementHashes)
  | { kind: "payer-accepts-now" };

export interface EconomicsBindingServer extends EconomicsFactsServer {
  acceptance: EconomicsAcceptance;
}

/** Server wiring. Null denotes a missing source, never an authoritative empty registry. */
export interface EconomicsFactsSources {
  env: NodeJS.ProcessEnv;
  sealedSchedules(hashes: readonly string[]): SealedSchedules;
  licenseRegistry: ((licenseId: string, version: number) => License | null) | null;
  /** Optional current IP link; no source means no anchor is supplied. */
  ipAnchorOf?: ((subject: string) => IpAnchor | null) | null;
  partyRegistry: ((partyId: string) => string | null) | null;
  intendedUse: ((nodes: readonly PlanNodeRef[]) => IntendedUse | null) | null;
  unitFacts: ((nodes: readonly PlanNodeRef[]) => Record<string, ServerUnitFacts> | null) | null;
}

export function productionEconomicsFactsSources(): EconomicsFactsSources {
  return { env: process.env, sealedSchedules, licenseRegistry: null, ipAnchorOf: null, partyRegistry: null, intendedUse: null, unitFacts: null };
}

export type ServerEconomicsFactsResult =
  | { ok: true; facts: ServerEconomicsFacts }
  | { ok: false; refusals: EconomicsFactsRefusal[] };

function readRequestJson(submissionJson: unknown): unknown {
  // Refuse non-strings without reflection, property reads or coercion.
  if (typeof submissionJson !== "string") return undefined;
  try {
    if (Buffer.byteLength(submissionJson, "utf8") > MAX_REQUEST_JSON_BYTES) return undefined;
    const request: unknown = JSON.parse(submissionJson);
    if (typeof request !== "object" || request === null || Array.isArray(request)) return undefined;
    if (Object.keys(request).some((key) => key !== "agreement" && key !== "nodes")) return undefined;
    return request;
  } catch {
    return undefined;
  }
}

function field(from: unknown, key: string): unknown {
  try {
    if (typeof from !== "object" || from === null || utilTypes.isProxy(from)) return undefined;
    const d = Object.getOwnPropertyDescriptor(from, key);
    return d !== undefined && "value" in d ? d.value : undefined;
  } catch {
    return undefined;
  }
}

const MAX_COPY_DEPTH = 64;
const MAX_COPY_ARRAY_LENGTH = 65_536;
const MAX_COPY_VALUES = 1_000_000;
const MAX_COPY_WORK = 2 * MAX_COPY_VALUES;

const NOT_DATA: unique symbol = Symbol("not-data");

export type OwnedJson = { ok: true; value: unknown } | { ok: false };

/**
 * Bounded plain-data copy for parsed submissions and trusted source answers.
 * Proxies are refused before reflection; accessors and coercion hooks never run.
 * Exotic host wrappers are outside this helper's contract; public admission takes text only.
 */
export function ownedJson(root: unknown): OwnedJson {
  let values = 0;
  let work = 0;
  const examine = (keys: number): void => {
    work += keys;
    if (work > MAX_COPY_WORK) throw NOT_DATA;
  };
  const onPath = new Set<object>();
  const copy = (v: unknown, depth: number): unknown => {
    if (++values > MAX_COPY_VALUES) throw NOT_DATA;
    if (v === null || typeof v === "string" || typeof v === "boolean" || typeof v === "number") return v;
    if (typeof v !== "object" || utilTypes.isProxy(v)) throw NOT_DATA;
    if (depth >= MAX_COPY_DEPTH || onPath.has(v)) throw NOT_DATA;
    onPath.add(v);
    try {
      if (Array.isArray(v)) {
        const length: unknown = Object.getOwnPropertyDescriptor(v, "length")?.value;
        if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > MAX_COPY_ARRAY_LENGTH) throw NOT_DATA;
        examine(1 + length);
        const out: unknown[] = [];
        for (let i = 0; i < length; i++) {
          const d = Object.getOwnPropertyDescriptor(v, i);
          if (d === undefined || !("value" in d)) throw NOT_DATA;
          out.push(copy(d.value, depth + 1));
        }
        return out;
      }
      const proto: unknown = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw NOT_DATA;
      const keys = Reflect.ownKeys(v);
      examine(keys.length);
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        if (typeof key === "symbol") throw NOT_DATA;
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (d === undefined || !d.enumerable) continue;
        if (!("value" in d)) throw NOT_DATA;
        Object.defineProperty(out, key, { value: copy(d.value, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      onPath.delete(v);
    }
  };
  try {
    return { ok: true, value: copy(root, 0) };
  } catch {
    return { ok: false };
  }
}

const SealedSchedulesSchema = z.object({ available: z.boolean(), schedules: z.array(RateScheduleSchema).max(MAX_SCHEDULE_LOOKUPS) }).strict();

// Reuse the binding's anchor shape so source validation follows the same contract.
const IpAnchorsSchema = ServerEconomicsFactsSchema.innerType().shape.ipAnchors.unwrap();

const PlanNodesSchema = z
  .array(z.object({ nodeId: IdSchema, capabilityId: IdSchema }).strict())
  .max(MAX_PLAN_NODES)
  .refine((ns) => new Set(ns.map((n) => n.nodeId)).size === ns.length, "a node is listed twice");

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function assemble(agreementCopy: OwnedJson, request: unknown, server: EconomicsFactsServer, sources: EconomicsFactsSources): ServerEconomicsFactsResult {
  const refusals: EconomicsFactsRefusal[] = [];
  const env: NodeJS.ProcessEnv = sources.env ?? {};
  const parsed = agreementCopy.ok ? EconomicAgreementSchema.safeParse(agreementCopy.value) : null;
  const ag: EconomicAgreement | null = parsed !== null && parsed.success ? parsed.data : null;
  if (ag === null) refusals.push({ code: "AGREEMENT_UNREADABLE" });
  const nodesCopy = ownedJson(field(request, "nodes"));
  const nodesParsed = nodesCopy.ok ? PlanNodesSchema.safeParse(nodesCopy.value) : null;
  const nodes: PlanNodeRef[] | null = nodesParsed !== null && nodesParsed.success ? nodesParsed.data : null;
  if (nodes === null) refusals.push({ code: "PLAN_INVALID" });
  const now = field(server, "now");
  const clockOk = typeof now === "number" && Number.isSafeInteger(now) && now >= 0;
  if (!clockOk) refusals.push({ code: "CLOCK_INVALID" });
  const code = field(server, "currency");
  const decimals = typeof code === "string" && Object.prototype.hasOwnProperty.call(SETTLEMENT_TOKEN_DECIMALS, code) ? SETTLEMENT_TOKEN_DECIMALS[code] : undefined;
  if (decimals === undefined) refusals.push({ code: "CURRENCY_NOT_SUPPORTED" });
  const fee = protocolFeePolicy(env);
  if (fee === null) refusals.push({ code: "FEE_NOT_CONFIGURED" });
  const forbidden = readForbiddenRecipients(env);
  if (!forbidden.ok) refusals.push(forbidden.refusal);
  let schedules: RateSchedule[] = [];
  if (ag !== null) {
    const answer: unknown = sources.sealedSchedules(namedScheduleHashes(ag));
    const copy = ownedJson(answer);
    const sealed = copy.ok ? SealedSchedulesSchema.safeParse(copy.value) : null;
    if (sealed === null || !sealed.success) refusals.push({ code: "SERVER_FACTS_INVALID", detail: "schedules (the registry answered malformed schedules)" });
    else if (!sealed.data.available) refusals.push({ code: "SCHEDULE_REGISTRY_UNAVAILABLE" });
    else {
      schedules = sealed.data.schedules;
      if (schedules.some((s) => s.segments.some((seg) => RATE_FACT_SEGMENT_KINDS.has(seg.kind)))) refusals.push({ code: "RATE_FACTS_UNAVAILABLE" });
    }
  }
  // Registry answers are copied and validated before their fields drive further lookups.
  const licenses: License[] = [];
  const lookedUp = new Set<string>();
  const licenseOf = sources.licenseRegistry;
  if (licenseOf === null) refusals.push({ code: "LICENSE_REGISTRY_UNAVAILABLE" });
  const loadLicense = (licenseId: string, version: number): void => {
    const key = `${licenseId}@${version}`;
    if (licenseOf === null || lookedUp.has(key)) return;
    lookedUp.add(key);
    const answer: unknown = licenseOf.call(sources, licenseId, version);
    if (answer === null) return; // A known registry with no row stays LICENSE_NOT_REGISTERED in the binding.
    const copy = ownedJson(answer);
    const row = copy.ok ? LicenseSchema.safeParse(copy.value) : null;
    if (row === null || !row.success) {
      refusals.push({ code: "SERVER_FACTS_INVALID", detail: "licenses (the registry answered a malformed license)" });
      return;
    }
    if (`${row.data.licenseId}@${row.data.version}` !== key) {
      refusals.push({ code: "SERVER_FACTS_INVALID", detail: "licenses (the registry answered for another license)" });
      return;
    }
    licenses.push(row.data);
  };
  if (ag !== null) {
    const cited = new Map(ag.licenses.map((l) => [`${l.licenseId}@${l.version}`, l] as const));
    for (const key of [...cited.keys()].sort(cmp)) {
      const l = cited.get(key)!;
      loadLicense(l.licenseId, l.version);
    }
  }
  // Subjects from the agreement are lookup keys only. Both anchors and their current
  // license bodies come from sources; the binding compares the cited version to them.
  let ipAnchors: IpAnchor[] | undefined;
  const anchorOf = sources.ipAnchorOf;
  if (anchorOf != null && ag !== null) {
    const subjects = new Set([
      ...ag.licenses.map((l) => l.subject),
      ...ag.units.flatMap((u) => u.components.map((c) => c.ref)),
    ]);
    const answers: unknown[] = [];
    const answeredSubjects: string[] = [];
    for (const subject of [...subjects].sort(cmp)) {
      const answer: unknown = anchorOf.call(sources, subject);
      if (answer !== null) {
        answers.push(answer);
        answeredSubjects.push(subject);
      }
    }
    const copy = ownedJson(answers);
    const checked = copy.ok ? IpAnchorsSchema.safeParse(copy.value) : null;
    if (checked === null || !checked.success || checked.data.some((anchor, i) => anchor.subject !== answeredSubjects[i])) {
      refusals.push({ code: "SERVER_FACTS_INVALID", detail: "ipAnchors" });
    } else {
      ipAnchors = checked.data;
      for (const anchor of ipAnchors) loadLicense(anchor.licenseId, anchor.version);
    }
  }
  const parties: Array<{ partyId: string; payTo: string }> = [];
  const payToOf = sources.partyRegistry;
  if (payToOf === null) refusals.push({ code: "PARTY_REGISTRY_UNAVAILABLE" });
  else if (ag !== null) {
    const ids = new Set(ag.parties.map((p) => p.partyId));
    for (const l of licenses) {
      ids.add(l.licensor);
      for (const q of l.requires.payments) if ("distribution" in q.payee) for (const d of q.payee.distribution) ids.add(d.party);
    }
    for (const partyId of [...ids].sort(cmp)) {
      const payTo = payToOf.call(sources, partyId);
      if (payTo !== null) parties.push({ partyId, payTo });
    }
  }
  const useOf = sources.intendedUse;
  const intendedUse = useOf !== null && nodes !== null ? useOf.call(sources, nodes) : null;
  if (useOf === null || (nodes !== null && intendedUse === null)) refusals.push({ code: "INTENDED_USE_UNAVAILABLE" });
  const factsOf = sources.unitFacts;
  const unitFacts = factsOf !== null && nodes !== null ? factsOf.call(sources, nodes) : null;
  if (factsOf === null || (nodes !== null && unitFacts === null)) refusals.push({ code: "UNIT_FACTS_UNAVAILABLE" });
  if (refusals.length > 0 || fee === null || !forbidden.ok) return { ok: false, refusals: ordered(refusals) };
  const factsCopy = ownedJson({
    feeBps: fee.feeBps,
    feeRecipient: fee.feeRecipient,
    currency: { code, decimals },
    now,
    intendedUse,
    licenses,
    ...(ipAnchors !== undefined ? { ipAnchors } : {}),
    parties,
    unitFacts,
    schedules,
    forbiddenRecipients: forbidden.addresses,
  });
  const checked = factsCopy.ok ? ServerEconomicsFactsSchema.safeParse(factsCopy.value) : null;
  if (checked === null || !checked.success) {
    const detail = checked === null ? "unreadable" : checked.error.issues[0]?.path.join(".") || "(root)";
    return { ok: false, refusals: [{ code: "SERVER_FACTS_INVALID", detail }] };
  }
  return { ok: true, facts: checked.data };
}

function ordered(refusals: readonly EconomicsFactsRefusal[]): EconomicsFactsRefusal[] {
  const byCode = new Map<EconomicsFactsRefusalCode, EconomicsFactsRefusal>();
  for (const r of refusals) if (!byCode.has(r.code)) byCode.set(r.code, r);
  return ECONOMICS_FACTS_REFUSAL_CODES.flatMap((c) => (byCode.has(c) ? [byCode.get(c)!] : []));
}

/** Parse bounded JSON without a reviver, then resolve facts using only server sources. */
export function serverEconomicsFacts(
  submissionJson: unknown,
  server: EconomicsFactsServer,
  sources: EconomicsFactsSources = productionEconomicsFactsSources(),
): ServerEconomicsFactsResult {
  const request = readRequestJson(submissionJson);
  return assemble(ownedJson(field(request, "agreement")), request, server, sources);
}

export type EconomicsBindingResult =
  | { ok: true; binding: EconomicsBinding; facts: ServerEconomicsFacts }
  | { ok: false; refusals: EconomicsFactsRefusal[] };

const AcceptanceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("accepted"),
    agreementHash: HashSchema,
    economicTermsHash: HashSchema,
    rightsTermsHash: HashSchema,
  }).strict(),
  z.object({ kind: z.literal("payer-accepts-now") }).strict(),
]);

/** Only the explicit payer-accepts-now tag maps to the binding's null sentinel. */
function acceptedHashes(server: EconomicsBindingServer): AcceptedAgreementHashes | null | undefined {
  const copy = ownedJson(field(server, "acceptance"));
  const parsed = copy.ok ? AcceptanceSchema.safeParse(copy.value) : null;
  if (parsed === null || !parsed.success) return undefined;
  if (parsed.data.kind === "payer-accepts-now") return null;
  return {
    agreementHash: parsed.data.agreementHash,
    economicTermsHash: parsed.data.economicTermsHash,
    rightsTermsHash: parsed.data.rightsTermsHash,
  } as AcceptedAgreementHashes;
}

/** Both halves of the binding keep the same owned agreement used for registry lookups. */
export function economicsBindingFor(
  submissionJson: unknown,
  server: EconomicsBindingServer,
  sources: EconomicsFactsSources = productionEconomicsFactsSources(),
): EconomicsBindingResult {
  const request = readRequestJson(submissionJson);
  const copy = ownedJson(field(request, "agreement"));
  const assembled = assemble(copy, request, server, sources);
  if (!assembled.ok) return assembled;
  const agreement = copy.ok ? copy.value : undefined;
  // Invalid acceptance stays undefined so netSplitterFor refuses it at its acceptance check.
  const accepted = acceptedHashes(server) as AcceptedAgreementHashes | null;
  return {
    ok: true,
    facts: assembled.facts,
    binding: {
      unitGross: () => agreementUnitGross(agreement),
      splitNet: netSplitterFor({ agreement, accepted, server: assembled.facts }),
    },
  };
}
