/**
 * `@pcc/contracts/vnext`: the canonical V-next settlement compiler and its frozen ABI.
 * Byte contract: `docs/VNEXT_SETTLEMENT_ABI.md`.
 */
export {
  VNEXT,
  ClaimClass,
  VNextUnitState,
  VNextCompileError,
  computeFee,
  buildUnitConfig,
  compileVNextPolicy,
  checkAcceptance,
  encodeUnitConfigs,
  prePolicyRoot,
  policySalt,
  cloneInitCodeHash,
  predictEscrow,
  settlementUnitId,
  unitsRoot,
  jobPolicyHash,
  domainSeparator,
  acceptanceDigest,
  jobPolicyTypedData,
  policyKey,
  feeScheduleHash,
  payoutConfigHash,
  claimId,
  evidenceCommitment,
  jobIdHashOf,
} from "./compiler.js";
export type {
  ClaimClassValue,
  VNextUnitStateValue,
  PayoutEntry,
  UnitConfig,
  UnitSpec,
  PolicyIdentity,
  PolicyAcceptance,
  VNextCompileInput,
  CompiledUnit,
  CompiledVNextPolicy,
  JobPolicyTypedData,
  JobPolicyFields,
  VNextCompileErrorCode,
} from "./compiler.js";
export {
  VNextSettlementEscrowABI,
  VNextSettlementEscrowFactoryABI,
  VNextFinalizedReason,
  VNextEscalationRole,
  encodeFundCalldata,
} from "./abi.js";
export { VNEXT_GOLDEN } from "./golden.js";
export { preflightVNextFunding, describeRevert } from "./preflight.js";
export type { PreflightCheck, VNextFundingPreflight } from "./preflight.js";
export { readUnitConfigs } from "./read.js";
export type { ReadUnitConfigsCheck, ReadUnitConfigsResult } from "./read.js";
export { VNextOperatorBondVaultABI, vnextBondId, resolveVNextBondExpectations, checkVNextBond } from "./bond.js";
export type { VNextBondCovered, VNextBondExpectation, VNextBondTerms, VNextBondResolution, VNextBondRead } from "./bond.js";
export { preflightVNextPlanJobFunding } from "./plan-funding.js";
export type { VNextPlanJobFundingInput, VNextPlanJobFunding } from "./plan-funding.js";
