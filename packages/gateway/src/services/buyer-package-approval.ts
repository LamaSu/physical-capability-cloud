/** Read-only server guard. This format is NOT the escrow's money-out BuyerApproval format. */
import { eq, schema } from "@pcc/store";
import { hashTypedData, isAddress, parseAbi, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { evidenceCommitment, VNextSettlementEscrowABI, VNextUnitState } from "@pcc/contracts/vnext";
import { getStore } from "../db.js";
import { fundingRecordStore, isWellFormedFundingRecord, sameAddress } from "./funding-record-port.js";
import { fundingPrepareRow } from "./buyer-funding-prepare.js";
import { createVNextChainReads, vnextRpcUrl, type VNextPrepareReads } from "./vnext-rpc-client.js";

export const BUYER_PACKAGE_APPROVAL_VERSION = "pcc-gateway/buyer-package-approval/1";
export type BuyerPackageApprovalReads = VNextPrepareReads;
export interface BuyerPackageFundedUnit {
  chainId: number;
  escrow: Address;
  settlementUnitId: Hex;
  jobIdHash: Hex;
  termsHash: Hex;
  fundingBlockNumber: bigint;
}

/** Versioned server check payload, deliberately distinct from contract BuyerApproval. */
interface ServerBuyerPackageApprovalV1 {
  version: string;
  escrow: Address;
  settlementUnitId: Hex;
  payer: Address;
  jobIdHash: Hex;
  termsHash: Hex;
  packageDigest: Hex;
  approvalNonce: bigint;
  expiry: bigint;
}

export function buyerPackageApprovalTypedData(approval: ServerBuyerPackageApprovalV1, chainId: number) {
  return {
    domain: { name: "PCC Gateway Buyer Package Check", version: "1", chainId },
    primaryType: "ServerBuyerPackageApprovalV1" as const,
    types: { ServerBuyerPackageApprovalV1: [
      { name: "version", type: "string" },
      { name: "escrow", type: "address" },
      { name: "settlementUnitId", type: "bytes32" },
      { name: "payer", type: "address" },
      { name: "jobIdHash", type: "bytes32" },
      { name: "termsHash", type: "bytes32" },
      { name: "packageDigest", type: "bytes32" },
      { name: "approvalNonce", type: "uint256" },
      { name: "expiry", type: "uint256" },
    ] } as const,
    message: {
      version: approval.version, escrow: approval.escrow, settlementUnitId: approval.settlementUnitId,
      payer: approval.payer, jobIdHash: approval.jobIdHash, termsHash: approval.termsHash,
      packageDigest: approval.packageDigest, approvalNonce: approval.approvalNonce, expiry: approval.expiry,
    },
  };
}

type RefusalCode = "approval_malformed" | "approval_names_no_package" | "unit_mismatch" | "agreement_mismatch"
  | "approver_not_payer" | "approval_expired" | "approval_replayed" | "no_commitment_yet" | "package_mismatch"
  | "approval_check_unavailable" | "unit_not_funded" | "unit_not_tier_zero" | "unit_ambiguous"
  | "unit_refunded" | "unit_not_active" | "approval_too_late";
type ApprovalAnswer = {
  status: number;
  body: { error: RefusalCode; message: string } | {
    status: "buyer_approved_package"; settlementUnitId: Hex; packageDigest: Hex; escrowApprovalStillRequired: true; message: string;
  };
};
const messages: Record<RefusalCode, string> = {
  approval_malformed: "The package approval is malformed.",
  approval_names_no_package: "The approval must name an evidence package using the server package approval format.",
  unit_mismatch: "The approval does not name this scope's funded unit as of the last finalized block.",
  agreement_mismatch: "The approval does not match the funded unit's agreement as of the last finalized block.",
  approver_not_payer: "The approval must come from the escrow's payer as of the last finalized block.",
  approval_expired: "The approval has expired.",
  approval_replayed: "The unit already has a release allocated as of the last finalized block, or the approval nonce is not zero.",
  no_commitment_yet: "As of the last finalized block, no evidence package is committed for this unit.",
  package_mismatch: "The approved evidence package differs from the operator's commitment as of the last finalized block.",
  approval_check_unavailable: "The finalized package approval check is unavailable.",
  unit_not_funded: "The scope has no funded unit as of the last finalized block.",
  unit_not_tier_zero: "The funded unit is not tier zero as of the last finalized block.",
  unit_ambiguous: "The scope must have exactly one funded unit as of the last finalized block.",
  unit_refunded: "The unit has a refund allocated as of the last finalized block.",
  unit_not_active: "The unit is not active as of the last finalized block.",
  approval_too_late: "The unit's reclaim deadline read as of the last finalized block has been reached.",
};
const refuse = (error: RefusalCode): ApprovalAnswer => ({
  status: error === "approval_check_unavailable" ? 503 : error === "approval_malformed" || error === "approval_names_no_package" ? 400 : 409,
  body: { error, message: messages[error] },
});
const bytes32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const address = (v: unknown): v is Address => typeof v === "string" && isAddress(v, { strict: true });
const uint = (v: unknown): bigint => {
  // Decimal strings avoid JSON number rounding. No coercion of caller-supplied objects.
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(v) || BigInt(v) >= 1n << 256n) throw new Error("malformed");
  return BigInt(v);
};
const lowerHex = (v: string): Hex => v.toLowerCase() as Hex;
const legacyUintFields = ["chainId", "contractVersion", "g", "f", "n"];
const legacyHashFields = ["feeScheduleHash", "payoutConfigHash"];
const keys = new Set(["version", "escrow", "settlementUnitId", "payer", "jobIdHash", "termsHash", "packageDigest", "approvalNonce", "expiry", "signature",
  ...legacyUintFields, ...legacyHashFields, "decision"]);

function parse(input: unknown): { approval: ServerBuyerPackageApprovalV1; signature?: Hex } | RefusalCode {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return "approval_malformed";
    // Inspect descriptors before values: malformed input must never execute caller accessors.
    const descriptors = Object.getOwnPropertyDescriptors(input);
    if (Reflect.ownKeys(descriptors).some(k => typeof k !== "string" || !keys.has(k))
      || Object.values(descriptors).some(d => !Object.hasOwn(d, "value"))) return "approval_malformed";
    if ([...legacyUintFields, ...legacyHashFields, "decision"].some(k => descriptors[k])) return "approval_names_no_package";
    const value = (key: string): unknown => descriptors[key]?.value;
    if (!address(value("escrow")) || !address(value("payer"))
      || !["settlementUnitId", "jobIdHash", "termsHash"].every(k => bytes32(value(k)))) return "approval_malformed";
    const approvalNonce = uint(value("approvalNonce")), expiry = uint(value("expiry"));
    const signature = value("signature");
    if (signature !== undefined && (typeof signature !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(signature) || signature.length > 16386)) return "approval_malformed";
    const packageDigest = value("packageDigest");
    if (packageDigest !== undefined && packageDigest !== null && !bytes32(packageDigest)) return "approval_malformed";
    if (packageDigest === undefined || packageDigest === null) return "approval_names_no_package";
    if (value("version") !== BUYER_PACKAGE_APPROVAL_VERSION) return "approval_malformed";
    return { approval: {
      version: BUYER_PACKAGE_APPROVAL_VERSION, escrow: lowerHex(value("escrow") as string), payer: lowerHex(value("payer") as string),
      settlementUnitId: lowerHex(value("settlementUnitId") as string), jobIdHash: lowerHex(value("jobIdHash") as string),
      termsHash: lowerHex(value("termsHash") as string), packageDigest: lowerHex(packageDigest as string), approvalNonce, expiry,
    }, signature: signature as Hex | undefined };
  } catch { return "approval_malformed"; }
}

export type BuyerPackageFundedUnitResult = { ok: true; unit: BuyerPackageFundedUnit }
  | { ok: false; reason: "unit_not_funded" | "unit_not_tier_zero" | "unit_ambiguous" | "approval_check_unavailable" };

/** Resolve only an unambiguous tier-zero unit from the scope's frozen prepare and finalized funding proof. */
export function buyerPackageFundedUnitForScope(scopeId: string): BuyerPackageFundedUnitResult {
  try {
    const db = getStore().db;
    const funding = fundingRecordStore()?.findByScope(db, scopeId);
    if (!funding || funding.scopeId !== scopeId || !isWellFormedFundingRecord(funding)) return { ok: false, reason: "unit_not_funded" };
    const scope = db.select().from(schema.executionScopes).where(eq(schema.executionScopes.id, scopeId)).get();
    const p = fundingPrepareRow(scopeId);
    if (!scope || !p || p.chainId !== funding.chainId || !sameAddress(p.escrow, funding.escrowAddress)
      || p.jobId !== scope.jobId || !sameAddress(scope.createdBy, funding.buyer)
      || !sameAddress(p.payer, funding.buyer) || (p.state !== "served" && p.state !== "expired")) return { ok: false, reason: "unit_not_funded" };
    const ids: unknown = JSON.parse(p.unitIds), configs: unknown = JSON.parse(p.configs);
    if (!Array.isArray(ids) || ids.length !== 1 || !Array.isArray(configs) || configs.length !== 1) return { ok: false, reason: "unit_ambiguous" };
    // Compare the frozen tiers exactly: a value converted to zero is not tier zero.
    if (configs[0]?.requiredTier !== 0 || configs[0]?.requestedTier !== 0) return { ok: false, reason: "unit_not_tier_zero" };
    if (!bytes32(ids[0]) || !bytes32(p.jobIdHash) || !bytes32(p.termsHash)) return { ok: false, reason: "unit_not_funded" };
    return { ok: true, unit: { chainId: funding.chainId, escrow: funding.escrowAddress as Address, settlementUnitId: ids[0],
      jobIdHash: p.jobIdHash, termsHash: p.termsHash, fundingBlockNumber: BigInt(funding.fundingBlockNumber) } };
  } catch { return { ok: false, reason: "approval_check_unavailable" }; }
}

// The shared escrow ABI currently omits this existing view; no contract/ABI artifact is changed.
const escrowReadAbi = [...VNextSettlementEscrowABI, ...parseAbi(["function evidenceBundleHashOf(bytes32 unitId) view returns (bytes32)"])];
const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

export async function checkBuyerPackageApproval(input: unknown, caller: {
  admin?: boolean; provenWallet?: string | null; provenWalletVia?: string | null; provenWalletCarrier?: string | null;
}, deps: {
  fundedUnit: () => BuyerPackageFundedUnitResult;
  reads?: BuyerPackageApprovalReads;
  now?: () => bigint;
}): Promise<ApprovalAnswer> {
  const parsed = parse(input);
  if (typeof parsed === "string") return refuse(parsed);
  const { approval: a, signature } = parsed;
  try {
    const funded = deps.fundedUnit();
    if (!funded.ok) return refuse(funded.reason);
    const { unit } = funded;
    if (lowerHex(unit.settlementUnitId) !== a.settlementUnitId) return refuse("unit_mismatch");
    if (!sameAddress(unit.escrow, a.escrow) || lowerHex(unit.jobIdHash) !== a.jobIdHash || lowerHex(unit.termsHash) !== a.termsHash) return refuse("agreement_mismatch");
    const url = deps.reads ? null : vnextRpcUrl();
    const reads = deps.reads ?? (url ? createVNextChainReads(url) : null);
    if (!reads || await reads.chainId() !== unit.chainId) return refuse("approval_check_unavailable");
    const b = await reads.finalizedBlock();
    if (typeof b.number !== "bigint" || b.number < unit.fundingBlockNumber || !bytes32(b.hash) || typeof b.timestamp !== "bigint") return refuse("approval_check_unavailable");
    const now = (deps.now ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
    if (typeof now !== "bigint") return refuse("approval_check_unavailable");
    const effectiveNow = now > b.timestamp ? now : b.timestamp;
    const call = (name: string, args: readonly unknown[] = []) => reads.call(a.escrow, escrowReadAbi, name, args, b.hash);
    if (lowerHex(await call("jobIdHash") as string) !== a.jobIdHash || lowerHex(await call("termsHash") as string) !== a.termsHash) return refuse("agreement_mismatch");
    const payer = await call("payer");
    if (!sameAddress(payer, a.payer)) return refuse("approver_not_payer");
    if (signature === undefined) {
      if (caller.admin || !sameAddress(caller.provenWallet, payer) || caller.provenWalletVia !== "siwe-session"
        || (caller.provenWalletCarrier !== "key" && caller.provenWalletCarrier !== "bearer-session")) return refuse("approver_not_payer");
    } else {
      const typedData = buyerPackageApprovalTypedData(a, unit.chainId);
      const code = await reads.code(a.payer, b.hash);
      if (code !== "0x") {
        try {
          if (await reads.call(a.payer, erc1271Abi, "isValidSignature", [hashTypedData(typedData), signature], b.hash) !== "0x1626ba7e") return refuse("approver_not_payer");
        } catch { return refuse("approver_not_payer"); }
      } else {
        try {
          if (!sameAddress(await recoverTypedDataAddress({ ...typedData, signature }), payer)) return refuse("approver_not_payer");
        } catch { return refuse("approver_not_payer"); }
      }
    }
    if (a.expiry < effectiveNow) return refuse("approval_expired");
    const state = await call("unitState", [a.settlementUnitId]);
    if (state === VNextUnitState.RELEASE_ALLOCATED || state === VNextUnitState.SETTLED_RELEASED) return refuse("approval_replayed");
    if (state === VNextUnitState.REFUND_ALLOCATED || state === VNextUnitState.SETTLED_REFUNDED) return refuse("unit_refunded");
    if (state !== VNextUnitState.FUNDED_ACTIVE) return refuse("unit_not_active");
    // approveByBuyer consumes the nonce and leaves FUNDED_ACTIVE in the same call.
    // Therefore a FUNDED_ACTIVE unit's next approval nonce is always zero; no log read is needed.
    if (a.approvalNonce !== 0n) return refuse("approval_replayed");
    const terms = await call("unitTerms", [a.settlementUnitId]) as readonly unknown[];
    if (!Array.isArray(terms) || terms.length !== 7 || typeof terms[6] !== "boolean"
      || typeof terms[3] !== "bigint" || terms[3] < 0n
      || typeof terms[2] !== "number" || !Number.isInteger(terms[2]) || terms[2] < 0 || terms[2] > 255
      || typeof terms[5] !== "number" || !Number.isInteger(terms[5]) || terms[5] < 0 || terms[5] > 65535) return refuse("approval_check_unavailable");
    if (terms[2] !== 0) return refuse("unit_not_tier_zero");
    if (effectiveNow >= terms[3]) return refuse("approval_too_late");
    if (!terms[6]) return refuse("no_commitment_yet");
    const commitment = evidenceCommitment({ chainId: BigInt(unit.chainId), escrow: a.escrow, settlementUnitId: a.settlementUnitId,
      compositionSchemaVersion: terms[5], packageDigest: a.packageDigest });
    const committed = await call("evidenceBundleHashOf", [a.settlementUnitId]);
    if (!bytes32(committed)) return refuse("approval_check_unavailable");
    if (lowerHex(committed) !== commitment) return refuse("package_mismatch");
    // Recheck canonicality before accepting the hash-pinned finalized snapshot.
    if ((await reads.blockByNumber(b.number)).hash !== b.hash || await reads.chainId() !== unit.chainId) return refuse("approval_check_unavailable");
    return { status: 200, body: { status: "buyer_approved_package", settlementUnitId: a.settlementUnitId, packageDigest: a.packageDigest,
      escrowApprovalStillRequired: true,
      message: "The buyer approved this evidence package. This does not verify the work and no payment was made; the buyer must still approve the unit on the escrow, or it refunds at its deadline." } };
  } catch { return refuse("approval_check_unavailable"); }
}
