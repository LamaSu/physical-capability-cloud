import { describe, expect, it, vi } from "vitest";
import { custom, decodeFunctionData, encodeFunctionResult, hashTypedData, parseAbi, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { evidenceCommitment, VNEXT, VNextSettlementEscrowABI } from "@pcc/contracts/vnext";
import {
  BUYER_PACKAGE_APPROVAL_VERSION,
  buyerPackageApprovalTypedData,
  checkBuyerPackageApproval,
  type BuyerPackageApprovalReads,
  type BuyerPackageFundedUnit,
  type BuyerPackageFundedUnitResult,
} from "../services/buyer-package-approval.js";
import { __setVNextTransportForTest, createVNextChainReads } from "../services/vnext-rpc-client.js";

// Synthetic fixtures only. Every chain operation goes through the injected read port.
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const address = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const payerAccount = privateKeyToAccount(`0x${"11".repeat(32)}`);
const otherAccount = privateKeyToAccount(`0x${"22".repeat(32)}`);
const ESCROW = address(100), SMART_PAYER = address(101);
const UNIT = hash(1), JOB = hash(2), TERMS = hash(3), PACKAGE_A = hash(4), PACKAGE_B = hash(5);
const FINALIZED = { number: 100n, hash: hash(100), timestamp: 1000n };
const FUNDED: BuyerPackageFundedUnit = {
  chainId: 84532, escrow: ESCROW, settlementUnitId: UNIT, jobIdHash: JOB, termsHash: TERMS,
  fundingBlockNumber: 10n,
};
const input = (over: Record<string, unknown> = {}) => ({
  version: BUYER_PACKAGE_APPROVAL_VERSION, escrow: ESCROW, settlementUnitId: UNIT, payer: payerAccount.address, jobIdHash: JOB,
  termsHash: TERMS, packageDigest: PACKAGE_A, approvalNonce: "0", expiry: "1001", ...over,
});

function fixture(options: { payer?: Address; packageDigest?: Hex; committed?: boolean; state?: number; schemaVersion?: number } = {}) {
  const payer = options.payer ?? payerAccount.address;
  const values: Record<string, unknown> = {
    payer, jobIdHash: JOB, termsHash: TERMS, unitState: options.state ?? 1,
    unitTerms: [0n, hash(6), 0, 9999n, hash(7), options.schemaVersion ?? 0, options.committed ?? true],
    evidenceBundleHashOf: evidenceCommitment({ chainId: 84532n, escrow: ESCROW,
      settlementUnitId: UNIT, compositionSchemaVersion: options.schemaVersion ?? 0, packageDigest: options.packageDigest ?? PACKAGE_A }),
    isValidSignature: "0x1626ba7e",
  };
  const reads: BuyerPackageApprovalReads = {
    chainId: vi.fn(async () => 84532),
    finalizedBlock: vi.fn(async () => ({ ...FINALIZED })),
    latestBlock: vi.fn(async () => ({ ...FINALIZED })),
    blockByNumber: vi.fn(async number => ({ number, hash: hash(Number(number)), timestamp: FINALIZED.timestamp })),
    code: vi.fn(async target => [ESCROW, SMART_PAYER].some(contract => contract.toLowerCase() === target.toLowerCase()) ? "0x6000" : "0x"),
    call: vi.fn(async (_target, _abi, name) => {
      if (!(name in values)) throw new Error(`unexpected read: ${name}`);
      return values[name];
    }),
    unitConfigs: vi.fn(async () => { throw new Error("package checks must not scan unit configs"); }),
    fundedLogs: vi.fn(async () => { throw new Error("package checks must not scan funding logs"); }),
  };
  const fundedUnit = vi.fn((): BuyerPackageFundedUnitResult => ({ ok: true, unit: { ...FUNDED } }));
  const now = vi.fn(() => 1000n);
  // A write would fail the test even if a future implementation tried to add one.
  const sendTransaction = vi.fn(() => { throw new Error("a server approval must never send a transaction"); });
  const writeContract = vi.fn(() => { throw new Error("a server approval must never write a contract"); });
  Object.assign(reads, { sendTransaction, writeContract });
  return { reads, values, fundedUnit, now, sendTransaction, writeContract,
    deps: { fundedUnit, reads, now }, caller: { provenWallet: payer, provenWalletVia: "siwe-session", provenWalletCarrier: "key" },
    approval: input({ payer }) };
}

async function signedApproval(over: Record<string, unknown> = {}, account = payerAccount) {
  const approval = input(over);
  const typedData = buyerPackageApprovalTypedData({ ...approval,
    approvalNonce: BigInt(approval.approvalNonce as string), expiry: BigInt(approval.expiry as string),
    version: BUYER_PACKAGE_APPROVAL_VERSION,
  }, FUNDED.chainId);
  return { ...approval, signature: await account.signTypedData(typedData) };
}

async function refuses(f: ReturnType<typeof fixture>, approval: unknown, code: string,
  caller: { admin?: boolean; provenWallet?: string | null; provenWalletVia?: string | null; provenWalletCarrier?: string | null } = f.caller) {
  const result = await checkBuyerPackageApproval(approval, caller, f.deps);
  expect(result.status).toBeGreaterThanOrEqual(400);
  expect(result.body).toMatchObject({ error: code });
  expect(f.sendTransaction).not.toHaveBeenCalled();
  expect(f.writeContract).not.toHaveBeenCalled();
  return result;
}

describe("buyer evidence package approval server check", () => {
  it("rejects malformed input without reading caller getters, funded state or chain", async () => {
    const callerGetter = vi.fn(() => { throw new Error("caller getter must not run"); });
    const caller = Object.defineProperty({}, "provenWallet", { get: callerGetter });
    const malformed = [null, [], 1, "approval", {}, input({ escrow: "bad" }),
      input({ settlementUnitId: "0x01" }), input({ packageDigest: "0x01" }),
      input({ approvalNonce: "01" }), input({ approvalNonce: "-1" }), input({ expiry: 1001 }),
      input({ expiry: (1n << 256n).toString() }), input({ signature: "not-hex" }),
      input({ packageDigest: undefined, expiry: "bad" }),
      Object.defineProperty({}, "escrow", { enumerable: true, get() { throw new Error("input getter"); } }),
    ];
    for (const approval of malformed) {
      const f = fixture();
      await refuses(f, approval, "approval_malformed", caller);
      expect(f.fundedUnit).not.toHaveBeenCalled();
      expect(f.reads.chainId).not.toHaveBeenCalled();
      expect(f.reads.finalizedBlock).not.toHaveBeenCalled();
    }
    expect(callerGetter).not.toHaveBeenCalled();
  });

  it("catches malformed input proxies before reading any caller getter", async () => {
    const f = fixture();
    const getter = vi.fn(() => { throw new Error("caller getter must not run"); });
    const caller = Object.defineProperty({}, "provenWallet", { get: getter });
    const approval = new Proxy(input(), { ownKeys() { throw new Error("malformed input proxy"); } });
    await refuses(f, approval, "approval_malformed", caller);
    expect(getter).not.toHaveBeenCalled();
    expect(f.fundedUnit).not.toHaveBeenCalled();
    expect(f.reads.chainId).not.toHaveBeenCalled();
  });

  it.each([undefined, "pcc-gateway/buyer-package-approval/2"])(
    "requires the supported server format version when a package digest is present (%s)", async version => {
      const f = fixture();
      await refuses(f, input({ version, settlementUnitId: hash(99) }), "approval_malformed");
      expect(f.fundedUnit).not.toHaveBeenCalled();
      expect(f.reads.chainId).not.toHaveBeenCalled();
    });

  it("classifies a missing package before a missing or unsupported version", async () => {
    for (const version of [undefined, "pcc-gateway/buyer-package-approval/2"]) {
      const f = fixture();
      await refuses(f, input({ version, packageDigest: undefined }), "approval_names_no_package");
      expect(f.fundedUnit).not.toHaveBeenCalled();
      expect(f.reads.chainId).not.toHaveBeenCalled();
    }
  });

  it("requires a package digest before considering unit, agreement or caller", async () => {
    const f = fixture();
    const { packageDigest: _package, ...approval } = input({ settlementUnitId: hash(99), escrow: address(99) });
    await refuses(f, approval, "approval_names_no_package", {});
    expect(f.fundedUnit).not.toHaveBeenCalled();
    expect(f.reads.chainId).not.toHaveBeenCalled();
  });

  it("refuses the escrow's existing BuyerApproval format even if given a package digest", async () => {
    const f = fixture();
    await refuses(f, input({ version: "unsupported", chainId: "84532", contractVersion: "1", g: "100", f: "0", n: "100",
      feeScheduleHash: hash(8), payoutConfigHash: hash(9), decision: 1 }), "approval_names_no_package");
    expect(f.reads.chainId).not.toHaveBeenCalled();
  });

  it.each([{ chainId: 84532 }, { decision: "legacy" }])(
    "classifies a legacy field before its contents or an unsupported version (%j)", async legacy => {
      const f = fixture();
      await refuses(f, input({ ...legacy, version: "unsupported" }), "approval_names_no_package");
      expect(f.fundedUnit).not.toHaveBeenCalled();
      expect(f.reads.chainId).not.toHaveBeenCalled();
    });

  it("checks this scope's funded unit before its agreement or caller", async () => {
    const f = fixture();
    await refuses(f, input({ settlementUnitId: hash(99), escrow: address(99), expiry: "0" }), "unit_mismatch", {});
    expect(f.reads.finalizedBlock).not.toHaveBeenCalled();
  });

  it.each(["unit_not_funded", "unit_not_tier_zero", "unit_ambiguous"] as const)(
    "preserves the funded-unit refusal reason %s before checking the approval unit", async reason => {
      const f = fixture();
      f.fundedUnit.mockReturnValue({ ok: false, reason });
      const result = await refuses(f, input({ settlementUnitId: hash(99) }), reason, {});
      expect(result.status).toBe(409);
      expect(f.reads.chainId).not.toHaveBeenCalled();
    });

  it("returns unavailable when the funded-unit lookup reports a store error", async () => {
    const f = fixture();
    f.fundedUnit.mockReturnValue({ ok: false, reason: "approval_check_unavailable" });
    const result = await refuses(f, f.approval, "approval_check_unavailable");
    expect(result.status).toBe(503);
    expect(f.reads.chainId).not.toHaveBeenCalled();
  });

  it("returns unavailable when the funded-unit lookup throws", async () => {
    const f = fixture();
    f.fundedUnit.mockImplementation(() => { throw new Error("private store failure"); });
    const result = await refuses(f, f.approval, "approval_check_unavailable");
    expect(result.status).toBe(503);
    expect(JSON.stringify(result)).not.toContain("private store failure");
    expect(f.reads.chainId).not.toHaveBeenCalled();
  });

  it.each(["escrow", "jobIdHash", "termsHash"])("binds %s to the funded agreement before authenticating", async field => {
    const f = fixture();
    await refuses(f, input({ [field]: field === "escrow" ? address(99) : hash(99), expiry: "0" }), "agreement_mismatch", {});
    expect(f.reads.finalizedBlock).not.toHaveBeenCalled();
  });

  it.each(["jobIdHash", "termsHash"])("checks the finalized escrow's %s as well as the scope", async field => {
    const f = fixture(); f.values[field] = hash(99);
    await refuses(f, f.approval, "agreement_mismatch");
  });

  it("requires the direct caller's proven wallet and declared payer to equal payer()", async () => {
    for (const caller of [{}, { provenWallet: null }, { provenWallet: otherAccount.address }]) {
      const f = fixture();
      await refuses(f, input({ expiry: "0" }), "approver_not_payer", caller);
    }
    const f = fixture();
    await refuses(f, input({ payer: otherAccount.address }), "approver_not_payer");
    const changedPayer = fixture(); changedPayer.values.payer = otherAccount.address;
    await refuses(changedPayer, changedPayer.approval, "approver_not_payer");
  });

  it.each([
    { provenWalletVia: "self-link:agent", provenWalletCarrier: "key" },
    { provenWalletVia: "siwe-session", provenWalletCarrier: "cookie-session" },
    { provenWalletVia: "siwe-session", provenWalletCarrier: "cookie" },
    { provenWalletVia: "siwe-session", provenWalletCarrier: undefined },
    { provenWalletVia: undefined, provenWalletCarrier: "key" },
    { provenWalletVia: "siwe-session", provenWalletCarrier: "key", admin: true },
  ])("rejects untrusted direct-payer authority %j", async authority => {
    const f = fixture();
    await refuses(f, f.approval, "approver_not_payer", { ...f.caller, ...authority });
  });

  it.each(["key", "bearer-session"])("accepts a direct SIWE payer using the %s carrier", async carrier => {
    const f = fixture();
    const result = await checkBuyerPackageApproval(f.approval, { ...f.caller, provenWalletCarrier: carrier }, f.deps);
    expect(result.status).toBe(200);
    expect(f.sendTransaction).not.toHaveBeenCalled();
    expect(f.writeContract).not.toHaveBeenCalled();
  });

  it("requires the recovered EOA signer to be the escrow payer", async () => {
    const f = fixture();
    await refuses(f, await signedApproval({}, otherAccount), "approver_not_payer", {});
    expect(vi.mocked(f.reads.call).mock.calls.some(call => call[2] === "isValidSignature")).toBe(false);
    await refuses(f, input({ signature: "0x1234" }), "approver_not_payer", {});
  });

  it("requires ERC-1271's magic value for a smart-wallet payer", async () => {
    const f = fixture({ payer: SMART_PAYER }); f.values.isValidSignature = "0xffffffff";
    await refuses(f, { ...f.approval, signature: "0x1234" }, "approver_not_payer", {});
    const call = vi.mocked(f.reads.call).mock.calls.find(call => call[2] === "isValidSignature");
    expect(call?.[0]).toBe(SMART_PAYER);
    expect(call?.[4]).toBe(FINALIZED.hash);
  });

  it("checks expiry against the finalized timestamp before replay and commitment", async () => {
    const f = fixture({ state: 2, committed: false, packageDigest: PACKAGE_B });
    await refuses(f, input({ expiry: "999" }), "approval_expired");
  });

  it.each([{ now: 1900n, status: 409 }, { now: 1000n, status: 200 }])(
    "compares expiry 1001 with gateway time $now and finalized timestamp 1000", async ({ now, status }) => {
      const f = fixture();
      f.now.mockReturnValue(now);
      const result = await checkBuyerPackageApproval(f.approval, f.caller, f.deps);
      expect(result.status).toBe(status);
      if (status === 409) expect(result.body).toMatchObject({ error: "approval_expired" });
      for (const call of vi.mocked(f.reads.call).mock.calls) expect(call[4]).toBe(FINALIZED.hash);
      expect(f.sendTransaction).not.toHaveBeenCalled();
      expect(f.writeContract).not.toHaveBeenCalled();
    });

  it("uses the finalized timestamp when it is ahead of the gateway clock", async () => {
    const f = fixture();
    f.now.mockReturnValue(900n);
    await refuses(f, input({ expiry: "999" }), "approval_expired");
  });

  it("uses the wall clock by default when no injected clock is supplied", async () => {
    const f = fixture();
    const spy = vi.spyOn(Date, "now").mockReturnValue(1_900_000);
    try {
      const { now: _clock, ...deps } = f.deps;
      const result = await checkBuyerPackageApproval(f.approval, f.caller, deps);
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ error: "approval_expired" });
    } finally { spy.mockRestore(); }
  });

  it.each([9999n, 10000n])("refuses an active unit at or after reclaim time (%s) before comparing commitments", async now => {
    const f = fixture({ committed: false, packageDigest: PACKAGE_B });
    f.now.mockReturnValue(now);
    const result = await refuses(f, input({ expiry: "20000" }), "approval_too_late");
    expect(result.status).toBe(409);
    expect(vi.mocked(f.reads.call).mock.calls.some(call => call[2] === "evidenceBundleHashOf")).toBe(false);
  });

  it("allows expiry exactly at the finalized timestamp", async () => {
    const f = fixture();
    expect((await checkBuyerPackageApproval(input({ expiry: "1000" }), f.caller, f.deps)).status).toBe(200);
  });

  it.each([
    { state: 7, reason: "unit_refunded" },
    { state: 9, reason: "unit_refunded" },
    { state: 6, reason: "approval_replayed" },
    { state: 8, reason: "approval_replayed" },
    { state: 0, reason: "unit_not_active" },
    { state: 2, reason: "unit_not_active" },
  ])("classifies finalized unit state $state as $reason before testing commitment", async ({ state, reason }) => {
    const f = fixture({ state, committed: false });
    const result = await refuses(f, f.approval, reason);
    expect(result.status).toBe(409);
    expect(result.body.message).toContain("as of the last finalized block");
    expect(vi.mocked(f.reads.call).mock.calls.some(call => call[2] === "evidenceBundleHashOf")).toBe(false);
  });

  it("requires nonce zero on a FUNDED_ACTIVE unit", async () => {
    const f = fixture({ committed: false });
    await refuses(f, input({ approvalNonce: "1" }), "approval_replayed");
  });

  it("refuses on-chain requestedTier 1 even when the package matches before comparing the commitment", async () => {
    const f = fixture();
    (f.values.unitTerms as unknown[])[2] = 1;
    await refuses(f, f.approval, "unit_not_tier_zero");
    expect(f.reads.call).toHaveBeenCalledWith(ESCROW, expect.any(Array), "unitTerms", [UNIT], FINALIZED.hash);
    expect(vi.mocked(f.reads.call).mock.calls.some(call => call[2] === "evidenceBundleHashOf")).toBe(false);
  });

  it("returns unavailable for a malformed on-chain requested tier before comparing the commitment", async () => {
    for (const tier of [-1, 256, 0.5, NaN, Infinity, "0", 0n, null, undefined]) {
      const f = fixture();
      (f.values.unitTerms as unknown[])[2] = tier;
      const result = await refuses(f, f.approval, "approval_check_unavailable");
      expect(result.status).toBe(503);
      expect(f.reads.call).toHaveBeenCalledWith(ESCROW, expect.any(Array), "unitTerms", [UNIT], FINALIZED.hash);
      expect(vi.mocked(f.reads.call).mock.calls.some(call => call[2] === "evidenceBundleHashOf")).toBe(false);
    }
  });

  it("requires evidenceCommitted even if a matching hash is returned", async () => {
    const f = fixture({ committed: false, packageDigest: PACKAGE_B });
    const result = await refuses(f, f.approval, "no_commitment_yet");
    expect(result.body.message).toBe("As of the last finalized block, no evidence package is committed for this unit.");
    expect(vi.mocked(f.reads.call).mock.calls.some(call => call[2] === "evidenceBundleHashOf")).toBe(false);
  });

  it("rejects package A approved directly when package B is committed for the same unit", async () => {
    const f = fixture({ packageDigest: PACKAGE_B });
    await refuses(f, f.approval, "package_mismatch");
  });

  it("rejects package A approved by EOA signature when package B is committed for the same unit", async () => {
    const f = fixture({ packageDigest: PACKAGE_B });
    await refuses(f, await signedApproval(), "package_mismatch", {});
  });

  it("rejects package A approved by ERC-1271 signature when package B is committed for the same unit", async () => {
    const f = fixture({ payer: SMART_PAYER, packageDigest: PACKAGE_B });
    const approval = { ...f.approval, signature: "0x1234" };
    await refuses(f, approval, "package_mismatch", {});
    const call = vi.mocked(f.reads.call).mock.calls.find(call => call[2] === "isValidSignature");
    const typedData = buyerPackageApprovalTypedData({ ...f.approval, approvalNonce: 0n, expiry: 1001n,
      version: BUYER_PACKAGE_APPROVAL_VERSION }, FUNDED.chainId);
    expect(call?.[3]).toEqual([hashTypedData(typedData), approval.signature]);
    expect(call?.[4]).toBe(FINALIZED.hash);
  });

  it("uses the committed unit's composition schema version in the package commitment", async () => {
    const f = fixture({ schemaVersion: 7 });
    expect((await checkBuyerPackageApproval(f.approval, f.caller, f.deps)).status).toBe(200);
  });

  it("accepts matching approval repeatedly with equal answers and no state change or writes", async () => {
    const f = fixture();
    const before = structuredClone(f.values);
    const first = await checkBuyerPackageApproval(f.approval, f.caller, f.deps);
    const second = await checkBuyerPackageApproval(f.approval, f.caller, f.deps);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: "buyer_approved_package", settlementUnitId: UNIT,
      packageDigest: PACKAGE_A, escrowApprovalStillRequired: true });
    expect(first.body.message).toBe("The buyer approved this evidence package. This does not verify the work and no payment was made; the buyer must still approve the unit on the escrow, or it refunds at its deadline.");
    expect(first.body.message).not.toMatch(/work (?:was|is|has been) verified/i);
    expect(second).toEqual(first);
    expect(f.values).toEqual(before);
    expect(f.reads.fundedLogs).not.toHaveBeenCalled();
    expect(f.reads.unitConfigs).not.toHaveBeenCalled();
    expect(f.reads.latestBlock).not.toHaveBeenCalled();
    expect(f.sendTransaction).not.toHaveBeenCalled();
    expect(f.writeContract).not.toHaveBeenCalled();
    for (const call of vi.mocked(f.reads.call).mock.calls) expect(call[4]).toBe(FINALIZED.hash);
    for (const call of vi.mocked(f.reads.code).mock.calls) expect(call[1]).toBe(FINALIZED.hash);
    expect(f.reads.finalizedBlock).toHaveBeenCalledTimes(2);
  });

  it("accepts a matching EOA approval without requiring a direct caller wallet", async () => {
    const f = fixture();
    expect((await checkBuyerPackageApproval(await signedApproval(), {}, f.deps)).body)
      .toMatchObject({ status: "buyer_approved_package", settlementUnitId: UNIT, packageDigest: PACKAGE_A });
  });

  it("accepts a matching smart-wallet approval through a hash-pinned ERC-1271 read", async () => {
    const f = fixture({ payer: SMART_PAYER });
    expect((await checkBuyerPackageApproval({ ...f.approval, signature: "0x1234" }, {}, f.deps)).body)
      .toMatchObject({ status: "buyer_approved_package", settlementUnitId: UNIT, packageDigest: PACKAGE_A });
    expect(vi.mocked(f.reads.call).mock.calls.some(call => call[0] === SMART_PAYER && call[2] === "isValidSignature" && call[4] === FINALIZED.hash)).toBe(true);
  });

  it.each(["chainId", "finalizedBlock", "call", "code", "blockByNumber"] as const)(
    "returns a stable unavailable answer when the %s read throws", async method => {
      const f = fixture();
      vi.mocked(f.reads[method]).mockRejectedValueOnce(new Error("private RPC failure"));
      const result = await refuses(f, await signedApproval(), "approval_check_unavailable", {});
      expect(result.status).toBe(503);
      expect(JSON.stringify(result)).not.toContain("private RPC failure");
    });

  it.each(["initial", "final"] as const)("refuses a chain mismatch at the %s chain read", async position => {
    const f = fixture();
    if (position === "initial") vi.mocked(f.reads.chainId).mockResolvedValue(1);
    else vi.mocked(f.reads.chainId).mockResolvedValueOnce(FUNDED.chainId).mockResolvedValueOnce(1);
    await refuses(f, f.approval, "approval_check_unavailable");
    if (position === "initial") expect(f.reads.finalizedBlock).not.toHaveBeenCalled();
  });

  it("refuses a reorg of the finalized block", async () => {
    const f = fixture();
    vi.mocked(f.reads.blockByNumber).mockImplementation(async number => ({
      number, hash: hash(999), timestamp: FINALIZED.timestamp,
    }));
    await refuses(f, f.approval, "approval_check_unavailable");
  });

  it("closes a throwing ERC-1271 validation read without accepting the smart wallet", async () => {
    const f = fixture({ payer: SMART_PAYER });
    const baseCall = f.reads.call;
    f.reads.call = vi.fn(async (...args) => {
      if (args[2] === "isValidSignature") throw new Error("private wallet RPC failure");
      return baseCall(...args);
    });
    const result = await refuses(f, { ...f.approval, signature: "0x1234" }, "approver_not_payer", {});
    expect(JSON.stringify(result)).not.toContain("private wallet RPC failure");
  });

  it("checks matching approval through the real read port without eth_getLogs, even with a long funding history", async () => {
    const f = fixture();
    const block = { number: 3000n, hash: hash(3000), timestamp: 1000n };
    const abi = [...VNextSettlementEscrowABI, ...parseAbi(["function evidenceBundleHashOf(bytes32 unitId) view returns (bytes32)"])];
    const requests: Array<{ method: string; params: readonly unknown[] }> = [];
    __setVNextTransportForTest(custom({ request: async ({ method, params = [] }: any) => {
      requests.push({ method, params });
      if (method === "eth_getLogs") throw new Error("package approval must never request logs");
      if (method === "eth_chainId") return toHex(FUNDED.chainId);
      if (method === "eth_getBlockByNumber") return {
        number: toHex(block.number), hash: block.hash, timestamp: toHex(block.timestamp), transactions: [],
      };
      if (method === "eth_getCode") return "0x";
      if (method !== "eth_call") throw new Error(`unexpected RPC method: ${method}`);
      const { functionName } = decodeFunctionData({ abi, data: params[0].data });
      if (!(functionName in f.values)) throw new Error(`unexpected contract read: ${functionName}`);
      return encodeFunctionResult({ abi, functionName, result: f.values[functionName] } as never);
    } }, { retryCount: 0 }));
    try {
      const reads = createVNextChainReads("https://synthetic.invalid/read-only");
      const result = await checkBuyerPackageApproval(await signedApproval(), {}, { ...f.deps, reads });
      expect(result.status).toBe(200);
      expect(FUNDED.fundingBlockNumber).toBe(10n);
      expect(requests.some(request => request.method === "eth_getLogs")).toBe(false);
      expect(requests.filter(request => request.method === "eth_getBlockByNumber").map(request => request.params[0]))
        .toEqual(["finalized", toHex(block.number)]);
      for (const request of requests.filter(request => ["eth_call", "eth_getCode"].includes(request.method))) {
        expect(request.params[1]).toEqual({ blockHash: block.hash, requireCanonical: true });
      }
      expect(requests.every(request => ["eth_chainId", "eth_getBlockByNumber", "eth_getCode", "eth_call"].includes(request.method))).toBe(true);
      expect(f.sendTransaction).not.toHaveBeenCalled();
      expect(f.writeContract).not.toHaveBeenCalled();
    } finally { __setVNextTransportForTest(null); }
  });

  it("rejects an EOA signature over the escrow's EIP-712 domain", async () => {
    const f = fixture();
    const typedData = buyerPackageApprovalTypedData({ ...f.approval, approvalNonce: 0n, expiry: 1001n,
      version: BUYER_PACKAGE_APPROVAL_VERSION }, FUNDED.chainId);
    const signature = await payerAccount.signTypedData({ ...typedData,
      domain: { name: VNEXT.EIP712_NAME, version: VNEXT.EIP712_VERSION, chainId: FUNDED.chainId,
        verifyingContract: ESCROW } });
    await refuses(f, { ...f.approval, signature }, "approver_not_payer", {});
  });

  it("uses a separate server approval domain without verifyingContract and binds the escrow and package", async () => {
    const typedData = buyerPackageApprovalTypedData({ ...input(), approvalNonce: 0n, expiry: 1001n,
      version: BUYER_PACKAGE_APPROVAL_VERSION }, FUNDED.chainId);
    expect(typedData.primaryType).not.toBe("BuyerApproval");
    expect(typedData.domain).toEqual({ name: "PCC Gateway Buyer Package Check", version: "1", chainId: FUNDED.chainId });
    expect(typedData.domain).not.toHaveProperty("verifyingContract");
    expect(typedData.domain.name).not.toBe(VNEXT.EIP712_NAME);
    expect(typedData.message).toMatchObject({ version: BUYER_PACKAGE_APPROVAL_VERSION, escrow: ESCROW, packageDigest: PACKAGE_A,
      settlementUnitId: UNIT, payer: payerAccount.address, jobIdHash: JOB, termsHash: TERMS, approvalNonce: 0n, expiry: 1001n });
    const f = fixture({ packageDigest: PACKAGE_B });
    const approval = await signedApproval();
    await refuses(f, { ...approval, packageDigest: PACKAGE_B }, "approver_not_payer", {});
  });
});
