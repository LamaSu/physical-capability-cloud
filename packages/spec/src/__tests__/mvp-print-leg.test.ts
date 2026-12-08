import { readFileSync } from "node:fs";

import { keccak_256 } from "@noble/hashes/sha3";
import { describe, expect, it } from "vitest";

import printLegCsd from "../csds/document-print-leg.csd.json" with { type: "json" };
import printAndMailCsd from "../csds/document-print-and-mail.csd.json" with { type: "json" };
import goldens from "../evidence/mvp-print-leg.goldens.json" with { type: "json" };
import vectors from "../evidence/tier-ladder.vectors.json" with { type: "json" };
import { computeContractDigest } from "../csd/capability-contract-identity.js";
import { loadBuiltinCsds } from "../csd/registry.js";
import { CsdSchema, type CSD, type CsdEvidenceTier } from "../csd/schema.js";
import {
  COMMITTED_PROGRAM_REGISTRY,
  DOCUMENT_PRINT_LEG_PROGRAM,
  DOCUMENT_PRINT_LEG_PROGRAM_HASH,
  PRINT_AND_MAIL_INDEPENDENCE_PROGRAM,
  PRINT_AND_MAIL_INDEPENDENCE_PROGRAM_HASH,
  assertAcceptedProgramForTier,
  assertAcceptedProgramForTierWith,
  checkCommittedProgramForTier,
  computeCommittedProgramHash,
  requiredRegistryPins,
  resolveAcceptedProgram,
  type AcceptedProgramGateInput,
  type CommittedProgram,
  type TierAssuranceViolation,
} from "../evidence/committed-program.js";
import { computeCsdEligibility } from "../evidence/eligibility.js";
import { EVIDENCE_PRIMITIVES } from "../evidence/primitives.js";
import {
  PINNED_TIER_LADDER_DIGESTS,
  achievedTierFromEventTypes,
  compileTierLadder,
  computeTierLadderDigest,
  type TierLadderV1,
} from "../evidence/tier-ladder.js";
import { PRINT_UNIT_THURSDAY_V1 } from "../funding/print-unit.js";
import { evidenceIsExecutable } from "../types/opportunity.js";
import { canonicalize } from "../util/canonical.js";

const PRINT_LEG_URL = "pcc://capabilities/document-print-leg/v1";
const DPM_URL = "pcc://capabilities/document-print-and-mail/v1";
const ATTSET_TAG = "PCC:vnext:attestation-set:v1";
const WORK_PRODUCT_TAG = "PCC:vnext:work-product:none:v1";
const ZERO_WORD = `0x${"00".repeat(32)}`;
const AB_WORD = `0x${"ab".repeat(32)}`;
const D4_EMPTY_ROOTS = [
  { programHash: ZERO_WORD, root: "0xfa5d8d6e62798ae6c9a812af6ebcb3a9e74b26bf2f7334911769b136ed2fd8f9" },
  { programHash: AB_WORD, root: "0x96c3e7c793a4bc2dda245ef16c490b408f5ee6aaf200b4008750eb93750d942a" },
];
const EXPECTED_TIER1_PRIMITIVES = [
  { id: "receipt.kernel_signed", bind: "execution_completed", supporting: false, params: { capability: "document-printing" } },
];
const ORACLE_VERIFIED = new Set(["receipt.kernel_signed", "confirm.target_system"]);
const DESCRIPTION = "Goldens for the Thursday 10/15 PRINT unit at R5(a)'s print-leg tier, consumed by pcc-oracle task D and pcc-printhost's job inputs.";
const DEFINITIONS = {
  capabilityContractId: "packages/spec/src/csd/schema.ts: CsdSchema.parse (url)",
  capabilityContractDigest: "packages/spec/src/csd/capability-contract-identity.ts: computeContractDigest",
  programHash: "packages/spec/src/evidence/committed-program.ts: computeCommittedProgramHash",
  ladder: "packages/spec/src/evidence/tier-ladder.ts: compileTierLadder",
  ladderDigest: "packages/spec/src/evidence/tier-ladder.ts: computeTierLadderDigest",
  attestationSetRoot: "packages/spec/src/__tests__/mvp-print-leg.test.ts: emptyAttestationSetRoot (independent 128-byte ABI encoder)",
  attestationSetRootDomain: "@noble/hashes/sha3: keccak_256 (UTF-8 tag)",
  attestationSetRootSelfCheck: "packages/spec/src/__tests__/mvp-print-leg.test.ts: emptyAttestationSetRoot (D4 empty-set goldens)",
  workProductRoot: "@noble/hashes/sha3: keccak_256 (UTF-8 workProductRootTag)",
  achievedTier: "packages/spec/src/evidence/tier-ladder.ts: achievedTierFromEventTypes",
};

const freshCsd = (): CSD => structuredClone(CsdSchema.parse(printLegCsd));
const tierOf = (csd: CSD, k: number): CsdEvidenceTier => csd.evidence![`tier${k}`]!;
const freshProgram = (): CommittedProgram => ({
  version: 1,
  schemaHash: "verification-program/v1",
  stages: [
    { id: "print-ok", predicate: "event-present", eventType: "execution_completed" },
    { id: "print-not-failed", predicate: "event-absent", eventType: "execution_failed" },
    { id: "auth", predicate: "not-simulated" },
  ],
});
const keccakUtf8 = (tag: string): `0x${string}` => `0x${Buffer.from(keccak_256(new TextEncoder().encode(tag))).toString("hex")}`;

/** Independent ABI words; no production attestation-set builder or ABI library. */
function uint256Word(value: bigint): Uint8Array {
  const word = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    word[i] = Number(value & 255n);
    value >>= 8n;
  }
  return word;
}

function bytes32Word(hex: string): Uint8Array {
  if (!/^0x[0-9a-f]{64}$/i.test(hex)) throw new Error("expected bytes32");
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

function emptyAttestationSetRoot(programHash: string): `0x${string}` {
  // abi.encode(bytes32 domain, bytes32 programHash, bytes32[] []):
  // domain || programHash || uint256(0x60) || uint256(0), exactly 128 bytes.
  const encoded = new Uint8Array(128);
  encoded.set(bytes32Word(keccakUtf8(ATTSET_TAG)), 0);
  encoded.set(bytes32Word(programHash), 32);
  encoded.set(uint256Word(0x60n), 64);
  encoded.set(uint256Word(0n), 96);
  return `0x${Buffer.from(keccak_256(encoded)).toString("hex")}`;
}

async function buildGoldens() {
  const csd = freshCsd();
  const program = freshProgram();
  const programHash = computeCommittedProgramHash(program);
  const ladder = await compileTierLadder(csd);
  return {
    schema: "pcc.evidence.mvp-print-leg-goldens/v1",
    description: DESCRIPTION,
    capabilityContractId: csd.url,
    capabilityContractDigest: await computeContractDigest(csd),
    tierKey: "tier1",
    requiredTier: 1,
    program,
    programHash,
    ladderDigest: computeTierLadderDigest(ladder),
    ladder,
    attestationSetRoot: emptyAttestationSetRoot(programHash),
    attestationSetRootDomain: ATTSET_TAG,
    attestationSetRootSelfCheck: [ZERO_WORD, AB_WORD].map((hash) => ({ programHash: hash, root: emptyAttestationSetRoot(hash) })),
    workProductRoot: keccakUtf8(WORK_PRODUCT_TAG),
    workProductRootTag: WORK_PRODUCT_TAG,
    oracleVerifiedPrimitivesRequired: ["receipt.kernel_signed"],
    oracleVerifiedPerRequest: ["decl.self_attested"],
    achievedTier: [
      ["execution_completed", "execution_started"],
      ["execution_failed", "execution_started"],
      ["execution_completed"],
      [],
    ].map((events) => ({ events: [...events].sort(), tier: achievedTierFromEventTypes(ladder, events) })),
    definitions: { ...DEFINITIONS },
  };
}

// These predicates are also run against freshly compiled D8 mutants.
const tier1ExactPrimitiveSet = (ladder: TierLadderV1): boolean =>
  canonicalize(ladder.tiers[1]?.primitives ?? []) === canonicalize(EXPECTED_TIER1_PRIMITIVES);
const tier1VerifiedSubset = (ladder: TierLadderV1): boolean =>
  (ladder.tiers[1]?.primitives ?? []).every((p) => ORACLE_VERIFIED.has(p.id));
const tier0DeclarationSet = (ladder: TierLadderV1): boolean =>
  canonicalize(ladder.tiers[0]?.primitives.map((p) => p.id).sort() ?? []) === canonicalize(["decl.self_attested"]);
const primitivePinsHold = (ladder: TierLadderV1): boolean =>
  tier1ExactPrimitiveSet(ladder) && tier1VerifiedSubset(ladder) && tier0DeclarationSet(ladder) &&
  ladder.tiers.every((t) => t.primitives.every((p) => p.id !== "confirm.target_system"));
function eventPinsHold(ladder: TierLadderV1): boolean {
  const groups = ladder.tiers.map((t) => t.requiredEventTypes);
  const requirements = ladder.tiers.flatMap((t) => [
    ...t.requiredEventTypes.flat(), ...t.nonEventRequirements, ...t.primitives.flatMap((p) => p.bind === null ? [] : [p.bind]),
  ]);
  return ladder.tiers.length === 2 &&
    canonicalize(groups) === canonicalize([[["execution_started"]], [["execution_completed"], ["execution_started"]]]) &&
    ladder.tiers.every((t) => t.nonEventRequirements.length === 0) &&
    requirements.every((r) => !/^courier_|^photo_|label|tracking/i.test(r));
}
function achievedTierPinsHold(ladder: TierLadderV1): boolean {
  return achievedTierFromEventTypes(ladder, ["execution_started", "execution_completed"]) === 1 &&
    achievedTierFromEventTypes(ladder, ["execution_started", "execution_failed"]) === 0 &&
    achievedTierFromEventTypes(ladder, ["execution_completed"]) === null &&
    achievedTierFromEventTypes(ladder, ["execution_failed"]) === null &&
    achievedTierFromEventTypes(ladder, []) === null;
}
const gateInput = (csd = freshCsd()): AcceptedProgramGateInput => ({
  csd: "document-print-leg", tierKey: "tier1", evidence: csd.evidence!, committedProgramHash: DOCUMENT_PRINT_LEG_PROGRAM_HASH,
});
const KNOWN_GAP = 'tier1: primitive "receipt.kernel_signed" depends on "ident.registered_key" absent from tier ≤ 1';

/** A copy of the vocabulary with receipt.kernel_signed's pre-v3 ident.registered_key dependency restored. */
const restoredDependencyIndex = () =>
  new Map(EVIDENCE_PRIMITIVES.map((p) => [p.id, p.id === "receipt.kernel_signed" ? { ...p, dependsOn: ["ident.registered_key"] } : p]));

/** Runs `run` while Object.prototype holds `name`, set by plain assignment, and deletes it before any expectation. */
function withInherited<T>(name: string, value: unknown, run: () => T): T {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  const out: { seen: boolean; result?: T } = { seen: false };
  proto[name] = value;
  try {
    out.seen = ({} as Record<string, unknown>)[name] === value;
    out.result = run();
  } finally {
    delete proto[name];
  }
  expect(out.seen).toBe(true);
  expect(Object.hasOwn(Object.prototype, name)).toBe(false);
  return out.result as T;
}

/** Runs `run` while `proto` holds index `i`, set by plain assignment, and deletes it before any expectation. */
function withInheritedIndex<T>(proto: object, i: number, value: unknown, run: () => T): T {
  const holder = proto as Record<number, unknown>;
  const out: { seen: boolean; result?: T } = { seen: false };
  holder[i] = value;
  try {
    out.seen = new Array(i + 1)[i] === value;
    out.result = run();
  } finally {
    delete holder[i];
  }
  expect(out.seen).toBe(true);
  expect(Object.hasOwn(proto, i)).toBe(false);
  return out.result as T;
}

describe("MVP PRINT unit — A: fresh inputs reproduce the cross-lane goldens", () => {
  it("A1: parses and resolves the built-in print-leg base without inheritance", () => {
    const csd = freshCsd();
    expect(CsdSchema.safeParse(structuredClone(printLegCsd)).success).toBe(true);
    const registry = loadBuiltinCsds();
    expect(registry.get(PRINT_LEG_URL)).toEqual(csd);
    expect(registry.resolve(PRINT_LEG_URL)).toEqual(csd);
    expect(csd.kind).toBe("base");
    expect(csd.baseDefinition).toBeNull();
    expect(registry.findUrlByType("document-print-leg")).toBe(PRINT_LEG_URL);
    expect(registry.get(`${PRINT_LEG_URL}-absent`)).toBeUndefined();
    expect(CsdSchema.safeParse({ ...csd, version: "invalid" }).success).toBe(false);
  });

  it("A2: reproduces the ladder vector, pin and exact CSD digest while preserving DPM", async () => {
    const csd = freshCsd();
    const ladder = await compileTierLadder(csd);
    expect(vectors.vectors.map((v) => v.csd)).toEqual(["csds/document-print-and-mail.csd.json", "csds/document-print-leg.csd.json"]);
    const vector = vectors.vectors[1]!;
    expect(ladder).toEqual(vector.ladder);
    expect(ladder).toEqual(goldens.ladder);
    expect(computeTierLadderDigest(ladder)).toBe(vector.ladderDigest);
    expect(vector.ladderDigest).toBe(PINNED_TIER_LADDER_DIGESTS[PRINT_LEG_URL]);
    expect(vector.ladderDigest).toBe(goldens.ladderDigest);
    expect(ladder.capabilityContractDigest).toBe(await computeContractDigest(csd));
    expect(ladder.capabilityContractDigest).toBe(goldens.capabilityContractDigest);
    const dpm = await compileTierLadder(structuredClone(CsdSchema.parse(printAndMailCsd)));
    expect(dpm).toEqual(vectors.vectors[0]!.ladder);
    const dpmDigest = "0xe9cf2a2f9f6dcc355a5c71cd503b7598c0cbf1b58429e452adfafe6cf0fe0560";
    expect(computeTierLadderDigest(dpm)).toBe(dpmDigest);
    expect(vectors.vectors[0]!.ladderDigest).toBe(dpmDigest);
    expect(PINNED_TIER_LADDER_DIGESTS[DPM_URL]).toBe(dpmDigest);
    expect(computeTierLadderDigest(ladder)).not.toBe(dpmDigest);
  });

  it("A3: pins exactly the DPM tier2 and print-leg tier1 registry entries", () => {
    expect(computeCommittedProgramHash(DOCUMENT_PRINT_LEG_PROGRAM)).toBe(DOCUMENT_PRINT_LEG_PROGRAM_HASH);
    expect(computeCommittedProgramHash(freshProgram())).toBe(goldens.programHash);
    expect(DOCUMENT_PRINT_LEG_PROGRAM_HASH).toBe(goldens.programHash);
    expect(DOCUMENT_PRINT_LEG_PROGRAM_HASH).toBe(PRINT_UNIT_THURSDAY_V1.committedProgramHash);
    expect(DOCUMENT_PRINT_LEG_PROGRAM).toEqual(goldens.program);
    expect(COMMITTED_PROGRAM_REGISTRY).toEqual([
      { csd: "document-print-and-mail", tier: "tier2", program: PRINT_AND_MAIL_INDEPENDENCE_PROGRAM, programHash: PRINT_AND_MAIL_INDEPENDENCE_PROGRAM_HASH },
      { csd: "document-print-leg", tier: "tier1", program: DOCUMENT_PRINT_LEG_PROGRAM, programHash: DOCUMENT_PRINT_LEG_PROGRAM_HASH },
    ]);
    expect(PRINT_AND_MAIL_INDEPENDENCE_PROGRAM_HASH).toBe("0xd229c8daa76cb3022041b6ff076d30a5ecb614d71f50a07f80f680629dcc2b86");
    expect(resolveAcceptedProgram("document-print-leg", "tier1")).toEqual({ ok: true, program: DOCUMENT_PRINT_LEG_PROGRAM, programHash: DOCUMENT_PRINT_LEG_PROGRAM_HASH });
    expect(resolveAcceptedProgram("document-print-leg", "tier2")).toEqual({ ok: false, code: "no-committed-program" });
    expect(resolveAcceptedProgram("document-print-leg", "tier0")).toEqual({ ok: true, program: null, programHash: null });
  });

  it("A4: independently encodes the EMPTY attestation set, first matching both ratified D4 goldens", () => {
    for (const vector of D4_EMPTY_ROOTS) expect(emptyAttestationSetRoot(vector.programHash)).toBe(vector.root);
    expect(goldens.attestationSetRootSelfCheck).toEqual(D4_EMPTY_ROOTS);
    expect(keccakUtf8(ATTSET_TAG)).toBe("0xf030abee776440d2f7c282ccb86af6198857c8b267814067fff27130046be146");
    expect(emptyAttestationSetRoot(DOCUMENT_PRINT_LEG_PROGRAM_HASH)).toBe(goldens.attestationSetRoot);
    expect(emptyAttestationSetRoot(ZERO_WORD)).not.toBe(goldens.attestationSetRoot);
    expect(emptyAttestationSetRoot(AB_WORD)).not.toBe(goldens.attestationSetRoot);
  });

  it("A5: the MVP work product root is the nonzero no-work-product tag hash", () => {
    expect(keccakUtf8(WORK_PRODUCT_TAG)).toBe(goldens.workProductRoot);
    expect(goldens.workProductRoot).not.toBe(ZERO_WORD);
    expect(keccakUtf8(`${WORK_PRODUCT_TAG}:changed`)).not.toBe(goldens.workProductRoot);
  });

  it("A6: fresh regeneration is byte-identical twice and to the shipped goldens file", async () => {
    const first = JSON.stringify(await buildGoldens(), null, 2) + "\n";
    const second = JSON.stringify(await buildGoldens(), null, 2) + "\n";
    expect(first).toBe(second);
    expect(first).toBe(readFileSync(new URL("../evidence/mvp-print-leg.goldens.json", import.meta.url), "utf8"));
  });

  it("A7: all independently probed section 7 values are literal pins", async () => {
    const generated = await buildGoldens();
    expect(generated.programHash).toBe("0x56c1897725442876a5b7adfde81b81c83b9ef09aade75aa3a81a911856330e4a");
    expect(generated.ladderDigest).toBe("0x8d353c7ce7a41e60c1e6167ccd7a7fe0f66d7d031c3c8db45127b2c53b0cf14b");
    expect(generated.capabilityContractDigest).toBe("sha256:e24f691b9dbe5fcb519782cc0d57ddfca2439f9d5841b76b5636cc6138e3d837");
    expect(generated.attestationSetRoot).toBe("0xafe770b61a150099cc2ab8a2585d8ecb33bdf345de947d6c4cf49c625471f366");
    expect(generated.workProductRoot).toBe("0x75325f8e90829d6e5d7c91479290dd711f3b7c314ab16fb147c3a7af5030c089");
    expect(keccakUtf8(ATTSET_TAG)).toBe("0xf030abee776440d2f7c282ccb86af6198857c8b267814067fff27130046be146");
  });
});

describe("MVP PRINT unit — B: the print-leg properties", () => {
  it("B1: exact primitive sets stay inside the oracle's verified set, with no carrier confirmation", async () => {
    const ladder = await compileTierLadder(freshCsd());
    expect(ladder.tiers[1]!.primitives).toEqual(EXPECTED_TIER1_PRIMITIVES);
    expect(new Set(ladder.tiers[1]!.primitives.map((p) => p.id))).toEqual(new Set(["receipt.kernel_signed"]));
    expect(tier1VerifiedSubset(ladder)).toBe(true);
    expect(ladder.tiers.every((t) => t.primitives.every((p) => p.id !== "confirm.target_system"))).toBe(true);
    expect(new Set(ladder.tiers[0]!.primitives.map((p) => p.id))).toEqual(new Set(["decl.self_attested"]));
    expect(primitivePinsHold(ladder)).toBe(true);
  });

  it("B2: exactly two tiers require print events only, with no non-event requirements", async () => {
    const ladder = await compileTierLadder(freshCsd());
    expect(ladder.tiers[0]!.requiredEventTypes).toEqual([["execution_started"]]);
    expect(ladder.tiers[1]!.requiredEventTypes).toEqual([["execution_completed"], ["execution_started"]]);
    expect(ladder.tiers.map((t) => t.nonEventRequirements)).toEqual([[], []]);
    expect(eventPinsHold(ladder)).toBe(true);
  });

  it("B3: exactly ordered print success, failure absence and auth stages, without mail parameters", () => {
    expect(DOCUMENT_PRINT_LEG_PROGRAM).toEqual(freshProgram());
    expect(DOCUMENT_PRINT_LEG_PROGRAM.stages.map((s) => s.id)).toEqual(["print-ok", "print-not-failed", "auth"]);
    expect(DOCUMENT_PRINT_LEG_PROGRAM.stages.some((s) => s.predicate === "event-present-independent")).toBe(false);
    expect(DOCUMENT_PRINT_LEG_PROGRAM.stages.some((s) => s.eventType?.startsWith("courier_"))).toBe(false);
    expect(Object.keys(DOCUMENT_PRINT_LEG_PROGRAM)).toEqual(["version", "schemaHash", "stages"]);
    expect(Object.hasOwn(DOCUMENT_PRINT_LEG_PROGRAM, "closeOn")).toBe(false);
    expect(Object.hasOwn(DOCUMENT_PRINT_LEG_PROGRAM, "requiresIndependentCarrierScan")).toBe(false);
  });

  it("B4: every tier1 program stage is bound and there is no unenforced tier evidence", () => {
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(freshCsd(), 1))).toEqual({ violations: [], unenforcedTierEvidence: [] });
  });

  it("B5: success reaches tier1 and a started failed print reaches the signed tier0 floor", async () => {
    const ladder = await compileTierLadder(freshCsd());
    expect(achievedTierPinsHold(ladder)).toBe(true);
    expect(achievedTierFromEventTypes(ladder, ["execution_started", "execution_completed"])).toBe(1);
    expect(achievedTierFromEventTypes(ladder, ["execution_started", "execution_failed"])).toBe(0);
    for (const events of [["execution_completed"], ["execution_failed"], []]) expect(achievedTierFromEventTypes(ladder, events)).toBeNull();
    // The ladder alone gives tier1 for {started, completed, failed}. The oracle's
    // event-absent program stage refuses that bundle; B3 and D2 pin that stage.
    expect(achievedTierFromEventTypes(ladder, ["execution_started", "execution_completed", "execution_failed"])).toBe(1);
  });
});

describe("MVP PRINT unit — C: the #349 production gate", () => {
  it("C1: the production gate admits print-leg tier 1 at the built-in registry and vocabulary", () => {
    expect(assertAcceptedProgramForTier(gateInput())).toEqual({ ok: true, registryPins: [] });
  });

  it("C2: a copied index that restores the receipt's ident.registered_key dependency is refused with exactly KNOWN_GAP, and the vocabulary is untouched", () => {
    const original = structuredClone(EVIDENCE_PRIMITIVES);
    expect(assertAcceptedProgramForTierWith(gateInput(), COMMITTED_PROGRAM_REGISTRY, { primitiveIndex: restoredDependencyIndex() })).toEqual({ ok: false, code: "tier-not-eligible", reasons: [KNOWN_GAP] });
    expect(EVIDENCE_PRIMITIVES).toEqual(original);
    expect(EVIDENCE_PRIMITIVES.find((p) => p.id === "receipt.kernel_signed")!.dependsOn).toEqual([]);
  });

  it("C3: tier0 accepts no program and refuses any committed program", () => {
    const input = { ...gateInput(), tierKey: "tier0" };
    expect(assertAcceptedProgramForTier({ ...input, committedProgramHash: null })).toEqual({ ok: true, registryPins: [] });
    expect(assertAcceptedProgramForTier(input)).toEqual({ ok: false, code: "program-on-tier-zero" });
  });

  it("C4: both the DPM program and a noncanonical 0X prefix fail the print-leg hash pin", () => {
    for (const hash of [PRINT_AND_MAIL_INDEPENDENCE_PROGRAM_HASH, DOCUMENT_PRINT_LEG_PROGRAM_HASH.replace(/^0x/, "0X")]) {
      expect(assertAcceptedProgramForTier({ ...gateInput(), committedProgramHash: hash })).toEqual({ ok: false, code: "program-hash-mismatch" });
    }
  });

  it("C5: the production gate ignores a smuggled primitive index: as a 2nd argument, a 3rd argument or an input field", () => {
    const smuggle = assertAcceptedProgramForTier as unknown as (input: unknown, second?: unknown, third?: unknown) => unknown;
    const primitiveIndex = restoredDependencyIndex();
    expect(smuggle(gateInput(), { primitiveIndex })).toEqual({ ok: true, registryPins: [] });
    expect(smuggle(gateInput(), COMMITTED_PROGRAM_REGISTRY, { primitiveIndex })).toEqual({ ok: true, registryPins: [] });
    expect(smuggle({ ...gateInput(), primitiveIndex })).toEqual({ ok: true, registryPins: [] });
  });

  it("C6: the production gate ignores a primitive index inherited from Object.prototype", () => {
    const input = gateInput();
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const inheritedIndex = restoredDependencyIndex();
    let seen = false;
    let gateResult: unknown;
    proto.primitiveIndex = inheritedIndex;
    try {
      seen = ({} as Record<string, unknown>).primitiveIndex === inheritedIndex;
      gateResult = assertAcceptedProgramForTier(input);
    } finally {
      delete proto.primitiveIndex;
    }
    expect(seen).toBe(true);
    expect(Object.hasOwn(Object.prototype, "primitiveIndex")).toBe(false);
    expect(gateResult).toEqual({ ok: true, registryPins: [] });
  });

  it("C7: evidenceIsExecutable ignores an index inherited from Object.prototype", () => {
    const refs = [{ id: "receipt.kernel_signed" }];
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const inheritedIndex = restoredDependencyIndex();
    let seen = false;
    let executable: unknown;
    proto.index = inheritedIndex;
    try {
      seen = ({} as Record<string, unknown>).index === inheritedIndex;
      executable = evidenceIsExecutable(1, refs);
    } finally {
      delete proto.index;
    }
    expect(seen).toBe(true);
    expect(Object.hasOwn(Object.prototype, "index")).toBe(false);
    expect(executable).toBe(true);
  });

  it("C8: eligibility ignores requireImplementedVerifier inherited from Object.prototype, and an own one still caps", () => {
    const csd: Pick<CSD, "url" | "evidence"> = {
      url: PRINT_LEG_URL,
      evidence: { tier1: { description: "", required: [], primitives: [{ id: "receipt.kernel_signed" }, { id: "ident.registered_key" }] } },
    };
    const reportOnly = computeCsdEligibility(csd);
    const enforcing = computeCsdEligibility(csd, { requireImplementedVerifier: true });
    const proto = Object.prototype as unknown as Record<string, unknown>;
    let seen = false;
    let inheritedFlagReport: unknown;
    proto.requireImplementedVerifier = true;
    try {
      seen = ({} as Record<string, unknown>).requireImplementedVerifier === true;
      inheritedFlagReport = computeCsdEligibility(csd);
    } finally {
      delete proto.requireImplementedVerifier;
    }
    expect(seen).toBe(true);
    expect(Object.hasOwn(Object.prototype, "requireImplementedVerifier")).toBe(false);
    expect(reportOnly).toMatchObject({ verdict: "ELIGIBLE", eligibleTier: 1, declaredTier: 1 });
    expect(enforcing).toMatchObject({ verdict: "CAPPED", eligibleTier: 0, declaredTier: 1, cappedReason: 'tier1: primitive "ident.registered_key" verifier not implemented (stub)' });
    expect(inheritedFlagReport).toEqual(reportOnly);
  });

  it("C9: an own option still counts when it is a getter that is not enumerable; each is read once, and a throw from it propagates", () => {
    let reads = 0;
    const ownGetter = (key: string, value: unknown) =>
      Object.defineProperty({}, key, { get: () => { reads += 1; return value; } });
    const throwing = (key: string) =>
      Object.defineProperty({}, key, { get: () => { throw new Error(`read ${key}`); } });
    const receiptOnly: Pick<CSD, "url" | "evidence"> = {
      url: PRINT_LEG_URL,
      evidence: { tier1: { description: "", required: [], primitives: [{ id: "receipt.kernel_signed" }] } },
    };
    const stubOnly: Pick<CSD, "url" | "evidence"> = {
      url: PRINT_LEG_URL,
      evidence: { tier1: { description: "", required: [], primitives: [{ id: "ident.registered_key" }] } },
    };
    expect(assertAcceptedProgramForTierWith(gateInput(), COMMITTED_PROGRAM_REGISTRY, ownGetter("primitiveIndex", restoredDependencyIndex()))).toEqual({ ok: false, code: "tier-not-eligible", reasons: [KNOWN_GAP] });
    expect(computeCsdEligibility(receiptOnly)).toMatchObject({ verdict: "ELIGIBLE", eligibleTier: 1 });
    expect(computeCsdEligibility(receiptOnly, ownGetter("index", restoredDependencyIndex()))).toMatchObject({ verdict: "CAPPED", eligibleTier: 0, cappedReason: KNOWN_GAP });
    expect(computeCsdEligibility(stubOnly)).toMatchObject({ verdict: "ELIGIBLE", eligibleTier: 1 });
    expect(computeCsdEligibility(stubOnly, ownGetter("requireImplementedVerifier", true))).toMatchObject({ verdict: "CAPPED", eligibleTier: 0 });
    expect(reads).toBe(3);
    expect(() => assertAcceptedProgramForTierWith(gateInput(), COMMITTED_PROGRAM_REGISTRY, throwing("primitiveIndex"))).toThrow("read primitiveIndex");
    expect(() => computeCsdEligibility(stubOnly, throwing("index"))).toThrow("read index");
    expect(() => computeCsdEligibility(stubOnly, throwing("requireImplementedVerifier"))).toThrow("read requireImplementedVerifier");
  });

  it("C10: the production gate refuses a tier with no own primitives, with or without primitives inherited from Object.prototype", () => {
    const csd = freshCsd();
    const printLegTier1 = tierOf(freshCsd(), 1).primitives;
    delete tierOf(csd, 1).primitives;
    const input = gateInput(csd);
    const own = assertAcceptedProgramForTier(input);
    expect(own).toEqual({ ok: false, code: "tier-not-eligible", reasons: [expect.stringMatching(/^tier1: no structured primitives\[\] /)] });
    expect(withInherited("primitives", printLegTier1, () => assertAcceptedProgramForTier(input))).toEqual(own);
  });

  it("C11: the production gate refuses a ref with no own id, with or without an id inherited from Object.prototype", () => {
    const csd = freshCsd();
    delete (tierOf(csd, 1).primitives![0] as { id?: string }).id;
    const input = gateInput(csd);
    const own = assertAcceptedProgramForTier(input);
    expect(own).toEqual({ ok: false, code: "tier-not-eligible", reasons: [expect.stringMatching(/^tier1: unknown primitive "undefined" /), expect.stringMatching(/^tier1: only decl\.self_attested /)] });
    expect(withInherited("id", "receipt.kernel_signed", () => assertAcceptedProgramForTier(input))).toEqual(own);
  });

  it("C12: the program check ignores a bind or primitives inherited from Object.prototype", () => {
    const unbound = { violations: [{ code: "positive-stage-not-bound-by-tier", stageId: "print-ok", eventType: "execution_completed" }], unenforcedTierEvidence: [] };
    const printLegTier1 = tierOf(freshCsd(), 1).primitives;
    const noBind = tierOf(freshCsd(), 1);
    delete noBind.primitives![0]!.bind;
    const noPrimitives = tierOf(freshCsd(), 1);
    delete noPrimitives.primitives;
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, noBind)).toEqual(unbound);
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, noPrimitives)).toEqual(unbound);
    expect(withInherited("bind", "execution_completed", () => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, noBind))).toEqual(unbound);
    expect(withInherited("primitives", printLegTier1, () => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, noPrimitives))).toEqual(unbound);
  });

  it("C13: the program check ignores params or a role inherited from Object.prototype, and an own role still counts", () => {
    const clean = { violations: [], unenforcedTierEvidence: [] };
    const tier = tierOf(freshCsd(), 1);
    const noParams = tierOf(freshCsd(), 1);
    delete noParams.primitives![0]!.params;
    const ownSupporting = tierOf(freshCsd(), 1);
    ownSupporting.primitives![0]!.params = { role: "supporting" };
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tier)).toEqual(clean);
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, noParams)).toEqual(clean);
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, ownSupporting)).toEqual({ violations: [{ code: "positive-stage-on-supporting-evidence", stageId: "print-ok", eventType: "execution_completed" }], unenforcedTierEvidence: [] });
    expect(withInherited("role", "supporting", () => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tier))).toEqual(clean);
    expect(withInherited("params", { role: "supporting" }, () => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, noParams))).toEqual(clean);
  });

  it("C14: the registry pins ignore primitives, an id, params or a registryId inherited from Object.prototype", () => {
    const ident = "ident.registered_key";
    const tier0 = (primitives?: unknown[]): Record<string, CsdEvidenceTier> =>
      ({ tier0: (primitives === undefined ? { description: "", required: [] } : { description: "", required: [], primitives }) as CsdEvidenceTier });
    const refused = { ok: false, reasons: [`tier0: "${ident}" names no registryId, so the deal cannot pin its registry`] };
    const none = { ok: true, pins: [] };
    expect(requiredRegistryPins(tier0([{ id: ident, params: { registryId: "reg-1" } }]), 0)).toEqual({ ok: true, pins: [{ primitiveId: ident, registryId: "reg-1" }] });
    const cases: [string, unknown, Record<string, CsdEvidenceTier>, unknown][] = [
      ["registryId", "reg-1", tier0([{ id: ident, params: {} }]), refused],
      ["primitives", [{ id: ident, params: { registryId: "reg-1" } }], tier0(), none],
      ["id", ident, tier0([{ params: { registryId: "reg-1" } }]), none],
      ["params", { registryId: "reg-1" }, tier0([{ id: ident }]), refused],
    ];
    for (const [name, value, evidence, ownResult] of cases) {
      expect(requiredRegistryPins(evidence, 0)).toEqual(ownResult);
      expect(withInherited(name, value, () => requiredRegistryPins(evidence, 0))).toEqual(ownResult);
    }
  });

  it("C15: the tier-0 pins and eligibility ignore a tier key inherited from Object.prototype", () => {
    const csd = freshCsd();
    delete csd.evidence!.tier0;
    const input = { ...gateInput(csd), tierKey: "tier0", committedProgramHash: null };
    const pinnableTier0 = { description: "", required: [], primitives: [{ id: "ident.registered_key", params: { registryId: "reg-1" } }] };
    expect(assertAcceptedProgramForTier(input)).toEqual({ ok: true, registryPins: [] });
    expect(withInherited("tier0", pinnableTier0, () => assertAcceptedProgramForTier(input))).toEqual({ ok: true, registryPins: [] });
    const printLeg = freshCsd();
    const report = computeCsdEligibility(printLeg);
    expect(report).toMatchObject({ verdict: "ELIGIBLE", eligibleTier: 1, declaredTier: 1 });
    expect(report.perTier.map((t) => t.tier)).toEqual([0, 1]);
    expect(withInherited("tier2", { description: "", required: [], primitives: [{ id: "decl.self_attested" }] }, () => computeCsdEligibility(printLeg))).toEqual(report);
  });

  it("C16: eligibility ignores an evidence map inherited from Object.prototype", () => {
    const urlOnly: Pick<CSD, "url" | "evidence"> = { url: PRINT_LEG_URL };
    const report = computeCsdEligibility(urlOnly);
    expect(report).toEqual({ url: PRINT_LEG_URL, verdict: "ELIGIBLE", eligibleTier: 0, declaredTier: 0, perTier: [], cappedReason: undefined });
    expect(withInherited("evidence", freshCsd().evidence, () => computeCsdEligibility(urlOnly))).toEqual(report);
  });

  it("C17: eligibility reads no inherited id through a string where a ref belongs", () => {
    const csd = freshCsd();
    (tierOf(csd, 1).primitives! as unknown[])[0] = "receipt.kernel_signed";
    const report = computeCsdEligibility(csd);
    expect(report).toMatchObject({ verdict: "CAPPED", eligibleTier: 0, declaredTier: 1, cappedReason: expect.stringMatching(/^tier1: unknown primitive "undefined" /) });
    expect(withInherited("id", "receipt.kernel_signed", () => computeCsdEligibility(csd))).toEqual(report);
  });

  it("C18: dependency closure ignores an id or primitives inherited from Object.prototype", () => {
    const options = { index: restoredDependencyIndex() };
    const tier = (primitives?: unknown[]) =>
      (primitives === undefined ? { description: "", required: [] } : { description: "", required: [], primitives }) as CsdEvidenceTier;
    const receipt = { id: "receipt.kernel_signed" };
    const unknownAt = (k: number) => expect.stringMatching(new RegExp(`^tier${k}: unknown primitive "undefined" `));
    const cases: [string, unknown, Record<string, CsdEvidenceTier>, unknown[]][] = [
      ["id", "ident.registered_key", { tier1: tier([receipt, {}]) }, [KNOWN_GAP, unknownAt(1)]],
      ["primitives", [{ id: "ident.registered_key" }], { tier0: tier(), tier1: tier([receipt]) }, [KNOWN_GAP]],
      ["id", "ident.registered_key", { tier0: tier([{}]), tier1: tier([receipt]) }, [unknownAt(0), KNOWN_GAP]],
    ];
    for (const [name, value, evidence, reasons] of cases) {
      const csd = { url: PRINT_LEG_URL, evidence };
      const own = computeCsdEligibility(csd, options);
      expect(own.perTier.flatMap((t) => t.reasons)).toEqual(reasons);
      expect(withInherited(name, value, () => computeCsdEligibility(csd, options))).toEqual(own);
    }
  });

  it("C19: own getters that are not enumerable still count, each read a stated number of times, and a throw from one propagates; primitives inherited from another prototype do not count", () => {
    const counted = () => {
      const reads = { id: 0, primitives: 0 };
      const ref = (id: string, data: object = {}) => Object.defineProperty({ ...data }, "id", { get: () => { reads.id += 1; return id; } });
      const tier = (refs: unknown[]) => Object.defineProperty({ description: "", required: [] }, "primitives", { get: () => { reads.primitives += 1; return refs; } }) as CsdEvidenceTier;
      return { reads, ref, tier };
    };
    const throwingRef = Object.defineProperty({}, "id", { get: () => { throw new Error("read id"); } });
    const throwingTier = Object.defineProperty({ description: "", required: [] }, "primitives", { get: () => { throw new Error("read primitives"); } }) as CsdEvidenceTier;
    const plain = { description: "", required: [], primitives: [{ id: "receipt.kernel_signed" }] };
    const e = counted();
    expect(computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier1: e.tier([e.ref("receipt.kernel_signed")]) } })).toEqual(computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier1: plain } }));
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const p = counted();
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, p.tier([p.ref(printLegRef.id, { bind: printLegRef.bind, params: printLegRef.params })]))).toEqual({ violations: [], unenforcedTierEvidence: [] });
    const r = counted();
    expect(requiredRegistryPins({ tier0: r.tier([r.ref("ident.registered_key", { params: { registryId: "reg-1" } })]) }, 0)).toEqual({ ok: true, pins: [{ primitiveId: "ident.registered_key", registryId: "reg-1" }] });
    expect(() => computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier1: { ...plain, primitives: [throwingRef] } as unknown as CsdEvidenceTier } })).toThrow("read id");
    expect(() => computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier1: throwingTier } })).toThrow("read primitives");
    expect(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, throwingTier)).toThrow("read primitives");
    expect(() => requiredRegistryPins({ tier0: { ...plain, primitives: [throwingRef] } as unknown as CsdEvidenceTier }, 0)).toThrow("read id");
    expect(() => requiredRegistryPins({ tier0: throwingTier }, 0)).toThrow("read primitives");
    const throwingParams = Object.defineProperty({ id: printLegRef.id, bind: printLegRef.bind }, "params", { get: () => { throw new Error("read params"); } });
    expect(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, { ...plain, primitives: [throwingParams] } as unknown as CsdEvidenceTier)).toThrow("read params");
    const tierReads = { tier1: 0 };
    const tier1Getter = Object.defineProperty({}, "tier1", { get: () => { tierReads.tier1 += 1; return plain; } }) as Record<string, CsdEvidenceTier>;
    computeCsdEligibility({ url: PRINT_LEG_URL, evidence: tier1Getter });
    expect(tierReads.tier1).toBe(1);
    const inheritsPrimitives = Object.create({ primitives: tierOf(freshCsd(), 1).primitives }) as CsdEvidenceTier;
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, inheritsPrimitives)).toEqual(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, { description: "", required: [] }));
    class IdOnPrototype { get id(): string { return "receipt.kernel_signed"; } }
    expect(computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier1: { ...plain, primitives: [new IdOnPrototype()] } as unknown as CsdEvidenceTier } })).toMatchObject({ verdict: "CAPPED", eligibleTier: 0, declaredTier: 1, cappedReason: expect.stringMatching(/^tier1: unknown primitive "undefined" /) });
    expect([e.reads, p.reads, r.reads]).toEqual([{ id: 3, primitives: 2 }, { id: 0, primitives: 1 }, { id: 1, primitives: 1 }]);
    const element = { eligibility: 0, check: 0, pins: 0, gate: 0 };
    const readAt0 = (key: keyof typeof element, ref: unknown) =>
      Object.defineProperty([], 0, { get: () => { element[key] += 1; return ref; }, enumerable: true }) as unknown as CsdEvidenceTier["primitives"];
    computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier1: { ...plain, primitives: readAt0("eligibility", plain.primitives[0]) } as unknown as CsdEvidenceTier } });
    checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, { ...plain, primitives: readAt0("check", printLegRef) } as unknown as CsdEvidenceTier);
    requiredRegistryPins({ tier0: { ...plain, primitives: readAt0("pins", { id: "ident.registered_key", params: { registryId: "reg-1" } }) } as unknown as CsdEvidenceTier }, 0);
    const gateCsd = freshCsd();
    tierOf(gateCsd, 1).primitives = readAt0("gate", printLegRef);
    assertAcceptedProgramForTier(gateInput(gateCsd));
    expect(element).toEqual({ eligibility: 3, check: 1, pins: 1, gate: 1 });
  });

  it("C20: null where a ref or tier is read plainly still throws a TypeError, and the optional reads still take null", () => {
    const nullRef = { description: "", required: [], primitives: [null] } as unknown as CsdEvidenceTier;
    const csd = freshCsd();
    csd.evidence!.tier2 = nullRef;
    expect(() => computeCsdEligibility({ url: PRINT_LEG_URL, evidence: { tier2: nullRef } })).toThrow(TypeError);
    expect(() => assertAcceptedProgramForTier(gateInput(csd))).toThrow(TypeError);
    expect(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, nullRef)).toThrow(TypeError);
    expect(() => requiredRegistryPins({ tier0: nullRef }, 0)).toThrow(TypeError);
    const nullParams = tierOf(freshCsd(), 1);
    nullParams.primitives![0]!.params = null as unknown as Record<string, unknown>;
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, nullParams)).toEqual({ violations: [], unenforcedTierEvidence: [] });
    expect(requiredRegistryPins({ tier0: null } as unknown as Record<string, CsdEvidenceTier>, 0)).toEqual({ ok: true, pins: [] });
    expect(requiredRegistryPins({ tier0: { description: "", required: [], primitives: [{ id: "ident.registered_key", params: null }] } } as unknown as Record<string, CsdEvidenceTier>, 0)).toEqual({ ok: false, reasons: ['tier0: "ident.registered_key" names no registryId, so the deal cannot pin its registry'] });
  });

  it("C21: a hole in a tier's primitives gives the same result whether or not Object.prototype or Array.prototype holds its index", () => {
    const outcome = (run: () => unknown): { returned: unknown } | { threw: string } => {
      try {
        return { returned: run() };
      } catch (error) {
        return { threw: String(error) };
      }
    };
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const identRef = { id: "ident.registered_key", params: { registryId: "reg-1" } };
    const holeAt0 = freshCsd();
    tierOf(holeAt0, 1).primitives = new Array(1);
    const holeAt1 = freshCsd();
    const tier0Refs = [tierOf(holeAt1, 0).primitives![0]!];
    tier0Refs.length = 2;
    tierOf(holeAt1, 0).primitives = tier0Refs;
    const tier1Input = gateInput(holeAt0);
    const tier0Input = { ...gateInput(holeAt1), tierKey: "tier0", committedProgramHash: null };
    const holeTier = tierOf(holeAt0, 1);
    const holeEvidence = holeAt1.evidence!;
    const calls: [string, number, unknown, () => unknown][] = [
      ["the gate at tier 1", 0, printLegRef, () => assertAcceptedProgramForTier(tier1Input)],
      ["the gate at tier 0", 1, identRef, () => assertAcceptedProgramForTier(tier0Input)],
      ["eligibility", 0, printLegRef, () => computeCsdEligibility(holeAt0)],
      ["the program check", 0, printLegRef, () => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, holeTier)],
      ["the registry pins", 1, identRef, () => requiredRegistryPins(holeEvidence, 0)],
    ];
    const got = calls.map(([name, i, ref, run]) => ({
      name,
      none: outcome(run),
      objectPrototype: withInheritedIndex(Object.prototype, i, ref, () => outcome(run)),
      arrayPrototype: withInheritedIndex(Array.prototype, i, ref, () => outcome(run)),
    }));
    expect(got).toEqual(got.map(({ name, none }) => ({ name, none: { threw: expect.stringMatching(/^TypeError: /) }, objectPrototype: none, arrayPrototype: none })));
  });

  it("C-a: each reader throws a TypeError at the first index its tier's primitives doesn't own and reads no later element; the gate reads that element once", () => {
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const reads = { x: 0 };
    const withHole = () => {
      const csd = freshCsd();
      const refs: unknown[] = [printLegRef];
      refs.length = 2;
      Object.defineProperty(refs, 2, { get: () => { reads.x += 1; return printLegRef; }, enumerable: true });
      tierOf(csd, 1).primitives = refs as CsdEvidenceTier["primitives"];
      return csd;
    };
    expect(() => computeCsdEligibility(withHole())).toThrow(TypeError);
    expect(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(withHole(), 1))).toThrow(TypeError);
    expect(() => requiredRegistryPins(withHole().evidence!, 1)).toThrow(TypeError);
    expect(reads.x).toBe(0);
    expect(() => assertAcceptedProgramForTier(gateInput(withHole()))).toThrow(TypeError);
    expect(reads.x).toBe(1);
  });

  it("C-b: each walk of a tier's primitives reads its length once", () => {
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const grows: unknown[] = [];
    let appended = false;
    Object.defineProperty(grows, 0, {
      get: () => {
        if (!appended) {
          appended = true;
          grows.push({ id: "unknown.n508" });
        }
        return printLegRef;
      },
      enumerable: true,
    });
    const growing = freshCsd();
    tierOf(growing, 1).primitives = grows as CsdEvidenceTier["primitives"];
    expect(assertAcceptedProgramForTier(gateInput(growing))).toEqual(assertAcceptedProgramForTier(gateInput()));
    const cut = () => {
      const csd = freshCsd();
      const refs: unknown[] = [];
      let first = true;
      Object.defineProperty(refs, 0, { get: () => { if (first) { first = false; refs.length = 1; } return printLegRef; }, enumerable: true });
      refs[1] = printLegRef;
      tierOf(csd, 1).primitives = refs as CsdEvidenceTier["primitives"];
      return csd;
    };
    expect(() => computeCsdEligibility(cut())).toThrow(TypeError);
    expect(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(cut(), 1))).toThrow(TypeError);
    expect(() => requiredRegistryPins(cut().evidence!, 1)).toThrow(TypeError);
  });

  it("C-d: a tier's primitives that is a string reads as before: each character is a ref with no own id", () => {
    const csd = freshCsd();
    tierOf(csd, 1).primitives = "ab" as unknown as CsdEvidenceTier["primitives"];
    expect(computeCsdEligibility(csd)).toMatchObject({ verdict: "CAPPED", eligibleTier: 0, declaredTier: 1, cappedReason: expect.stringMatching(/^tier1: unknown primitive "undefined" /) });
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(csd, 1))).toEqual({ violations: [{ code: "positive-stage-not-bound-by-tier", stageId: "print-ok", eventType: "execution_completed" }], unenforcedTierEvidence: [] });
    expect(requiredRegistryPins(csd.evidence!, 1)).toEqual({ ok: true, pins: [] });
    expect(assertAcceptedProgramForTier(gateInput(csd))).toMatchObject({ ok: false, code: "tier-not-eligible" });
  });

  it("C-e: a tier's primitives that is neither an array nor a primitive string makes each reader throw a TypeError, and the gate answers as before", () => {
    const outcome = (run: () => unknown): { returned: unknown } | { threw: string } => {
      try {
        return { returned: run() };
      } catch (error) {
        return { threw: String(error) };
      }
    };
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const argumentsWithout0 = (function (_ref: unknown) { return arguments; })(printLegRef);
    delete argumentsWithout0[0];
    const cases: [string, unknown, object | null][] = [
      ["S2a: Object.create([ref])", Object.create([printLegRef]), null],
      ["S2c: {length: 1} on Array.prototype, with Array.prototype[0] = ref", Object.setPrototypeOf({ length: 1 }, Array.prototype), Array.prototype],
      ["S2d: {length: 1} on Array.prototype, with Object.prototype[0] = ref", Object.setPrototypeOf({ length: 1 }, Array.prototype), Object.prototype],
      ["S2e: arguments without index 0, with Object.prototype[0] = ref", argumentsWithout0, Object.prototype],
      ["S11: new Uint8Array(1)", new Uint8Array(1), null],
      ["a Set holding ref", new Set([printLegRef]), null],
      ['new String("ab")', new String("ab"), null],
    ];
    const asString = freshCsd();
    tierOf(asString, 1).primitives = "ab" as unknown as CsdEvidenceTier["primitives"];
    const gateOnString = outcome(() => assertAcceptedProgramForTier(gateInput(asString)));
    const got = cases.map(([name, primitives, proto]) => {
      const csd = freshCsd();
      tierOf(csd, 1).primitives = primitives as CsdEvidenceTier["primitives"];
      const tier = tierOf(csd, 1);
      const evidence = csd.evidence!;
      const input = gateInput(csd);
      const run = () => [
        outcome(() => computeCsdEligibility(csd)),
        outcome(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tier)),
        outcome(() => requiredRegistryPins(evidence, 1)),
        outcome(() => assertAcceptedProgramForTier(input)),
      ];
      return { name, outcomes: proto === null ? run() : withInheritedIndex(proto, 0, printLegRef, run) };
    });
    const typeError = { threw: expect.stringMatching(/^TypeError: /) };
    expect(gateOnString).toMatchObject({ returned: { ok: false, code: "tier-not-eligible" } });
    expect(got).toEqual(cases.map(([name]) => ({ name, outcomes: [typeError, typeError, typeError, name === 'new String("ab")' ? gateOnString : typeError] })));
  });

  it("C-f: the gate copies an array that two tiers share once, so it reads the array's element getter once", () => {
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const reads = { element: 0 };
    const shared = Object.defineProperty([], 0, { get: () => { reads.element += 1; return printLegRef; }, enumerable: true }) as unknown as CsdEvidenceTier["primitives"];
    const csd = freshCsd();
    tierOf(csd, 0).primitives = shared;
    tierOf(csd, 1).primitives = shared;
    expect(assertAcceptedProgramForTier(gateInput(csd))).toMatchObject({ ok: false, code: "tier-not-eligible" });
    expect(reads.element).toBe(1);
  });

  it("C-g: an own Symbol.iterator on a tier's primitives steers no reader and not the gate", () => {
    const csd = freshCsd();
    Object.defineProperty(tierOf(csd, 1).primitives!, Symbol.iterator, { value: function* () {} });
    const fresh = freshCsd();
    expect(computeCsdEligibility(csd)).toMatchObject({ verdict: "ELIGIBLE", eligibleTier: 1, declaredTier: 1 });
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(csd, 1))).toEqual({ violations: [], unenforcedTierEvidence: [] });
    expect(requiredRegistryPins(csd.evidence!, 1)).toEqual(requiredRegistryPins(fresh.evidence!, 1));
    expect(assertAcceptedProgramForTier(gateInput(csd))).toEqual(assertAcceptedProgramForTier(gateInput(fresh)));
  });

  it("C-h: a null-prototype array of primitives reads as an array at each reader and at the gate", () => {
    const csd = freshCsd();
    tierOf(csd, 1).primitives = Object.setPrototypeOf([...tierOf(csd, 1).primitives!], null) as CsdEvidenceTier["primitives"];
    const fresh = freshCsd();
    expect(computeCsdEligibility(csd)).toMatchObject({ verdict: "ELIGIBLE", eligibleTier: 1, declaredTier: 1 });
    expect(checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(csd, 1))).toEqual({ violations: [], unenforcedTierEvidence: [] });
    expect(requiredRegistryPins(csd.evidence!, 1)).toEqual(requiredRegistryPins(fresh.evidence!, 1));
    expect(assertAcceptedProgramForTier(gateInput(csd))).toEqual(assertAcceptedProgramForTier(gateInput(fresh)));
  });

  it("C-j: a tier's primitives of one element with length 2 ** 16 makes each reader throw a TypeError at index 1, and the gate answers as before", () => {
    const csd = freshCsd();
    tierOf(csd, 1).primitives!.length = 2 ** 16;
    expect(() => computeCsdEligibility(csd)).toThrow(TypeError);
    expect(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(csd, 1))).toThrow(TypeError);
    expect(() => requiredRegistryPins(csd.evidence!, 1)).toThrow(TypeError);
    expect(() => assertAcceptedProgramForTier(gateInput(csd))).toThrow(TypeError);
  });

  it("C22: an own option on a frozen options object with no prototype still counts, at the gate and at eligibility", () => {
    const bare = (key: string, value: unknown) => Object.freeze(Object.assign(Object.create(null), { [key]: value }));
    const receiptOnly: Pick<CSD, "url" | "evidence"> = {
      url: PRINT_LEG_URL,
      evidence: { tier1: { description: "", required: [], primitives: [{ id: "receipt.kernel_signed" }] } },
    };
    const stubOnly: Pick<CSD, "url" | "evidence"> = {
      url: PRINT_LEG_URL,
      evidence: { tier1: { description: "", required: [], primitives: [{ id: "ident.registered_key" }] } },
    };
    expect(assertAcceptedProgramForTierWith(gateInput(), COMMITTED_PROGRAM_REGISTRY, bare("primitiveIndex", restoredDependencyIndex()))).toEqual({ ok: false, code: "tier-not-eligible", reasons: [KNOWN_GAP] });
    expect(computeCsdEligibility(receiptOnly, bare("index", restoredDependencyIndex()))).toMatchObject({ verdict: "CAPPED", eligibleTier: 0, cappedReason: KNOWN_GAP });
    expect(computeCsdEligibility(stubOnly, bare("requireImplementedVerifier", true))).toMatchObject({ verdict: "CAPPED", eligibleTier: 0 });
  });

  it("C-k: no reader and not the gate reads an index a tier's primitives doesn't own, while Object.prototype and Array.prototype hold an accessor there", () => {
    const printLegRef = tierOf(freshCsd(), 1).primitives![0]!;
    const withHole = () => {
      const csd = freshCsd();
      const refs: unknown[] = [printLegRef];
      refs.length = 2;
      tierOf(csd, 1).primitives = refs as CsdEvidenceTier["primitives"];
      return csd;
    };
    const [e, p, r, g] = [withHole(), withHole(), withHole(), withHole()];
    const outcome = (run: () => unknown): { returned: unknown } | { threw: string } => {
      try {
        return { returned: run() };
      } catch (error) {
        return { threw: String(error) };
      }
    };
    const protos: object[] = [Object.prototype, Array.prototype];
    let reads = 0;
    const got: unknown[] = [];
    for (const proto of protos) {
      Object.defineProperty(proto, 1, {
        configurable: true,
        get: () => { reads += 1; return printLegRef; },
        set(this: object, value: unknown) { Object.defineProperty(this, 1, { value, writable: true, enumerable: true, configurable: true }); },
      });
    }
    try {
      got.push(outcome(() => computeCsdEligibility(e)));
      got.push(outcome(() => checkCommittedProgramForTier(DOCUMENT_PRINT_LEG_PROGRAM, tierOf(p, 1))));
      got.push(outcome(() => requiredRegistryPins(r.evidence!, 1)));
      got.push(outcome(() => assertAcceptedProgramForTier(gateInput(g))));
    } finally {
      for (const proto of protos) delete (proto as unknown as Record<number, unknown>)[1];
    }
    expect(protos.map((proto) => Object.hasOwn(proto, 1))).toEqual([false, false]);
    expect(reads).toBe(0);
    const hole = { threw: "TypeError: a tier's primitives has no own element at index 1" };
    expect(got).toEqual([hole, hole, hole, { threw: "TypeError: Cannot convert undefined or null to object" }]);
  });
});

describe("MVP PRINT unit — D: negative controls", () => {
  const programMutants: { id: string; mutate: (program: CommittedProgram) => void; code?: TierAssuranceViolation["code"] }[] = [
    { id: "D1 primitive instead of completion event", mutate: (p) => { p.stages[0]!.eventType = "printer_job_verified"; }, code: "positive-stage-not-bound-by-tier" },
    { id: "D2 missing failure absence", mutate: (p) => { p.stages.splice(1, 1); }, code: "completion-without-failure-absence" },
    { id: "D3 missing auth", mutate: (p) => { p.stages.pop(); }, code: "missing-not-simulated" },
    { id: "D4 closeOn delivery", mutate: (p) => { p.stages.push({ id: "mail", predicate: "event-present", eventType: "courier_delivery_confirmed" }); }, code: "positive-stage-not-bound-by-tier" },
    { id: "D5 closeOn pickup", mutate: (p) => { p.stages.push({ id: "mail", predicate: "event-present", eventType: "courier_pickup_confirmed" }); }, code: "positive-stage-not-bound-by-tier" },
    { id: "D6 independent carrier scan", mutate: (p) => { p.stages.push({ id: "mail", predicate: "event-present-independent", eventType: "courier_pickup_confirmed", allowedProvenance: ["independent_carrier_scan"] }); }, code: "positive-stage-not-bound-by-tier" },
    { id: "D7 swapped committed order", mutate: (p) => { [p.stages[0], p.stages[1]] = [p.stages[1]!, p.stages[0]!]; } },
  ];
  it.each(programMutants)("$id changes the committed hash and catches the named check", ({ mutate, code }) => {
    const program = freshProgram();
    mutate(program);
    expect(computeCommittedProgramHash(program)).not.toBe(computeCommittedProgramHash(freshProgram()));
    const checked = checkCommittedProgramForTier(program, tierOf(freshCsd(), 1));
    if (code === undefined) {
      expect(checked).toEqual({ violations: [], unenforcedTierEvidence: [] });
      expect(program.stages.map((s) => s.id)).not.toEqual(["print-ok", "print-not-failed", "auth"]);
    } else {
      expect(checked.violations.map((v) => v.code)).toContain(code);
    }
  });

  async function changedLadder(csd: CSD): Promise<TierLadderV1> {
    const ladder = await compileTierLadder(csd);
    expect(computeTierLadderDigest(ladder)).not.toBe(computeTierLadderDigest(await compileTierLadder(freshCsd())));
    return ladder;
  }

  it("D8(a): a machine log changes the digest, exact primitive/event/tier pins and program binding", async () => {
    const csd = freshCsd();
    tierOf(csd, 1).primitives = [{ id: "machine.execution_log", bind: "printer_log_captured" }];
    tierOf(csd, 1).required.push("printer_log_captured");
    const ladder = await changedLadder(csd);
    expect(tier1ExactPrimitiveSet(ladder)).toBe(false);
    expect(primitivePinsHold(ladder)).toBe(false);
    expect(eventPinsHold(ladder)).toBe(false);
    expect(achievedTierPinsHold(ladder)).toBe(false);
    expect(checkCommittedProgramForTier(freshProgram(), tierOf(csd, 1)).violations.map((v) => v.code)).toContain("positive-stage-not-bound-by-tier");
  });

  it("D8(b): carrier confirmation changes the digest; exact pins reject even a verified-subset primitive", async () => {
    const csd = freshCsd();
    tierOf(csd, 1).primitives!.push({ id: "confirm.target_system", params: { channel: "webhook", matcher: "carrier.delivery_scan" }, bind: "courier_delivery_confirmed" });
    tierOf(csd, 1).required.push("courier_delivery_confirmed");
    const ladder = await changedLadder(csd);
    expect(tier1ExactPrimitiveSet(ladder)).toBe(false);
    expect(tier1VerifiedSubset(ladder)).toBe(true);
    expect(primitivePinsHold(ladder)).toBe(false);
    expect(eventPinsHold(ladder)).toBe(false);
    expect(achievedTierPinsHold(ladder)).toBe(false);
    expect(assertAcceptedProgramForTier(gateInput(csd))).toEqual({
      ok: false, code: "tier-not-eligible", reasons: ['tier1: primitive "confirm.target_system" verifier not implemented (stub)'],
    });
  });

  it("D8(c): supporting receipt changes the digest and cannot prove the program's release stage", async () => {
    const csd = freshCsd();
    const receipt = tierOf(csd, 1).primitives![0]!;
    receipt.params = { ...receipt.params, role: "supporting" };
    const ladder = await changedLadder(csd);
    expect(tier1ExactPrimitiveSet(ladder)).toBe(false);
    expect(primitivePinsHold(ladder)).toBe(false);
    expect(checkCommittedProgramForTier(freshProgram(), tierOf(csd, 1)).violations.map((v) => v.code)).toContain("positive-stage-on-supporting-evidence");
  });

  it("D8(d): removing the declaration changes the digest and fails the tier0 primitive floor", async () => {
    const csd = freshCsd();
    tierOf(csd, 0).primitives = [];
    const ladder = await changedLadder(csd);
    expect(tier0DeclarationSet(ladder)).toBe(false);
    expect(primitivePinsHold(ladder)).toBe(false);
  });

  it("D8(e): removing started changes the digest and wrongly grants a failed-only bundle the floor", async () => {
    const csd = freshCsd();
    tierOf(csd, 0).required = [];
    const ladder = await changedLadder(csd);
    expect(eventPinsHold(ladder)).toBe(false);
    expect(achievedTierPinsHold(ladder)).toBe(false);
    expect(achievedTierFromEventTypes(ladder, ["execution_failed"])).toBe(0);
  });
});
