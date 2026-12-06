/**
 * Evidence-primitive vocabulary (evidence-vocabulary v1).
 *
 * - primitives.ts        — the 16 v1 primitive defs + manifest hash + lookups.
 * - eligibility.ts       — the tier-eligibility lint (spec §5), report-only.
 * - verifier-interface.ts — the oracle-side PrimitiveVerifier contract (§5.4).
 * - verifiers/           — shared, extracted verifier predicates (drift/envelope
 *                          + log-chain) consumed by BOTH the gateway compliance
 *                          facade and the oracle settlement lane.
 *
 * - emitter-manifest.ts  — the SUPPLY-side declaration (which primitives an
 *                          adapter/device/process EMITS) + the manifest→CSD
 *                          evidence bridge.
 * - adapter-manifests.ts — default emitter manifests per adapter type + role.
 *
 * See ai/research/pcc-evidence-vocabulary-v1.md (v1),
 * ai/research/pcc-evidence-vocab-sensor-machinelog.md (v1.5-industrial), and
 * ai/research/pcc-evidence-onboarding-pattern.md (supply-side onboarding) for
 * the full design.
 */
export * from "./primitives.js";
// isFabricated / bundleHasFabricatedEvents — the ONE canonical fabricated-evidence
// predicate, read by every detector site (ALCOA, settlement, tier gate, oracle).
export * from "./is-fabricated.js";
// kernelPullCaptureIssue / KERNEL_PULL_CAPTURE_TYPES — the closed LO-SE-1 contract a
// camera event must meet to count toward an assurance tier (astra pack 155 HIGH 1).
export * from "./kernel-pull-capture.js";
// signingPreimage / sessionKeyDelegationPreimage — the ONE LO-EV-1 signing byte
// contract every Ed25519 producer and consumer of evidence builds its message from.
export * from "./signing-preimage.js";
// The exact input bytes' SHA-256 ↔ funded subject-block recipeRef bridge
// (#8812/#8815), read only from authenticated subjects.
export * from "./input-commitment.js";
// verifyEvidenceSubjectBinding — LO-EV-9: a signed bundle digest must open to
// events that commit the job, the accepting kernel and (when known) the output.
export * from "./subject-binding.js";
// evidenceLevelOfBundles / evidenceLevelsOfEvents / deriveContradictions /
// inspectionVerdict — submitted / device_reported / inspected_output, the one
// classification of how strongly evidence shows the work was done (must-close 5).
// Takes authenticated bundles of ONE settlement unit and judges independence
// between authenticated trust domains, never declared device ids.
// evidenceLevelsOfEvents is the per-event level (bundle index, event index,
// level); evidenceLevelOfBundles is the maximum over it.
export * from "./evidence-level.js";
// Committed programs per (CSD, tier) + the pre-funding gate: non-zero assurance
// binds the exact program for its tier, and the program must release on what
// the tier promises (must-close 6).
// An explicit list, not `export *`: `assertAcceptedProgramForTierWith` (the
// test-only form that takes a registry and a primitive index) and its options
// type must stay off the package's public surface, and `export *` would
// re-export them. committed-program.test.ts asserts that every other export of
// the module is re-exported here, so a new public export cannot be forgotten.
export {
  COMMITTED_PROGRAM_REGISTRY,
  COMMITTED_STAGE_PREDICATES,
  DOCUMENT_PRINT_LEG_PROGRAM,
  DOCUMENT_PRINT_LEG_PROGRAM_HASH,
  INDEPENDENT_PROVENANCE,
  PRINT_AND_MAIL_HONEST_ASYMMETRY_PROGRAM,
  PRINT_AND_MAIL_HONEST_ASYMMETRY_PROGRAM_HASH,
  PRINT_AND_MAIL_INDEPENDENCE_PROGRAM,
  PRINT_AND_MAIL_INDEPENDENCE_PROGRAM_HASH,
  REGISTRY_BACKED_PRIMITIVES,
  assertAcceptedProgramForTier,
  checkCommittedProgramForTier,
  computeCommittedProgramHash,
  requiredRegistryPins,
  resolveAcceptedProgram,
  tierNumber,
} from "./committed-program.js";
export type {
  AcceptedProgramGateInput,
  AcceptedProgramGateResult,
  CommittedProgram,
  CommittedProgramEntry,
  CommittedStage,
  CommittedStagePredicate,
  RequiredRegistryPin,
  ResolvedProgram,
  TierAssuranceCheck,
  TierAssuranceViolation,
} from "./committed-program.js";
// Verified registry logs; signer and vocabulary overrides remain test-only.
export {
  REGISTRY_SCHEMA,
  REGISTRY_ENTRY_KINDS,
  REGISTRY_ENVIRONMENTS,
  REGISTRY_SIGNERS,
  ADMISSION_THRESHOLD,
  REVOCATION_THRESHOLD,
  REGISTRY_ERROR_CODES,
  computeRegistryEntryId,
  registryGenesis,
  verifyRegistryLog,
  checkRegistryConformance,
  resolveRegistryProgram,
} from "./verification-registry.js";
export type {
  RegistryEnvironment,
  RegistryEntryKind,
  RegistryErrorCode,
  RegistryEntryId,
  RegistryEntry,
  RegistryEntryInput,
  RegistryScope,
  RegistryRecord,
  SignedRegistryRecord,
  RegistryGenesis,
  VerifiedRegistry,
  RegistryLogInput,
  RegistryCheck,
  RegistryVerifyResult,
  RegistryResolveResult,
} from "./verification-registry.js";
export * from "./delegation-rules.js";
export * from "./eligibility.js";
export * from "./measurement-profile.js";
// Principal ids for FinalMilestonePackageV2: operator = CAIP-10 (D1 signer),
// device = ed25519:0x<key> (D2 signer, registry-held, never a compromised key).
export * from "./principal-id.js";
// compileTierLadder — a CSD's own per-tier event requirements, the ladder the
// oracle's /settle tier recompute reads (N19/N33).
export * from "./tier-ladder.js";
export * from "./verifier-interface.js";
export * from "./verifiers/index.js";
export * from "./emitter-manifest.js";
export * from "./adapter-manifests.js";
// acceptedPolicyDigest — the PUBLIC producer the V-next escrow's CREATE2 policy salt needs
// (composition's accept route #391, escrow's encoder #367); byte-exact with the #270 mirror.
export {
  AcceptedPolicyDigestInputError, SUBJECT_DOMAIN, POLICY_DOMAIN, PLANUNIT_DOMAIN, TERMS_DOMAIN, POLICY_VERSION,
  computeMilestonesRoot, computeTermsHash, computeSubjectBlockHash, computeAuthorizedTuplesRoot,
  canonicalAuthorizedTuples, computeBindingsRoot, computeAcceptedPolicyDigest, computePlanUnitKey,
} from "./accepted-policy.js";
export type {
  Bytes32Hex, AddressHex, UintInput, CanonicalMilestoneTermsV1, CanonicalJobTermsV1,
  SubjectBlockFields, SubjectBinding, AcceptedPolicyDigestInputs,
} from "./accepted-policy.js";
