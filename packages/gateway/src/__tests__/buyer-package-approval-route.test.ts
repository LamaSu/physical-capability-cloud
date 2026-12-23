import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { evidenceCommitment } from "@pcc/contracts/vnext";
import type { Address, Hex } from "viem";
import { eq, schema, sql } from "@pcc/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buyerFundingRoutes } from "../routes/buyer-funding.js";
import { apiGate } from "../middleware/api-gate.js";
import { BUYER_MISMATCH, BUYER_PROOF_REQUIRED } from "../auth/buyer-identity.js";
import { AUTHENTICATION_REQUIRED } from "../auth/kernel-authority.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { getStore } from "../db.js";
import { __setFundingRecordStoreForTest, type FundingVerificationRecord } from "../services/funding-record-port.js";
import { ADMIN, OTHER, asKey, setUpFixture, tearDownFixture, verification, type Fixture } from "./helpers/paid-scope-fixture.js";
import { actAsJobParty } from "./helpers/job-read-party.js";
import { C, configure, inputs, payload, seedPrepare } from "./helpers/buyer-funding-prepare-fixture.js";
import { hash } from "./helpers/buyer-funding-fixture.js";
import type { BuyerPackageApprovalReads, BuyerPackageFundedUnit } from "../services/buyer-package-approval.js";

const { checkApproval, fundedUnitForScope } = vi.hoisted(() => ({
  checkApproval: vi.fn(), fundedUnitForScope: vi.fn(),
}));
vi.mock("../services/buyer-package-approval.js", () => ({
  checkBuyerPackageApproval: checkApproval,
  buyerPackageFundedUnitForScope: fundedUnitForScope,
}));

let f: Fixture, app: FastifyInstance, gated: FastifyInstance;
const path = (scopeId: string) => `/api/buyer-funding/scopes/${scopeId}/approve-package`;
const preparePath = (scopeId: string) => `/api/buyer-funding/scopes/${scopeId}/prepare`;
const approval = {
  version: "pcc-gateway/buyer-package-approval/1",
  escrow: payload.escrow,
  settlementUnitId: hash(71),
  payer: inputs.payer,
  jobIdHash: hash(72),
  termsHash: hash(73),
  packageDigest: hash(74),
  approvalNonce: "0",
  expiry: String(C + 600n),
};
const success = {
  status: 200,
  body: {
    status: "buyer_approved_package",
    settlementUnitId: approval.settlementUnitId,
    packageDigest: approval.packageDigest,
    escrowApprovalStillRequired: true,
    message: "The buyer approved this evidence package. This does not verify the work and no payment was made; the buyer must still approve the unit on the escrow, or it refunds at its deadline.",
  },
};
const gateRequired = {
  error: "api_key_required",
  message: "This endpoint requires authentication. Provide an API key via Authorization: Bearer pcc_live_... header, or sign in with your wallet.",
  provision_url: "/api/auth/provision", docs: "https://capability.network/whitepaper.md",
};
const unavailable = { error: "buyer_funding_unavailable", message: "Buyer funding is unavailable." };

/** Snapshot every application table so a repeated check cannot quietly store an approval. */
function rows() {
  const db = getStore().db;
  const tables = db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  return tables.map(({ name }) => ({
    name,
    rows: db.all(sql.raw(`SELECT * FROM "${name.replaceAll('"', '""')}"`)),
  }));
}

/** A frozen prepare row is independent of mutable operator policy. No signing or network is involved. */
function frozenPrepare(j: ReturnType<typeof seedPrepare>, state: "pending_signature" | "served" = "served",
  selection: { configs?: unknown[]; unitIds?: string[] } = {}) {
  const agreement = payload.typedData.message;
  const now = new Date().toISOString();
  const row = {
    id: "package-approval-prepare", scopeId: j.scopeId, jobId: j.jobId, jobIdHash: agreement.jobIdHash,
    chainId: 84532, escrow: payload.escrow, s01RecordSha256: "1".repeat(64),
    s01ScheduleId: "vnext-testnet-short-v1", s01ScheduleTestnetOnly: 1,
    factory: agreement.factory, implementation: agreement.implementation, usdc: payload.usdc,
    payer: inputs.payer, operator: inputs.operator, termsHash: agreement.termsHash,
    policyNonce: "0", prePolicyRoot: agreement.prePolicyRoot, acceptedPolicyDigest: agreement.acceptedPolicyDigest,
    totalGross: payload.totalGross, quoteSnapshot: "{}",
    configs: JSON.stringify(selection.configs ?? [{ ...payload.fund.configs[0], requiredTier: 0, requestedTier: 0 }]),
    unitIds: JSON.stringify(selection.unitIds ?? [approval.settlementUnitId]), expiry: Number(C + 1200n), scopeExpiresAt: j.expiresAt,
    finalityFS: 0, marginMS: 0, reclaimAtEarliest: Number(C + 10_000n), reclaimAtLatest: Number(C + 10_000n),
    reconcileUntil: Number(C + 6000n), typedDataDigest: hash(80), state, createdAt: now,
    operatorSignature: state === "served" ? payload.fund.acceptance.operatorSignature : null,
    signatureVerifiedAt: state === "served" ? now : null, signedAt: state === "served" ? now : null,
    servedPayload: state === "served" ? Buffer.from(JSON.stringify(payload)) : null,
    servedPayloadSha256: state === "served" ? "2".repeat(64) : null,
  };
  getStore().db.insert(schema.fundingPrepares).values(row).run();
  return row;
}

/** Exercise the real approval checker while every chain read remains synthetic and pinned. */
async function useActualApprovalCheck() {
  const actual = await vi.importActual<typeof import("../services/buyer-package-approval.js")>("../services/buyer-package-approval.js");
  const finalized = { number: 100n, hash: hash(100) as Hex, timestamp: C };
  const values: Record<string, unknown> = {
    payer: inputs.payer, jobIdHash: approval.jobIdHash, termsHash: approval.termsHash, unitState: 1,
    unitTerms: [0n, hash(6), 0, C + 10_000n, hash(7), 0, true],
    evidenceBundleHashOf: evidenceCommitment({ chainId: 84532n, escrow: approval.escrow as Address,
      settlementUnitId: approval.settlementUnitId as Hex, compositionSchemaVersion: 0, packageDigest: approval.packageDigest as Hex }),
  };
  const reads: BuyerPackageApprovalReads = {
    chainId: vi.fn(async () => 84532),
    latestBlock: vi.fn(async () => finalized),
    finalizedBlock: vi.fn(async () => finalized),
    blockByNumber: vi.fn(async number => ({ ...finalized, number })),
    code: vi.fn(async () => "0x" as Hex),
    call: vi.fn(async (_target, _abi, name) => {
      if (!(name in values)) throw new Error(`unexpected chain read: ${name}`);
      return values[name];
    }),
    fundedLogs: vi.fn(async () => { throw new Error("approval checks must not read logs"); }),
    unitConfigs: vi.fn(async () => { throw new Error("approval checks use the frozen prepare"); }),
  };
  checkApproval.mockImplementation((body, caller, deps) => actual.checkBuyerPackageApproval(body, caller, { ...deps, reads, now: () => C }));
  return actual;
}

function matchingFundedUnit(): BuyerPackageFundedUnit {
  return {
    chainId: 84532, escrow: approval.escrow as Address, settlementUnitId: approval.settlementUnitId as Hex,
    jobIdHash: approval.jobIdHash as Hex, termsHash: approval.termsHash as Hex, fundingBlockNumber: 10n,
  };
}

beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", ":memory:");
  f = await setUpFixture(); configure(); vi.setSystemTime(Number(C) * 1000);
  checkApproval.mockReset().mockResolvedValue(success);
  fundedUnitForScope.mockReset().mockReturnValue({ ok: false, reason: "unit_not_funded" });
  app = Fastify({ logger: false });
  app.decorateRequest("operatorId", null); app.decorateRequest("userId", null); app.decorateRequest("apiKeyId", null);
  app.addHook("onRequest", async req => {
    const key = req.headers["x-test-key"];
    if (typeof key === "string") { req.operatorId = key; req.userId = key; }
  });
  actAsJobParty(app, null);
  app.addHook("onRequest", async req => {
    const via = req.headers["x-test-proof-via"], carrier = req.headers["x-test-proof-carrier"];
    if (typeof via === "string") req.provenWalletVia = via;
    if (typeof carrier === "string") req.provenWalletCarrier = carrier as typeof req.provenWalletCarrier;
  });
  await app.register(buyerFundingRoutes); await app.ready();
  gated = Fastify({ logger: false });
  await gated.register(cookie); await gated.register(apiGate); await gated.register(buyerFundingRoutes); await gated.ready();
});
afterEach(async () => {
  await app?.close(); await gated?.close(); await tearDownFixture(f);
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();
});

describe("buyer package approval route", () => {
  it("refuses unauthenticated requests at the API gate and at the handler without checking an approval", async () => {
    const j = seedPrepare(), before = rows();
    const anonymous = await gated.inject({ method: "POST", url: path(j.scopeId), payload: approval });
    expect(anonymous.statusCode).toBe(401); expect(anonymous.json()).toEqual(gateRequired);
    const handlerAnonymous = await app.inject({ method: "POST", url: path(j.scopeId), payload: approval });
    expect(handlerAnonymous.statusCode).toBe(401); expect(handlerAnonymous.json()).toEqual(AUTHENTICATION_REQUIRED);
    expect(checkApproval).not.toHaveBeenCalled(); expect(fundedUnitForScope).not.toHaveBeenCalled(); expect(rows()).toEqual(before);
  });

  it("refuses another proven buyer with the same response as prepare before checking an approval", async () => {
    const j = seedPrepare(), before = rows();
    for (const url of [preparePath(j.scopeId), path(j.scopeId)]) {
      const response = await app.inject({ method: "POST", url, headers: asKey(OTHER), payload: approval });
      expect(response.statusCode).toBe(403); expect(response.json()).toEqual(BUYER_MISMATCH);
    }
    expect(checkApproval).not.toHaveBeenCalled(); expect(fundedUnitForScope).not.toHaveBeenCalled(); expect(rows()).toEqual(before);
  });

  it("requires buyer wallet proof in addition to an authenticated claimed identity, as prepare does", async () => {
    const j = seedPrepare(), before = rows();
    const headers = { ...asKey(inputs.payer), "x-test-proven-wallet": "none" };
    for (const url of [preparePath(j.scopeId), path(j.scopeId)]) {
      const response = await app.inject({ method: "POST", url, headers, payload: approval });
      expect(response.statusCode).toBe(403); expect(response.json()).toEqual(BUYER_PROOF_REQUIRED);
    }
    expect(rows()).toEqual(before);
    const key = provisionApiKey({ operatorId: inputs.payer, scopes: ["*"] });
    const claimed = await gated.inject({ method: "POST", url: path(j.scopeId), headers: { authorization: `Bearer ${key.rawKey}` }, payload: approval });
    expect(claimed.statusCode).toBe(403); expect(claimed.json()).toEqual(BUYER_PROOF_REQUIRED);
    expect(checkApproval).not.toHaveBeenCalled(); expect(fundedUnitForScope).not.toHaveBeenCalled();
  });

  it("keeps the prepare availability gate and scope-not-found response without invoking the check", async () => {
    seedPrepare(); const before = rows();
    const missing = await app.inject({ method: "POST", url: path("unknown-scope"), headers: asKey(inputs.payer), payload: approval });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "scope_not_found", message: "The execution scope was not found." });
    vi.stubEnv("PCC_VNEXT_RPC_URL", "");
    const disabled = await app.inject({ method: "POST", url: path("unknown-scope"), headers: asKey(inputs.payer), payload: approval });
    expect(disabled.statusCode).toBe(503); expect(disabled.json()).toEqual(unavailable);
    expect(checkApproval).not.toHaveBeenCalled(); expect(fundedUnitForScope).not.toHaveBeenCalled(); expect(rows()).toEqual(before);
  });

  it("forwards the approval and proven wallet with the bound scope and repeats an equal answer without storing anything", async () => {
    const j = seedPrepare(), before = rows();
    const fundedUnit = { marker: "this scope's finalized funding record" };
    fundedUnitForScope.mockReturnValue(fundedUnit);
    checkApproval.mockImplementation(async (_input, _authority, deps) => {
      expect(await deps.fundedUnit()).toBe(fundedUnit);
      return success;
    });
    const first = await app.inject({ method: "POST", url: path(j.scopeId), headers: asKey(inputs.payer), payload: approval });
    const second = await app.inject({ method: "POST", url: path(j.scopeId), headers: asKey(inputs.payer), payload: approval });
    expect(first.statusCode).toBe(200); expect(second.statusCode).toBe(200);
    expect(first.json()).toEqual(success.body); expect(second.json()).toEqual(first.json());
    expect(first.json().escrowApprovalStillRequired).toBe(true);
    expect(first.json().message).toBe(success.body.message);
    expect(first.json().message).toContain("does not verify the work");
    expect(checkApproval).toHaveBeenCalledTimes(2);
    for (const [body, authority, deps] of checkApproval.mock.calls) {
      expect(body).toEqual(approval);
      expect(authority).toEqual(expect.objectContaining({ admin: false, provenWallet: inputs.payer.toLowerCase(), provenWalletVia: "siwe-session", provenWalletCarrier: "key" }));
      expect(deps).toEqual({ fundedUnit: expect.any(Function) });
    }
    expect(fundedUnitForScope.mock.calls).toEqual([[j.scopeId], [j.scopeId]]);
    expect(rows()).toEqual(before);
  });

  it("resolves the exact funded tier-zero unit from the scope's frozen prepare and repeats without writes", async () => {
    const actual = await vi.importActual<typeof import("../services/buyer-package-approval.js")>("../services/buyer-package-approval.js");
    const j = seedPrepare(), prepare = frozenPrepare(j);
    const funding = verification(j.scopeId, { escrowAddress: payload.escrow, buyer: inputs.payer, operator: inputs.operator });
    const insert = vi.fn();
    __setFundingRecordStoreForTest({ insert, findByEscrow: () => funding, findByScope: (_db, id) => id === j.scopeId ? funding : null });
    const expected = { ok: true, unit: {
      chainId: funding.chainId, escrow: payload.escrow, settlementUnitId: approval.settlementUnitId,
      jobIdHash: prepare.jobIdHash, termsHash: prepare.termsHash, fundingBlockNumber: BigInt(funding.fundingBlockNumber),
    } };
    const before = rows();
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual(expected);
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual(expected);
    expect(actual.buyerPackageFundedUnitForScope("another-scope")).toEqual({ ok: false, reason: "unit_not_funded" });
    expect(insert).not.toHaveBeenCalled(); expect(rows()).toEqual(before);
    // A previously served prepare still names the funded agreement after its funding window closes.
    getStore().db.update(schema.fundingPrepares).set({ state: "expired", endedAt: new Date().toISOString() }).where(eq(schema.fundingPrepares.id, prepare.id)).run();
    const expired = rows();
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual(expected);
    expect(rows()).toEqual(expired); expect(insert).not.toHaveBeenCalled();
  });

  it("refuses a target without a served prepare or without matching finalized funding and buyer", async () => {
    const actual = await vi.importActual<typeof import("../services/buyer-package-approval.js")>("../services/buyer-package-approval.js");
    const j = seedPrepare();
    const valid = verification(j.scopeId, { escrowAddress: payload.escrow, buyer: inputs.payer, operator: inputs.operator });
    let funding: FundingVerificationRecord | null = null;
    const insert = vi.fn();
    __setFundingRecordStoreForTest({ insert, findByEscrow: () => funding, findByScope: () => funding });
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason: "unit_not_funded" });
    funding = valid;
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason: "unit_not_funded" });
    const prepare = frozenPrepare(j, "pending_signature");
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason: "unit_not_funded" });
    const now = new Date().toISOString();
    getStore().db.update(schema.fundingPrepares).set({ state: "served", operatorSignature: payload.fund.acceptance.operatorSignature,
      signatureVerifiedAt: now, signedAt: now, servedPayload: Buffer.from(JSON.stringify(payload)), servedPayloadSha256: "2".repeat(64),
    }).where(eq(schema.fundingPrepares.id, prepare.id)).run();
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toMatchObject({ ok: true });
    for (const over of [{ finality: "latest" }, { scopeId: "foreign-scope" }, { buyer: OTHER }, { chainId: 1 }, { escrowAddress: OTHER }, { fundingBlockNumber: "bogus" }]) {
      funding = { ...valid, ...over } as FundingVerificationRecord;
      const before = rows();
      expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason: "unit_not_funded" });
      expect(rows()).toEqual(before);
    }
    funding = valid;
    getStore().db.update(schema.executionScopes).set({ createdBy: OTHER }).where(eq(schema.executionScopes.id, j.scopeId)).run();
    const before = rows();
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason: "unit_not_funded" });
    expect(rows()).toEqual(before); expect(insert).not.toHaveBeenCalled();
  });

  it.each([
    { name: "multiple funded units", reason: "unit_ambiguous", unitIds: [approval.settlementUnitId, hash(75)],
      configs: [{ ...payload.fund.configs[0], requiredTier: 0, requestedTier: 0 }, { ...payload.fund.configs[0], requiredTier: 0, requestedTier: 0 }] },
    { name: "a nonzero required tier", reason: "unit_not_tier_zero", unitIds: [approval.settlementUnitId],
      configs: [{ ...payload.fund.configs[0], requiredTier: 1, requestedTier: 0 }] },
    { name: "a nonzero requested tier", reason: "unit_not_tier_zero", unitIds: [approval.settlementUnitId],
      configs: [{ ...payload.fund.configs[0], requiredTier: 0, requestedTier: 1 }] },
    ...["0", null, false, undefined].flatMap(tier => [
      { name: `required tier ${String(tier)} (${typeof tier})`, reason: "unit_not_tier_zero", unitIds: [approval.settlementUnitId],
        configs: [{ ...payload.fund.configs[0], requiredTier: tier, requestedTier: 0 }] },
      { name: `requested tier ${String(tier)} (${typeof tier})`, reason: "unit_not_tier_zero", unitIds: [approval.settlementUnitId],
        configs: [{ ...payload.fund.configs[0], requiredTier: 0, requestedTier: tier }] },
    ]),
  ])("refuses a frozen prepare with $name without writing", async selection => {
    const actual = await vi.importActual<typeof import("../services/buyer-package-approval.js")>("../services/buyer-package-approval.js");
    const j = seedPrepare(); frozenPrepare(j, "served", selection);
    const funding = verification(j.scopeId, { escrowAddress: payload.escrow, buyer: inputs.payer, operator: inputs.operator });
    const insert = vi.fn();
    __setFundingRecordStoreForTest({ insert, findByEscrow: () => funding, findByScope: () => funding });
    const before = rows();
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason: selection.reason });
    expect(rows()).toEqual(before); expect(insert).not.toHaveBeenCalled();
  });

  it.each([
    { name: "no funding record", reason: "unit_not_funded", status: 409 },
    { name: "tier one config", reason: "unit_not_tier_zero", status: 409 },
    { name: "two funded units", reason: "unit_ambiguous", status: 409 },
    { name: "a throwing funding store", reason: "approval_check_unavailable", status: 503 },
  ])("reports $reason for $name without writing", async ({ name, reason, status }) => {
    const actual = await useActualApprovalCheck();
    const j = seedPrepare();
    frozenPrepare(j, "served", name === "tier one config"
      ? { configs: [{ ...payload.fund.configs[0], requiredTier: 1, requestedTier: 0 }] }
      : name === "two funded units"
        ? { unitIds: [approval.settlementUnitId, hash(75)], configs: [
          { ...payload.fund.configs[0], requiredTier: 0, requestedTier: 0 },
          { ...payload.fund.configs[0], requiredTier: 0, requestedTier: 0 },
        ] } : {});
    const funding = verification(j.scopeId, { escrowAddress: payload.escrow, buyer: inputs.payer, operator: inputs.operator });
    const insert = vi.fn();
    const find = () => {
      if (name === "a throwing funding store") throw new Error("private database failure");
      return name === "no funding record" ? null : funding;
    };
    __setFundingRecordStoreForTest({ insert, findByEscrow: find, findByScope: find });
    fundedUnitForScope.mockImplementation(actual.buyerPackageFundedUnitForScope);
    const before = rows();
    expect(actual.buyerPackageFundedUnitForScope(j.scopeId)).toEqual({ ok: false, reason });
    const response = await app.inject({ method: "POST", url: path(j.scopeId), headers: asKey(inputs.payer), payload: approval });
    expect(response.statusCode).toBe(status); expect(response.json()).toMatchObject({ error: reason });
    expect(response.body).not.toContain("private database failure");
    expect(rows()).toEqual(before); expect(insert).not.toHaveBeenCalled();
  });

  it("reports a scope database read error as unavailable without checking or writing", async () => {
    const j = seedPrepare(), before = rows();
    vi.spyOn(getStore().db, "select").mockImplementationOnce(() => { throw new Error("private scope read failure"); });
    const response = await app.inject({ method: "POST", url: path(j.scopeId), headers: asKey(inputs.payer), payload: approval });
    expect(response.statusCode).toBe(503); expect(response.json()).toEqual({
      error: "approval_check_unavailable", message: "The finalized package approval check is unavailable.",
    });
    expect(response.body).not.toContain("private scope read failure");
    expect(checkApproval).not.toHaveBeenCalled(); expect(rows()).toEqual(before);
  });

  it.each([
    { name: "an agent self-link", headers: { "x-test-proof-via": "self-link:agent" }, status: 409 },
    { name: "a cookie-only proof", headers: { "x-test-proof-carrier": "cookie" }, status: 409 },
    { name: "an admin even with the payer's wallet", headers: { "x-admin-key": ADMIN }, status: 409 },
    { name: "SIWE with a bearer session", headers: { "x-test-proof-carrier": "bearer-session" }, status: 200 },
  ])("checks the actual direct payer path for $name without writes", async ({ headers, status }) => {
    await useActualApprovalCheck();
    const j = seedPrepare(), before = rows();
    fundedUnitForScope.mockReturnValue({ ok: true, unit: matchingFundedUnit() });
    const response = await app.inject({ method: "POST", url: path(j.scopeId), headers: { ...asKey(inputs.payer), ...headers }, payload: approval });
    expect(response.statusCode).toBe(status);
    if (status === 200) {
      expect(response.json()).toEqual(success.body);
      expect(response.json().escrowApprovalStillRequired).toBe(true);
    } else expect(response.json()).toMatchObject({ error: "approver_not_payer" });
    expect(rows()).toEqual(before);
  });

  it("forwards service refusals and does not let an admin substitute for a proven direct payer", async () => {
    const j = seedPrepare(), before = rows();
    const refusal = { status: 403, body: { error: "approver_not_payer", message: "The approver is not the payer." } };
    checkApproval.mockResolvedValue(refusal);
    const response = await app.inject({ method: "POST", url: path(j.scopeId), headers: { "x-admin-key": ADMIN }, payload: approval });
    expect(response.statusCode).toBe(refusal.status); expect(response.json()).toEqual(refusal.body);
    expect(checkApproval).toHaveBeenCalledWith(approval, expect.objectContaining({ admin: true, provenWallet: null }), { fundedUnit: expect.any(Function) });
    expect(rows()).toEqual(before);
  });
});
