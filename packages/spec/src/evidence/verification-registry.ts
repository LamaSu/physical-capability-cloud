/** Pure, environment-bound verification registry log. The production gate is unchanged. */
import { createHash, createPublicKey, verify } from "node:crypto";
import { loadBuiltinCsds } from "../csd/registry.js";
import { CsdSchema, type CSD } from "../csd/schema.js";
import { canonicalize, canonicalSnapshot } from "../util/canonical.js";
import {
  COMMITTED_PROGRAM_REGISTRY, COMMITTED_STAGE_PREDICATES,
  checkCommittedProgramForTier, computeCommittedProgramHash, requiredRegistryPins, tierNumber,
  type CommittedProgram, type CommittedProgramEntry,
} from "./committed-program.js";
import { computeCsdEligibility } from "./eligibility.js";
import { getPrimitive, type EvidencePrimitiveDef } from "./primitives.js";
import { compileTierLadder, computeTierLadderDigest, PINNED_TIER_LADDER_DIGESTS } from "./tier-ladder.js";

export const REGISTRY_SCHEMA = "verification-registry/v1";
export const REGISTRY_ENTRY_KINDS = ["csd", "ladder", "program", "primitive"] as const;
export const REGISTRY_ENVIRONMENTS = ["production", "staging"] as const;
export const REGISTRY_SIGNERS: Readonly<Record<RegistryEnvironment, readonly string[]>> = Object.freeze({
  production: Object.freeze([] as string[]),
  staging: Object.freeze([] as string[]),
});
export const ADMISSION_THRESHOLD = 2;
export const REVOCATION_THRESHOLD = 1;
export const REGISTRY_ERROR_CODES = [
  "registry-shape", "entry-id-mismatch", "environment-mismatch", "chain-break",
  "rollback", "bad-signature", "below-threshold", "unknown-entry",
  "dependency-not-admitted", "duplicate-active", "not-admitted", "revoked",
  "primitive-not-admitted", "primitive-not-live", "not-conformant", "unverified-registry",
] as const;

export type RegistryEnvironment = (typeof REGISTRY_ENVIRONMENTS)[number];
export type RegistryEntryKind = (typeof REGISTRY_ENTRY_KINDS)[number];
export type RegistryErrorCode = (typeof REGISTRY_ERROR_CODES)[number];
export type RegistryEntryId = `0x${string}`;
interface EntryFields {
  schema: typeof REGISTRY_SCHEMA;
  publisher: string;
  dependencies: RegistryEntryId[];
  tests: string[];
  resources: string[];
  rights: string;
}
export type RegistryEntry = EntryFields & (
  | { kind: "csd"; body: CSD }
  | { kind: "ladder"; body: { csd: RegistryEntryId; digest: RegistryEntryId } }
  | { kind: "program"; body: { csd: RegistryEntryId; ladder: RegistryEntryId; tierKey: string; program: CommittedProgram } }
  | { kind: "primitive"; body: { primitiveId: string; vocabVersion: number } }
);
export interface RegistryEntryInput { id: RegistryEntryId; entry: RegistryEntry }
export interface RegistryScope { csdUrl: string; tierKey: string }
export type RegistryRecord = {
  schema: typeof REGISTRY_SCHEMA;
  environment: RegistryEnvironment;
  prev: RegistryEntryId;
  entry: RegistryEntryId;
} & (
  | { type: "admit"; kind: RegistryEntryKind; path: "qualification" | "fast"; scope: RegistryScope | null; supersedes: RegistryEntryId | null }
  | { type: "revoke"; reason: string }
);
export interface SignedRegistryRecord {
  record: RegistryRecord;
  signatures: { key: string; sig: string }[];
}
export interface RegistryGenesis {
  schema: typeof REGISTRY_SCHEMA;
  type: "genesis";
  environment: RegistryEnvironment;
  entries: RegistryEntryId[];
}
export interface VerifiedRegistry {
  readonly environment: RegistryEnvironment;
  readonly genesis: RegistryEntryId;
  readonly head: RegistryEntryId;
  readonly length: number;
}
export interface RegistryLogInput {
  environment: RegistryEnvironment;
  records: SignedRegistryRecord[];
  entries: RegistryEntryInput[];
  lastSeen: RegistryEntryId | null;
}
export type RegistryCheck = { ok: true } | { ok: false; code: RegistryErrorCode; reason: string };
export type RegistryVerifyResult = { ok: true; registry: VerifiedRegistry } |
  { ok: false; code: RegistryErrorCode; index: number | null; reason: string };
export type RegistryResolveResult = { ok: true; entry: null } |
  { ok: true; entry: CommittedProgramEntry; entryId: RegistryEntryId; head: RegistryEntryId } |
  { ok: false; code: RegistryErrorCode; reason: string };
export interface RegistryTestOptions {
  signers?: readonly string[];
  primitiveIndex?: ReadonlyMap<string, EvidencePrimitiveDef>;
}

const DIGEST = /^0x[0-9a-fA-F]{64}$/;
const KEY = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const CSD_URL = /^pcc:\/\/capabilities\/([A-Za-z0-9][A-Za-z0-9._-]*)\/v([1-9][0-9]*)$/;
function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}
const text = (value: unknown): value is string => typeof value === "string" && /^[\x20-\x7e]+$/.test(value);
const digest = (value: unknown): value is RegistryEntryId => typeof value === "string" && DIGEST.test(value);
const environment = (value: unknown): value is RegistryEnvironment => value === "production" || value === "staging";
const kind = (value: unknown): value is RegistryEntryKind => REGISTRY_ENTRY_KINDS.some((k) => value === k);
const hash = (value: unknown): RegistryEntryId => `0x${createHash("sha256").update(canonicalize(value), "utf8").digest("hex")}`;
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function programShape(value: unknown): boolean {
  return fields(value, ["version", "schemaHash", "stages"]) &&
    Number.isSafeInteger(value.version) && (value.version as number) > 0 && text(value.schemaHash) &&
    Array.isArray(value.stages) && value.stages.every((stage: unknown) =>
      fields(stage, ["id", "predicate"], ["eventType", "allowedProvenance"]) && text(stage.id) &&
      COMMITTED_STAGE_PREDICATES.some((p) => p === stage.predicate) &&
      (!Object.hasOwn(stage, "eventType") || text(stage.eventType)) &&
      (!Object.hasOwn(stage, "allowedProvenance") || (Array.isArray(stage.allowedProvenance) && stage.allowedProvenance.every(text))));
}
function entryShape(value: unknown): value is RegistryEntry {
  if (!fields(value, ["schema", "kind", "publisher", "dependencies", "tests", "resources", "rights", "body"]) ||
    value.schema !== REGISTRY_SCHEMA || !kind(value.kind) ||
    !text(value.publisher) || value.publisher.length > 128 || !text(value.rights) || value.rights.length > 128 ||
    !Array.isArray(value.dependencies) || !value.dependencies.every(digest) ||
    !Array.isArray(value.tests) || !value.tests.every(digest) ||
    !Array.isArray(value.resources) || !value.resources.every(text)) return false;
  const body = value.body;
  let dependencies: unknown[];
  switch (value.kind) {
    case "csd": {
      const csd = CsdSchema.safeParse(body);
      if (!csd.success || !CSD_URL.test(csd.data.url)) return false;
      dependencies = [];
      break;
    }
    case "ladder":
      if (!fields(body, ["csd", "digest"]) || !digest(body.csd) || !digest(body.digest)) return false;
      dependencies = [body.csd];
      break;
    case "program":
      if (!fields(body, ["csd", "ladder", "tierKey", "program"]) || !digest(body.csd) || !digest(body.ladder) ||
        typeof body.tierKey !== "string" || tierNumber(body.tierKey) === null || !programShape(body.program)) return false;
      dependencies = [body.csd, body.ladder];
      break;
    case "primitive":
      if (!fields(body, ["primitiveId", "vocabVersion"]) || !text(body.primitiveId) ||
        !Number.isSafeInteger(body.vocabVersion) || (body.vocabVersion as number) <= 0) return false;
      dependencies = [];
  }
  return value.dependencies.length === dependencies.length && value.dependencies.every((id, i) => id === dependencies[i]);
}

/** Validate and hash the same owned canonical snapshot. */
export function computeRegistryEntryId(entry: unknown):
  { ok: true; id: RegistryEntryId } | { ok: false; code: "registry-shape"; reason: string } {
  try {
    const snapshot = canonicalSnapshot(entry);
    if (entryShape(snapshot.value)) return { ok: true, id: hash(snapshot.value) };
  } catch { /* Refuse anything outside a plain JSON tree. */ }
  return { ok: false, code: "registry-shape", reason: "expected a complete verification registry entry" };
}

/** Genesis is release data, independent of the currently empty signer sets. */
export function registryGenesis(env: RegistryEnvironment): { genesis: RegistryGenesis; hash: RegistryEntryId; entries: RegistryEntryInput[] } {
  if (!environment(env)) throw new Error("unknown registry environment");
  const entries: RegistryEntryInput[] = [];
  const add = (entry: RegistryEntry): RegistryEntryId => {
    const result = computeRegistryEntryId(entry);
    if (!result.ok) throw new Error(result.reason);
    entries.push({ id: result.id, entry });
    return result.id;
  };
  const builtin = { schema: REGISTRY_SCHEMA, publisher: "pcc-builtin", rights: "pcc-builtin", tests: [], resources: [] } as const;
  const csds = loadBuiltinCsds();
  for (const name of ["document-print-and-mail", "document-print-leg"]) {
    const url = `pcc://capabilities/${name}/v1`;
    const csd = add({ ...builtin, tests: [], resources: [], kind: "csd", dependencies: [], body: csds.resolve(url) });
    const ladder = add({ ...builtin, tests: [], resources: [], kind: "ladder", dependencies: [csd], body: { csd, digest: PINNED_TIER_LADDER_DIGESTS[url]! } });
    const program = COMMITTED_PROGRAM_REGISTRY.find((entry) => entry.csd === name)!;
    add({ ...builtin, tests: [], resources: [], kind: "program", dependencies: [csd, ladder], body: { csd, ladder, tierKey: program.tier, program: program.program } });
  }
  for (const primitiveId of ["approval.payer", "confirm.execution_mode", "decl.self_attested", "receipt.kernel_signed"]) {
    add({ ...builtin, tests: [], resources: [], kind: "primitive", dependencies: [], body: { primitiveId, vocabVersion: 3 } });
  }
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const genesis: RegistryGenesis = { schema: REGISTRY_SCHEMA, type: "genesis", environment: env, entries: entries.map((entry) => entry.id) };
  // Copy before freezing: never freeze the existing committed-program registry.
  return freeze(canonicalSnapshot<{ genesis: RegistryGenesis; hash: RegistryEntryId; entries: RegistryEntryInput[] }>({ genesis, hash: hash(genesis), entries }).value);
}

interface RegistryState {
  entries: Map<RegistryEntryId, RegistryEntry>;
  admitted: Set<RegistryEntryId>;
  revoked: Set<RegistryEntryId>;
  active: Map<string, RegistryEntryId>;
}
const verified = new WeakSet<VerifiedRegistry>();
const states = new WeakMap<VerifiedRegistry, RegistryState>();
const scopeKey = (csdUrl: string, tierKey: string): string => JSON.stringify([csdUrl, tierKey]);
function entryScope(entry: RegistryEntry, entries: ReadonlyMap<RegistryEntryId, RegistryEntry>): RegistryScope | null {
  if (entry.kind !== "program") return null;
  const csd = entries.get(entry.body.csd);
  return csd?.kind === "csd" ? { csdUrl: csd.body.url, tierKey: entry.body.tierKey } : null;
}
function recordShape(value: unknown): value is SignedRegistryRecord {
  if (!fields(value, ["record", "signatures"]) || !Array.isArray(value.signatures) ||
    !value.signatures.every((s: unknown) => fields(s, ["key", "sig"]) &&
      typeof s.key === "string" && KEY.test(s.key) && typeof s.sig === "string" && SIGNATURE.test(s.sig))) return false;
  const r = value.record;
  if (!fields(r, ["schema", "type", "environment", "prev", "entry"], ["kind", "path", "scope", "supersedes", "reason"]) ||
    r.schema !== REGISTRY_SCHEMA || !environment(r.environment) || !digest(r.prev) || !digest(r.entry)) return false;
  if (r.type === "revoke") return fields(r, ["schema", "type", "environment", "prev", "entry", "reason"]) && text(r.reason) && r.reason.length <= 256;
  return r.type === "admit" && fields(r, ["schema", "type", "environment", "prev", "entry", "kind", "path", "scope", "supersedes"]) &&
    kind(r.kind) && (r.path === "fast" || r.path === "qualification") && (r.supersedes === null || digest(r.supersedes)) &&
    (r.scope === null || (fields(r.scope, ["csdUrl", "tierKey"]) && typeof r.scope.csdUrl === "string" &&
      CSD_URL.test(r.scope.csdUrl) && typeof r.scope.tierKey === "string" && tierNumber(r.scope.tierKey) !== null));
}
function validSignature(record: RegistryRecord, key: string, sig: string): boolean {
  try {
    const publicKey = createPublicKey({ key: Buffer.from(`302a300506032b6570032100${key}`, "hex"), format: "der", type: "spki" });
    return verify(null, Buffer.from(canonicalize(record), "utf8"), publicKey, Buffer.from(sig, "hex"));
  } catch { return false; }
}

export function verifyRegistryLog(input: RegistryLogInput): RegistryVerifyResult {
  return verifyRegistryLogWith(input);
}

/** Test-only signer injection; deliberately absent from the package barrel. */
export function verifyRegistryLogWith(input: RegistryLogInput, options: RegistryTestOptions = {}): RegistryVerifyResult {
  const fail = (code: RegistryErrorCode, reason: string, index: number | null = null): RegistryVerifyResult => ({ ok: false, code, index, reason });
  let snapshot: unknown;
  try { snapshot = canonicalSnapshot(input).value; }
  catch { return fail("registry-shape", "input is not canonical JSON data"); }
  if (!fields(snapshot, ["environment", "records", "entries", "lastSeen"]) || !environment(snapshot.environment) ||
    !Array.isArray(snapshot.records) || !Array.isArray(snapshot.entries) ||
    (snapshot.lastSeen !== null && !digest(snapshot.lastSeen))) return fail("registry-shape", "invalid log input");
  for (const item of snapshot.entries) {
    if (!fields(item, ["id", "entry"]) || !digest(item.id) || !entryShape(item.entry)) return fail("registry-shape", "invalid entry input");
  }
  for (let i = 0; i < snapshot.records.length; i++) {
    if (!recordShape(snapshot.records[i])) return fail("registry-shape", "invalid signed record", i);
  }
  // All subsequent reads use only this one snapshot, including entry ids.
  const log = snapshot as unknown as RegistryLogInput;
  const genesis = registryGenesis(log.environment);
  const state: RegistryState = { entries: new Map(), admitted: new Set(), revoked: new Set(), active: new Map() };
  for (const item of [...genesis.entries, ...log.entries]) {
    if (hash(item.entry) !== item.id) return fail("entry-id-mismatch", "entry does not reproduce its id");
    state.entries.set(item.id, freeze(item.entry));
  }
  for (const item of genesis.entries) {
    state.admitted.add(item.id);
    const scope = entryScope(item.entry, state.entries);
    if (scope) state.active.set(scopeKey(scope.csdUrl, scope.tierKey), item.id);
  }
  const signers = new Set((Object.hasOwn(options, "signers") ? options.signers : undefined) ?? REGISTRY_SIGNERS[log.environment]);
  let head = genesis.hash;
  const heads = new Set([head]);
  for (let i = 0; i < log.records.length; i++) {
    const signed = log.records[i]!;
    const r = signed.record;
    const refuse = (code: RegistryErrorCode, reason: string) => fail(code, reason, i);
    if (r.environment !== log.environment) return refuse("environment-mismatch", "record names another environment");
    if (r.prev !== head) return refuse("chain-break", "record does not extend the head");
    const seen = new Set<string>();
    for (const { key, sig } of signed.signatures) {
      if (!signers.has(key) || seen.has(key) || !validSignature(r, key, sig)) return refuse("bad-signature", "invalid or repeated signer");
      seen.add(key);
    }
    if (seen.size < (r.type === "admit" ? ADMISSION_THRESHOLD : REVOCATION_THRESHOLD)) return refuse("below-threshold", "too few signatures");
    if (r.type === "admit") {
      const entry = state.entries.get(r.entry);
      if (!entry) return refuse("unknown-entry", "admission names no supplied entry");
      if (state.revoked.has(r.entry)) return refuse("revoked", "entry was revoked");
      if (state.admitted.has(r.entry)) return refuse("duplicate-active", "entry is already admitted");
      if (entry.dependencies.some((id) => !state.admitted.has(id))) return refuse("dependency-not-admitted", "dependency was not admitted earlier");
      const scope = entryScope(entry, state.entries);
      if (r.kind !== entry.kind || r.path !== (entry.kind === "primitive" ? "qualification" : "fast") ||
        (entry.kind === "program" && scope === null) || canonicalize(r.scope) !== canonicalize(scope)) return refuse("registry-shape", "admission does not match its entry");
      const key = scope && scopeKey(scope.csdUrl, scope.tierKey);
      if (r.supersedes !== (key ? state.active.get(key) ?? null : null)) return refuse("duplicate-active", "supersedes does not name the active program");
      state.admitted.add(r.entry);
      if (key) state.active.set(key, r.entry);
    } else {
      if (!state.admitted.has(r.entry)) return refuse("not-admitted", "revocation names an unadmitted entry");
      if (state.revoked.has(r.entry)) return refuse("revoked", "entry was already revoked");
      state.revoked.add(r.entry);
      const entry = state.entries.get(r.entry)!;
      const scope = entryScope(entry, state.entries);
      if (scope) {
        const key = scopeKey(scope.csdUrl, scope.tierKey);
        if (state.active.get(key) === r.entry) state.active.delete(key);
      }
    }
    head = hash(signed);
    heads.add(head);
  }
  if (log.lastSeen !== null && !heads.has(log.lastSeen)) return fail("rollback", "last seen head is not in this chain");
  const registry: VerifiedRegistry = Object.freeze({ environment: log.environment, genesis: genesis.hash, head, length: log.records.length });
  verified.add(registry);
  states.set(registry, state);
  return { ok: true, registry };
}

const refused = (code: RegistryErrorCode, reason: string): RegistryCheck & { ok: false } => ({ ok: false, code, reason });
async function conformance(registry: VerifiedRegistry, entryId: RegistryEntryId, primitiveIndex?: ReadonlyMap<string, EvidencePrimitiveDef>): Promise<RegistryCheck> {
  if (!verified.has(registry)) return refused("unverified-registry", "registry was not returned by verify");
  const state = states.get(registry)!;
  const entry = state.entries.get(entryId);
  if (!entry || !state.admitted.has(entryId)) return refused("not-admitted", "entry is not admitted");
  if (entry.kind !== "program") return state.revoked.has(entryId) ? refused("revoked", "entry was revoked") : { ok: true };
  const csd = state.entries.get(entry.body.csd);
  const ladder = state.entries.get(entry.body.ladder);
  if (csd?.kind !== "csd" || ladder?.kind !== "ladder") return refused("not-conformant", "program needs a CSD and ladder");
  const n = tierNumber(entry.body.tierKey)!;
  const primitives = new Set<string>();
  for (const [key, tier] of Object.entries(csd.body.evidence ?? {})) {
    const number = tierNumber(key);
    if (number !== null && number <= n) {
      for (const ref of tier.primitives ?? []) primitives.add(ref.id);
    }
  }
  // Admission and revocation precede release liveness and conformance checks.
  for (const id of primitives) {
    const admitted = [...state.admitted].filter((candidate) => {
      const p = state.entries.get(candidate)!;
      return p.kind === "primitive" && p.body.primitiveId === id;
    });
    if (admitted.length === 0) return refused("primitive-not-admitted", `primitive ${id} is not admitted`);
    if (admitted.every((candidate) => state.revoked.has(candidate))) return refused("revoked", `primitive ${id} was revoked`);
  }
  if ([entryId, entry.body.csd, entry.body.ladder].some((id) => state.revoked.has(id))) return refused("revoked", "program, CSD or ladder was revoked");
  for (const id of primitives) {
    const def = primitiveIndex ? primitiveIndex.get(id) : getPrimitive(id);
    if (def?.verifierStatus !== "live") return refused("primitive-not-live", `primitive ${id} is not live`);
  }
  try {
    if (!CsdSchema.safeParse(csd.body).success || ladder.body.csd !== entry.body.csd ||
      computeTierLadderDigest(await compileTierLadder(csd.body)) !== ladder.body.digest) return refused("not-conformant", "CSD or ladder does not reproduce");
    const evidence = csd.body.evidence ?? {};
    const tier = evidence[entry.body.tierKey];
    if (!tier || checkCommittedProgramForTier(entry.body.program, tier).violations.length !== 0) return refused("not-conformant", "program fails the tier check");
    if (computeCsdEligibility(csd.body, { requireImplementedVerifier: true, index: primitiveIndex }).eligibleTier < n) return refused("not-conformant", "CSD tier is not eligible");
    if (!requiredRegistryPins(evidence, n).ok) return refused("not-conformant", "required registry pins are missing");
  } catch { return refused("not-conformant", "conformance could not be reproduced"); }
  return { ok: true };
}

export function checkRegistryConformance(registry: VerifiedRegistry, entryId: RegistryEntryId): Promise<RegistryCheck> {
  return conformance(registry, entryId);
}
export function resolveRegistryProgram(registry: VerifiedRegistry, csdUrl: string, tierKey: string): Promise<RegistryResolveResult> {
  return resolveRegistryProgramWith(registry, csdUrl, tierKey);
}

/** Test-only vocabulary injection; options are read only as own properties. */
export async function resolveRegistryProgramWith(registry: VerifiedRegistry, csdUrl: string, tierKey: string, options: RegistryTestOptions = {}): Promise<RegistryResolveResult> {
  if (!verified.has(registry)) return refused("unverified-registry", "registry was not returned by verify");
  if (tierNumber(tierKey) === 0) return { ok: true, entry: null };
  const state = states.get(registry)!;
  const entryId = state.active.get(scopeKey(csdUrl, tierKey));
  if (!entryId) {
    const wasRevoked = [...state.revoked].some((id) => {
      const scope = entryScope(state.entries.get(id)!, state.entries);
      return scope?.csdUrl === csdUrl && scope.tierKey === tierKey;
    });
    return refused(wasRevoked ? "revoked" : "not-admitted", "scope has no active program");
  }
  const check = await conformance(registry, entryId, Object.hasOwn(options, "primitiveIndex") ? options.primitiveIndex : undefined);
  if (!check.ok) return check;
  const entry = state.entries.get(entryId)!;
  if (entry.kind !== "program") return refused("not-conformant", "active entry is not a program");
  const csd = CSD_URL.exec(csdUrl)![1]!;
  return { ok: true, entry: { csd, tier: tierKey, program: entry.body.program, programHash: computeCommittedProgramHash(entry.body.program) }, entryId, head: registry.head };
}
