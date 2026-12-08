import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import printLeg from "../csds/document-print-leg.csd.json" with { type: "json" };
import { CsdSchema, type CSD } from "../csd/schema.js";
import { canonicalize } from "../util/canonical.js";
import {
  COMMITTED_PROGRAM_REGISTRY, DOCUMENT_PRINT_LEG_PROGRAM,
  assertAcceptedProgramForTier, assertAcceptedProgramForTierWith, computeCommittedProgramHash,
  type CommittedProgram,
} from "../evidence/committed-program.js";
import { EVIDENCE_PRIMITIVES, getPrimitive } from "../evidence/primitives.js";
import { compileTierLadder, computeTierLadderDigest } from "../evidence/tier-ladder.js";
import {
  ADMISSION_THRESHOLD, REVOCATION_THRESHOLD, REGISTRY_ENTRY_KINDS, REGISTRY_ENVIRONMENTS,
  REGISTRY_ERROR_CODES, REGISTRY_SCHEMA, REGISTRY_SIGNERS,
  checkRegistryConformance, computeRegistryEntryId, registryGenesis,
  resolveRegistryProgram, resolveRegistryProgramWith, verifyRegistryLog, verifyRegistryLogWith,
  type RegistryEntry, type RegistryEntryId, type RegistryEntryInput, type RegistryEntryKind,
  type RegistryEnvironment, type RegistryLogInput, type RegistryRecord, type RegistryScope,
  type RegistryTestOptions, type SignedRegistryRecord, type VerifiedRegistry,
} from "../evidence/verification-registry.js";
import * as registryModule from "../evidence/verification-registry.js";
import * as evidenceIndex from "../evidence/index.js";
import * as packageRoot from "../index.js";

type TestKey = { key: string; privateKey: KeyObject };
function testKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"), privateKey };
}
const KEYS = [testKey(), testKey()];
const SIGNERS = KEYS.map((key) => key.key);
const OUTSIDE = testKey();
const LEG_URL = "pcc://capabilities/document-print-leg/v1";
const DPM_URL = "pcc://capabilities/document-print-and-mail/v1";
const ZERO = `0x${"0".repeat(64)}` as RegistryEntryId;
const hash = (value: unknown): RegistryEntryId => `0x${createHash("sha256").update(canonicalize(value), "utf8").digest("hex")}`;

type EntryContent = { [K in RegistryEntryKind]: Pick<Extract<RegistryEntry, { kind: K }>, "kind" | "body"> }[RegistryEntryKind];
function item(content: EntryContent, dependencies: RegistryEntryId[] = []): RegistryEntryInput {
  const entry: RegistryEntry = { schema: REGISTRY_SCHEMA, publisher: "test-publisher", rights: "test-rights", tests: [], resources: [], dependencies, ...content };
  const id = computeRegistryEntryId(entry);
  if (!id.ok) throw new Error(id.reason);
  return { id: id.id, entry };
}
function signed(record: RegistryRecord, keys: TestKey[] = KEYS): SignedRegistryRecord {
  return { record, signatures: keys.map(({ key, privateKey }) => ({ key, sig: sign(null, Buffer.from(canonicalize(record), "utf8"), privateKey).toString("hex") })) };
}
class Log {
  input: RegistryLogInput;
  head: RegistryEntryId;
  constructor(entries: RegistryEntryInput[] = [], environment: RegistryEnvironment = "production") {
    this.input = { environment, entries, records: [], lastSeen: null };
    this.head = registryGenesis(environment).hash;
  }
  append(record: RegistryRecord, keys: TestKey[] = KEYS): SignedRegistryRecord {
    const result = signed(record, keys);
    this.input.records.push(result);
    this.head = hash(result);
    return result;
  }
  admit(entry: RegistryEntryInput, scope: RegistryScope | null = null, supersedes: RegistryEntryId | null = null,
    overrides: Partial<Extract<RegistryRecord, { type: "admit" }>> = {}, keys: TestKey[] = KEYS): SignedRegistryRecord {
    return this.append({ schema: REGISTRY_SCHEMA, type: "admit", environment: this.input.environment, prev: this.head,
      entry: entry.id, kind: entry.entry.kind, path: entry.entry.kind === "primitive" ? "qualification" : "fast", scope, supersedes, ...overrides }, keys);
  }
  revoke(id: RegistryEntryId): SignedRegistryRecord {
    return this.append({ schema: REGISTRY_SCHEMA, type: "revoke", environment: this.input.environment, prev: this.head,
      entry: id, reason: "test revocation" }, [KEYS[0]!]);
  }
  verified(): VerifiedRegistry {
    const result = verifyRegistryLogWith(this.input, { signers: SIGNERS });
    if (!result.ok) throw new Error(`${result.code}: ${result.reason}`);
    return result.registry;
  }
}
async function fixture(name = "new-print-leg", options: {
  csd?: (csd: CSD) => void;
  program?: (program: CommittedProgram) => void;
  digest?: RegistryEntryId;
} = {}) {
  const csd = CsdSchema.parse(structuredClone(printLeg));
  csd.url = `pcc://capabilities/${name}/v1`;
  options.csd?.(csd);
  const csdEntry = item({ kind: "csd", body: csd });
  const ladderEntry = item({ kind: "ladder", body: { csd: csdEntry.id,
    digest: options.digest ?? computeTierLadderDigest(await compileTierLadder(csd)) } }, [csdEntry.id]);
  const program = structuredClone(DOCUMENT_PRINT_LEG_PROGRAM);
  options.program?.(program);
  const programEntry = item({ kind: "program", body: { csd: csdEntry.id, ladder: ladderEntry.id, tierKey: "tier1", program } }, [csdEntry.id, ladderEntry.id]);
  const entries = [csdEntry, ladderEntry, programEntry];
  const scope = { csdUrl: csd.url, tierKey: "tier1" };
  const log = new Log(entries);
  log.admit(csdEntry);
  log.admit(ladderEntry);
  log.admit(programEntry, scope);
  return { csd, csdEntry, ladderEntry, programEntry, program, entries, scope, log };
}
function genesisProgram(name: string): RegistryEntryInput {
  const genesis = registryGenesis("production");
  const csd = genesis.entries.find((e) => e.entry.kind === "csd" && e.entry.body.url === `pcc://capabilities/${name}/v1`)!;
  return genesis.entries.find((e) => e.entry.kind === "program" && e.entry.body.csd === csd.id)!;
}
const capture = (csd: CSD) => csd.evidence!.tier1!.primitives!.push({ id: "capture.photo_nonced" });
const LIVE_CAPTURE = new Map(EVIDENCE_PRIMITIVES.map((def) => [def.id,
  def.id === "capture.photo_nonced" ? { ...def, verifierStatus: "live" as const } : def]));

describe("N241 P1", () => {
  it("A1: a new program admitted by two signatures resolves and passes the gate, with no release", async () => {
    const before = structuredClone(COMMITTED_PROGRAM_REGISTRY);
    const f = await fixture();
    expect(f.log.input.records).toHaveLength(3);
    expect(f.log.input.records.every((record) => record.signatures.length === 2)).toBe(true);
    const registry = f.log.verified();
    expect(Object.isFrozen(registry)).toBe(true);
    expect(registry).toEqual({ environment: "production", genesis: registryGenesis("production").hash, head: f.log.head, length: 3 });
    const result = await resolveRegistryProgramWith(registry, f.csd.url, "tier1", {});
    expect(result).toMatchObject({ ok: true, entryId: f.programEntry.id, head: f.log.head });
    if (!result.ok || result.entry === null) throw new Error("expected a program");
    expect(Object.isFrozen(result.entry.program)).toBe(true);
    expect(Object.isFrozen(result.entry.program.stages)).toBe(true);
    expect(Object.isFrozen(result.entry.program.stages[0])).toBe(true);
    const input = { csd: "new-print-leg", tierKey: "tier1", evidence: f.csd.evidence!, committedProgramHash: result.entry.programHash };
    expect(assertAcceptedProgramForTierWith(input, [result.entry])).toEqual({ ok: true, registryPins: [] });
    expect(assertAcceptedProgramForTier(input)).toMatchObject({ ok: false, code: "no-committed-program" });
    expect(COMMITTED_PROGRAM_REGISTRY).toEqual(before);
    expect(await checkRegistryConformance(registry, f.programEntry.id)).toEqual({ ok: true });
    expect(await resolveRegistryProgram(registry, f.csd.url, "tier0")).toEqual({ ok: true, entry: null });
  });

  it("A2: genesis holds the code's two programs byte for byte", async () => {
    const genesis = registryGenesis("production");
    expect(genesis.entries).toHaveLength(10);
    expect(genesis.genesis.entries).toEqual(genesis.entries.map((e) => e.id).sort());
    expect(genesis.genesis).toEqual({ schema: REGISTRY_SCHEMA, type: "genesis", environment: "production", entries: genesis.genesis.entries });
    expect(hash(genesis.genesis)).toBe(genesis.hash);
    for (const { id, entry } of genesis.entries) {
      expect(computeRegistryEntryId(entry)).toEqual({ ok: true, id });
      expect(entry).toMatchObject({ publisher: "pcc-builtin", rights: "pcc-builtin", tests: [], resources: [] });
    }
    const primitiveEntries = genesis.entries.filter((e) => e.entry.kind === "primitive");
    expect(primitiveEntries.map((e) => e.entry.kind === "primitive" && e.entry.body).sort((a, b) => canonicalize(a).localeCompare(canonicalize(b)))).toEqual(
      ["approval.payer", "confirm.execution_mode", "decl.self_attested", "receipt.kernel_signed"].map((primitiveId) => ({ primitiveId, vocabVersion: 3 })));
    for (const code of COMMITTED_PROGRAM_REGISTRY) {
      const entry = genesisProgram(code.csd).entry;
      if (entry.kind !== "program") throw new Error("expected a program");
      expect(entry.body.program).toEqual(code.program);
      expect(computeCommittedProgramHash(entry.body.program)).toBe(code.programHash);
    }
    const registry = new Log().verified();
    const leg = await resolveRegistryProgram(registry, LEG_URL, "tier1");
    if (!leg.ok) throw new Error("expected the built-in print-leg program");
    expect(leg.entry).toEqual(COMMITTED_PROGRAM_REGISTRY.find((e) => e.csd === "document-print-leg"));
    expect(await resolveRegistryProgram(registry, DPM_URL, "tier2")).toMatchObject({ ok: false, code: "primitive-not-admitted" });
    const dpm = genesis.entries.find((e) => e.entry.kind === "csd" && e.entry.body.url === DPM_URL)!.entry;
    if (dpm.kind !== "csd") throw new Error("expected a CSD");
    expect(assertAcceptedProgramForTier({ csd: "document-print-and-mail", tierKey: "tier2", evidence: dpm.body.evidence!,
      committedProgramHash: COMMITTED_PROGRAM_REGISTRY[0]!.programHash })).toMatchObject({ ok: false, code: "tier-not-eligible" });
  });

  it("A2b: each environment's genesis hash equals its golden, and the two differ", () => {
    const production = registryGenesis("production").hash;
    const staging = registryGenesis("staging").hash;
    expect(production).toBe("0x849c785df3319c19f29b983c42ce0c39c7a9de3107e7e9e289cb8aece5aa960b");
    expect(staging).toBe("0x9dc43c2d3c33772f315384a3b1b00a2544e9e993cdd99f576e43640ffaef0992");
    expect(staging).not.toBe(production);
  });

  it("F1: a program nobody admitted is refused", async () => {
    const f = await fixture();
    f.log.input.records.pop();
    expect(await resolveRegistryProgram(f.log.verified(), f.csd.url, "tier1")).toMatchObject({ ok: false, code: "not-admitted" });
  });

  it("F2: an entry changed under its old id is refused", async () => {
    const f = await fixture();
    f.programEntry.entry.rights = "changed";
    expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "entry-id-mismatch", index: null });
  });

  it("F3: a log that doesn't contain the last head seen is refused", async () => {
    const f = await fixture();
    const lastSeen = f.log.verified().head;
    const shorter = { ...f.log.input, records: f.log.input.records.slice(0, 2), lastSeen };
    expect(verifyRegistryLogWith(shorter, { signers: SIGNERS })).toMatchObject({ ok: false, code: "rollback", index: null });
    const fork = new Log([...f.entries]);
    fork.input.records = f.log.input.records.slice(0, 2);
    fork.head = hash(fork.input.records[1]);
    const changed = structuredClone(f.programEntry.entry);
    changed.publisher = "fork-publisher";
    const id = computeRegistryEntryId(changed);
    if (!id.ok) throw new Error(id.reason);
    const alternate = { id: id.id, entry: changed };
    fork.input.entries.push(alternate);
    fork.admit(alternate, f.scope);
    expect(verifyRegistryLogWith(fork.input, { signers: SIGNERS }).ok).toBe(true);
    fork.input.lastSeen = lastSeen;
    expect(verifyRegistryLogWith(fork.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "rollback" });
    expect(verifyRegistryLogWith({ ...f.log.input, lastSeen }, { signers: SIGNERS }).ok).toBe(true);
    expect(verifyRegistryLogWith({ ...f.log.input, lastSeen: registryGenesis("production").hash }, { signers: SIGNERS }).ok).toBe(true);
  });

  it("F4a: a program naming a live primitive nobody admitted is refused", async () => {
    const f = await fixture("capture-print", { csd: capture });
    expect(LIVE_CAPTURE.get("capture.photo_nonced")!.verifierStatus).toBe("live");
    expect(await resolveRegistryProgramWith(f.log.verified(), f.csd.url, "tier1", { primitiveIndex: LIVE_CAPTURE })).toMatchObject({ ok: false, code: "primitive-not-admitted" });
  });

  it("F4b: a program naming an admitted primitive that isn't live is refused", async () => {
    const f = await fixture("capture-print", { csd: capture });
    const primitive = item({ kind: "primitive", body: { primitiveId: "capture.photo_nonced", vocabVersion: 3 } });
    f.log.input.entries.push(primitive);
    f.log.admit(primitive);
    expect(getPrimitive("capture.photo_nonced")!.verifierStatus).not.toBe("live");
    expect(await resolveRegistryProgram(f.log.verified(), f.csd.url, "tier1")).toMatchObject({ ok: false, code: "primitive-not-live" });
    const inherited = Object.create({ primitiveIndex: LIVE_CAPTURE }) as RegistryTestOptions;
    expect(await resolveRegistryProgramWith(f.log.verified(), f.csd.url, "tier1", inherited)).toMatchObject({ ok: false, code: "primitive-not-live" });
  });

  it("F5a: a revoked program is refused, and one signature revokes", async () => {
    const f = await fixture();
    expect(f.log.revoke(f.programEntry.id).signatures).toHaveLength(1);
    const registry = f.log.verified();
    expect(await resolveRegistryProgram(registry, f.csd.url, "tier1")).toMatchObject({ ok: false, code: "revoked" });
    expect(await checkRegistryConformance(registry, f.programEntry.id)).toMatchObject({ ok: false, code: "revoked" });
    f.log.revoke(f.programEntry.id);
    expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "revoked", index: 4 });
    const unadmitted = new Log(f.entries);
    unadmitted.revoke(f.programEntry.id);
    expect(verifyRegistryLogWith(unadmitted.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "not-admitted", index: 0 });
    const longReason = new Log(f.entries);
    longReason.admit(f.csdEntry);
    longReason.append({ schema: REGISTRY_SCHEMA, type: "revoke", environment: "production", prev: longReason.head,
      entry: f.csdEntry.id, reason: "x".repeat(257) }, [KEYS[0]!]);
    expect(verifyRegistryLogWith(longReason.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape", index: 1 });
  });

  it("F5b: a program whose primitive, CSD or ladder was revoked is refused", async () => {
    for (const dependency of ["primitive", "csd", "ladder"] as const) {
      const f = await fixture();
      const primitive = registryGenesis("production").entries.find((e) => e.entry.kind === "primitive" && e.entry.body.primitiveId === "receipt.kernel_signed")!;
      f.log.revoke(dependency === "primitive" ? primitive.id : dependency === "csd" ? f.csdEntry.id : f.ladderEntry.id);
      expect(await resolveRegistryProgram(f.log.verified(), f.csd.url, "tier1"), dependency).toMatchObject({ ok: false, code: "revoked" });
    }
    const tier0Primitive = registryGenesis("production").entries.find((e) => e.entry.kind === "primitive" && e.entry.body.primitiveId === "decl.self_attested")!;
    const log = new Log();
    log.revoke(tier0Primitive.id);
    expect(await resolveRegistryProgram(log.verified(), LEG_URL, "tier1")).toMatchObject({ ok: false, code: "revoked" });
  });

  it("F5c: an admission of a revoked entry is refused", async () => {
    const f = await fixture();
    f.log.revoke(f.programEntry.id);
    f.log.admit(f.programEntry, f.scope);
    expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "revoked", index: 4 });
  });

  it("F6a: an admission with one signature is refused, its publisher's included", async () => {
    const primitive = item({ kind: "primitive", body: { primitiveId: "capture.photo_nonced", vocabVersion: 3 } });
    primitive.entry.publisher = KEYS[0]!.key;
    const id = computeRegistryEntryId(primitive.entry);
    if (!id.ok) throw new Error(id.reason);
    primitive.id = id.id;
    const log = new Log([primitive]);
    log.admit(primitive, null, null, {}, [KEYS[0]!]);
    expect(verifyRegistryLogWith(log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "below-threshold", index: 0 });
  });

  it("F6b: a repeated key, an outside key and a bad signature are each refused", async () => {
    for (const attack of ["repeated", "outside", "bad"] as const) {
      const f = await fixture();
      const first = f.log.input.records[0]!;
      if (attack === "repeated") first.signatures[1] = { ...first.signatures[0]! };
      if (attack === "outside") first.signatures[1] = signed(first.record, [OUTSIDE]).signatures[0]!;
      if (attack === "bad") first.signatures[0]!.sig = "0".repeat(128);
      expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS }), attack).toMatchObject({ ok: false, code: "bad-signature", index: 0 });
    }
  });

  it("F7: a record signed for another environment is refused", async () => {
    const f = await fixture();
    const wrongEnvironment = new Log(f.entries);
    wrongEnvironment.admit(f.csdEntry, null, null, { environment: "staging" });
    expect(wrongEnvironment.input.records[0]!.record.prev).toBe(registryGenesis("production").hash);
    expect(verifyRegistryLogWith(wrongEnvironment.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "environment-mismatch", index: 0 });
    const staging = new Log(f.entries, "staging");
    staging.admit(f.csdEntry);
    expect(verifyRegistryLogWith(staging.input, { signers: SIGNERS }).ok).toBe(true);
    expect(verifyRegistryLogWith({ ...staging.input, environment: "production" }, { signers: SIGNERS })).toMatchObject({ ok: false, code: "environment-mismatch", index: 0 });
  });

  it("U1: both signer sets ship empty, so only genesis verifies", async () => {
    expect(REGISTRY_SIGNERS).toEqual({ production: [], staging: [] });
    expect(Object.isFrozen(REGISTRY_SIGNERS)).toBe(true);
    expect(Object.isFrozen(REGISTRY_SIGNERS.production)).toBe(true);
    expect(Object.isFrozen(REGISTRY_SIGNERS.staging)).toBe(true);
    expect(ADMISSION_THRESHOLD).toBe(2);
    expect(REVOCATION_THRESHOLD).toBe(1);
    expect(REGISTRY_ENTRY_KINDS).toEqual(["csd", "ladder", "program", "primitive"]);
    expect(REGISTRY_ENVIRONMENTS).toEqual(["production", "staging"]);
    expect(REGISTRY_ERROR_CODES).toEqual([
      "registry-shape", "entry-id-mismatch", "environment-mismatch", "chain-break",
      "rollback", "bad-signature", "below-threshold", "unknown-entry",
      "dependency-not-admitted", "duplicate-active", "not-admitted", "revoked",
      "primitive-not-admitted", "primitive-not-live", "not-conformant", "unverified-registry",
    ]);
    const f = await fixture();
    for (const environment of REGISTRY_ENVIRONMENTS) {
      const log = new Log(f.entries, environment);
      expect(verifyRegistryLog(log.input)).toMatchObject({ ok: true, registry: { environment, length: 0, head: registryGenesis(environment).hash } });
      log.admit(f.csdEntry);
      expect(verifyRegistryLog(log.input)).toMatchObject({ ok: false, code: "bad-signature", index: 0 });
      // The production wrapper ignores an extra runtime override argument.
      const production = verifyRegistryLog as (input: RegistryLogInput, options: RegistryTestOptions) => ReturnType<typeof verifyRegistryLog>;
      expect(production(log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "bad-signature" });
    }
    const captureFixture = await fixture("production-index", { csd: capture });
    const primitive = item({ kind: "primitive", body: { primitiveId: "capture.photo_nonced", vocabVersion: 3 } });
    captureFixture.log.input.entries.push(primitive);
    captureFixture.log.admit(primitive);
    const productionResolve = resolveRegistryProgram as (registry: VerifiedRegistry, csdUrl: string, tierKey: string, options: RegistryTestOptions) => ReturnType<typeof resolveRegistryProgram>;
    expect(await productionResolve(captureFixture.log.verified(), captureFixture.csd.url, "tier1", { primitiveIndex: LIVE_CAPTURE })).toMatchObject({ ok: false, code: "primitive-not-live" });
  });

  it("U2: the test-only forms stay off evidence/index.ts and the package root, and every other export is listed", async () => {
    const hidden = ["verifyRegistryLogWith", "resolveRegistryProgramWith"];
    const publicNames = Object.keys(registryModule).filter((name) => !hidden.includes(name));
    expect(publicNames).toHaveLength(12);
    for (const surface of [evidenceIndex, packageRoot]) {
      for (const name of hidden) expect(Object.hasOwn(surface, name), name).toBe(false);
      for (const name of publicNames) expect(Object.hasOwn(surface, name), name).toBe(true);
    }
    for (const name of hidden) expect(Object.hasOwn(registryModule, name)).toBe(true);
    // Type exports obey the same boundary; these must remain compile errors.
    // @ts-expect-error RegistryTestOptions is deliberately not a public type.
    type EvidenceOptions = import("../evidence/index.js").RegistryTestOptions;
    // @ts-expect-error RegistryTestOptions is deliberately not a package-root type.
    type RootOptions = import("../index.js").RegistryTestOptions;
  });

  it("U3: options are read as own properties only", async () => {
    const f = await fixture();
    const inherited = Object.create({ signers: SIGNERS }) as RegistryTestOptions;
    expect(verifyRegistryLogWith(f.log.input, inherited)).toMatchObject({ ok: false, code: "bad-signature" });
    expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS }).ok).toBe(true);
  });

  it("U4: the input is read once, through canonicalSnapshot", async () => {
    const f = await fixture();
    const first = f.log.input.records[0]!;
    const inherited = Object.assign(Object.create({ signatures: first.signatures }) as SignedRegistryRecord, { record: first.record });
    expect(verifyRegistryLogWith({ ...f.log.input, records: [inherited] }, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape" });
    let getterReads = 0;
    const getter = { ...first.record };
    Object.defineProperty(getter, "environment", { enumerable: true, get() { getterReads++; return "production"; } });
    expect(verifyRegistryLogWith({ ...f.log.input, records: [{ ...first, record: getter }] }, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape" });
    expect(getterReads).toBe(0);
    let getTrapCalls = 0;
    const proxy = new Proxy(f.log.input, {
      get(target, property, receiver) {
        getTrapCalls++;
        return property === "records" ? [] : Reflect.get(target, property, receiver);
      },
    });
    expect(verifyRegistryLogWith(proxy, { signers: SIGNERS })).toMatchObject({ ok: true, registry: { length: 3, head: f.log.head } });
    expect(getTrapCalls).toBe(0);
    let recordsDescriptorReads = 0;
    const descriptorProxy = new Proxy(f.log.input, {
      getOwnPropertyDescriptor(target, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
        if (property === "records" && ++recordsDescriptorReads > 1) return { ...descriptor, value: [] };
        return descriptor;
      },
    });
    expect(verifyRegistryLogWith(descriptorProxy, { signers: SIGNERS })).toMatchObject({ ok: true, registry: { length: 3, head: f.log.head } });
    expect(recordsDescriptorReads).toBe(1);
    let productionGetTrapCalls = 0;
    const productionProxy = new Proxy(new Log().input, {
      get(target, property, receiver) {
        productionGetTrapCalls++;
        return Reflect.get(target, property, receiver);
      },
    });
    expect(verifyRegistryLog(productionProxy)).toMatchObject({ ok: true, registry: { length: 0, head: registryGenesis("production").hash } });
    expect(productionGetTrapCalls).toBe(0);
  });

  it("U5: a second active program needs an explicit supersede", async () => {
    const f = await fixture();
    if (f.programEntry.entry.kind !== "program") throw new Error("expected a program");
    const replacement = item({ kind: "program", body: { ...f.programEntry.entry.body, program: { ...f.program, version: 2 } } }, [f.csdEntry.id, f.ladderEntry.id]);
    f.log.input.entries.push(replacement);
    const previousHead = f.log.head;
    f.log.admit(replacement, f.scope);
    expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "duplicate-active", index: 3 });
    f.log.input.records.pop();
    f.log.head = previousHead;
    f.log.admit(replacement, f.scope, f.programEntry.id);
    expect(await resolveRegistryProgram(f.log.verified(), f.csd.url, "tier1")).toMatchObject({ ok: true, entryId: replacement.id, entry: { program: { version: 2 } } });
    const revoked = new Log(f.log.input.entries);
    revoked.admit(f.csdEntry);
    revoked.admit(f.ladderEntry);
    revoked.admit(f.programEntry, f.scope);
    revoked.revoke(f.programEntry.id);
    revoked.admit(replacement, f.scope, null);
    const registry = revoked.verified();
    expect(await resolveRegistryProgram(registry, f.csd.url, "tier1")).toMatchObject({ ok: true, entryId: replacement.id, entry: { program: { version: 2 } } });
  });

  it("U6: an unknown entry, an unadmitted dependency and a dependency list that differs from the body are refused", async () => {
    const f = await fixture();
    const unknown = new Log();
    unknown.admit({ ...f.csdEntry, id: ZERO });
    expect(verifyRegistryLogWith(unknown.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "unknown-entry", index: 0 });
    const missingDependency = new Log(f.entries);
    missingDependency.admit(f.programEntry, f.scope);
    expect(verifyRegistryLogWith(missingDependency.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "dependency-not-admitted", index: 0 });
    const malformed = { ...f.programEntry.entry, dependencies: [f.csdEntry.id] };
    expect(computeRegistryEntryId(malformed)).toMatchObject({ ok: false, code: "registry-shape" });
    expect(verifyRegistryLogWith({ ...f.log.input, entries: [{ id: f.programEntry.id, entry: malformed }] }, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape" });
    const missingLadder = new Log(f.entries);
    missingLadder.admit(f.csdEntry);
    missingLadder.admit(f.programEntry, f.scope);
    expect(verifyRegistryLogWith(missingLadder.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "dependency-not-admitted", index: 1 });
    const reversed = { ...f.programEntry.entry, dependencies: [f.ladderEntry.id, f.csdEntry.id] };
    expect(computeRegistryEntryId(reversed)).toMatchObject({ ok: false, code: "registry-shape" });
    const suffixedUrl = { ...f.csdEntry.entry, body: { ...f.csd, url: `${f.csd.url}/x` } };
    expect(computeRegistryEntryId(suffixedUrl)).toMatchObject({ ok: false, code: "registry-shape" });
    expect(computeRegistryEntryId({ ...f.csdEntry.entry, body: { ...f.csd, url: `${f.csd.url}x` } })).toMatchObject({ ok: false, code: "registry-shape" });
    const b = await fixture("dependency-print-b");
    const crossCsdProgram = item({ kind: "program", body: { csd: f.csdEntry.id, ladder: b.ladderEntry.id,
      tierKey: "tier1", program: f.program } }, [f.csdEntry.id, b.ladderEntry.id]);
    const missingFirstDependency = new Log([f.csdEntry, b.csdEntry, b.ladderEntry, crossCsdProgram]);
    missingFirstDependency.admit(b.csdEntry);
    missingFirstDependency.admit(b.ladderEntry);
    missingFirstDependency.admit(crossCsdProgram, f.scope);
    expect(verifyRegistryLogWith(missingFirstDependency.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "dependency-not-admitted", index: 2 });
  });

  it("U7: a record that doesn't extend the head is refused", async () => {
    const f = await fixture();
    const log = new Log(f.entries);
    log.admit(f.csdEntry, null, null, { prev: ZERO });
    expect(verifyRegistryLogWith(log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "chain-break", index: 0 });
  });

  it("U8: conformance refuses a ladder digest that doesn't reproduce and a program that fails the tier check", async () => {
    const badLadder = await fixture("bad-ladder", { digest: ZERO });
    const badProgram = await fixture("bad-program", { program: (program) => {
      program.stages = program.stages.filter((stage) => stage.predicate !== "not-simulated");
    } });
    for (const f of [badLadder, badProgram]) {
      const registry = f.log.verified();
      expect(await checkRegistryConformance(registry, f.programEntry.id)).toMatchObject({ ok: false, code: "not-conformant" });
      expect(await resolveRegistryProgram(registry, f.csd.url, "tier1")).toMatchObject({ ok: false, code: "not-conformant" });
    }
  });

  it("U9: resolve takes only a registry that verify returned", async () => {
    const verified = new Log().verified();
    const lookalike = Object.freeze({ ...verified });
    expect(await resolveRegistryProgram(lookalike, LEG_URL, "tier1")).toMatchObject({ ok: false, code: "unverified-registry" });
    expect(await resolveRegistryProgramWith(lookalike, LEG_URL, "tier0", {})).toMatchObject({ ok: false, code: "unverified-registry" });
    expect(await checkRegistryConformance(lookalike, genesisProgram("document-print-leg").id)).toMatchObject({ ok: false, code: "unverified-registry" });
  });

  it("U10: an admission whose kind, path or scope doesn't match its entry is refused", async () => {
    for (const scope of [{ csdUrl: DPM_URL, tierKey: "tier1" }, { csdUrl: "pcc://capabilities/new-print-leg/v1", tierKey: "tier2" }]) {
      const f = await fixture();
      f.log.input.records.pop();
      f.log.head = hash(f.log.input.records[1]);
      f.log.admit(f.programEntry, scope);
      expect(verifyRegistryLogWith(f.log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape", index: 2 });
    }
    const primitive = item({ kind: "primitive", body: { primitiveId: "capture.photo_nonced", vocabVersion: 3 } });
    const log = new Log([primitive]);
    log.admit(primitive, null, null, { path: "fast" });
    expect(verifyRegistryLogWith(log.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape", index: 0 });
    const f = await fixture();
    const duplicateCsd = new Log(f.entries);
    duplicateCsd.admit(f.csdEntry);
    duplicateCsd.admit(f.csdEntry);
    expect(verifyRegistryLogWith(duplicateCsd.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "duplicate-active", index: 1 });
    const wrongKind = new Log(f.entries);
    wrongKind.admit(f.csdEntry, null, null, { kind: "ladder" });
    expect(verifyRegistryLogWith(wrongKind.input, { signers: SIGNERS })).toMatchObject({ ok: false, code: "registry-shape", index: 0 });
  });
});
