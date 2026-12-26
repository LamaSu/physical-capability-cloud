/**
 * One walk per route file of the server's own spending: every route, with a stranger's wallet
 * session and with nobody signed in, through the real API gate and scope checker. Nobody gets a
 * success on a write, and nothing that signs, sends or orders is ever called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import cookie from "@fastify/cookie";

const spend = vi.hoisted(() => ({
  calls: [] as string[],
  record(name: string, value: unknown = { transactionHash: "0xSTAND_IN", status: "submitted" }) {
    return (..._args: unknown[]) => { spend.calls.push(name); return Promise.resolve(value); };
  },
}));

vi.mock("@pcc/kernel/evidence-storage-factory", () => ({
  createEvidenceStorage: vi.fn().mockResolvedValue({
    init: vi.fn().mockResolvedValue(undefined), isReady: vi.fn().mockReturnValue(true),
    archiveBundle: vi.fn().mockResolvedValue({ cid: "STAND_IN_cid", metadataCid: "STAND_IN_meta" }),
    retrieveBundle: vi.fn().mockResolvedValue({}), stop: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("../contracts/escrow-client.js", async (orig) => {
  const real = await orig<typeof import("../contracts/escrow-client.js")>();
  const writes = Object.fromEntries([
    "fundEscrow", "approveToken", "releaseMilestone", "fileDispute", "depositBond", "submitEvidence", "submitAttestation",
    "addMilestoneV2", "fundEscrowV2", "depositBondV2", "fileDisputeV2", "submitAttestationV2", "submitEvidenceV2",
    "releaseMilestoneV2", "submitAttestationV3", "releaseMilestoneV3", "createEscrowV3", "approveAndReleaseV3",
    "reclaimAfterDeadlineV3", "submitEvidenceV3", "broadcastSignedTransaction",
  ].map((name) => [name, spend.record(name)]));
  return { ...real, ...writes, isWriteEnabled: () => true };
});
vi.mock("../contracts/protocol-client.js", async (orig) => {
  const real = await orig<typeof import("../contracts/protocol-client.js")>();
  return {
    ...real, isWriteEnabled: () => true, getProtocolAddress: () => "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    createEscrowViaProtocol: spend.record("createEscrowViaProtocol"), resolveEscrowDispute: spend.record("resolveEscrowDispute"),
  };
});
vi.mock("../contracts/batch-settlement.js", () => ({
  isBatchEnabled: () => true, getSmartAccountAddress: () => null,
  submitSettlement: spend.record("submitSettlement"), flushSettlements: spend.record("flushSettlements"),
  getQueueStatus: () => ({ pending: 0, totalValue: 0n, oldestIntentAge: 0 }), getEpochHistory: () => [],
  initBatchSettlement: vi.fn(), stopBatchSettlement: vi.fn(),
}));
vi.mock("../services/erc8004-identity-write.js", async (orig) => {
  const real = await orig<typeof import("../services/erc8004-identity-write.js")>();
  return {
    ...real, isIdentityWriteEnabled: () => true,
    registerAgentOnChain: spend.record("registerAgentOnChain", { agentId: 7n, txHash: "0xSTAND_IN_identity", registryAddress: "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", chainId: 31337 }),
  };
});
vi.mock("viem", async (orig) => {
  const real = await orig<typeof import("viem")>();
  return { ...real, createWalletClient: () => ({ sendTransaction: spend.record("sendTransaction"), writeContract: spend.record("writeContract") }) };
});

import { apiGate } from "../middleware/api-gate.js";
import * as sc from "../middleware/scope-checker.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { fiatRampRoutes } from "../routes/fiat-ramp.js";
import { pccProtocolRoutes } from "../routes/pcc-protocol.js";
import { paidJobFlowRoutes } from "../routes/paid-job-flow.js";
import { settlementRoutes } from "../routes/settlement.js";
import { gaslessRoutes } from "../routes/gasless.js";
import { litProvisionRoutes } from "../routes/lit-provision.js";
import { provisionRoutes } from "../routes/provision.js";

const STRANGER = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const FILES: Array<[string, FastifyPluginAsync]> = [
  ["routes/fiat-ramp.ts", fiatRampRoutes as FastifyPluginAsync],
  ["routes/pcc-protocol.ts", pccProtocolRoutes as FastifyPluginAsync],
  ["routes/paid-job-flow.ts", paidJobFlowRoutes as FastifyPluginAsync],
  ["routes/settlement.ts", settlementRoutes as FastifyPluginAsync],
  ["routes/gasless.ts", gaslessRoutes as FastifyPluginAsync],
  ["routes/lit-provision.ts", litProvisionRoutes as FastifyPluginAsync],
  ["routes/provision.ts", provisionRoutes as FastifyPluginAsync],
];

/**
 * Writes anybody may make, by design, and what they may spend: the public sign-up writes one
 * identity on the chain per caller; the smart-account lookup only reads.
 */
const PUBLIC_WRITES: Record<string, readonly string[]> = {
  "POST /api/auth/provision": ["registerAgentOnChain"],
  "POST /api/gasless/onboard": [],
};

/** A body that names records the stranger has no part in, so a route reaches its own check. */
const BODY = {
  walletAddress: STRANGER, amount: 10, payer: STRANGER, arbiter: STRANGER, token: STRANGER,
  cwmId: `0x${"ab".repeat(32)}`, jobId: "job-001", milestoneIndex: 0, outcome: "release",
  kernelId: "kernel-nyc", operatorDid: "did:pcc:TEST_operator", capabilityType: "fdm", userAgentId: STRANGER,
  intentId: "TEST_intent", agentId: "TEST_agent", escrowAddress: STRANGER, operation: { type: "fund" },
  attestation: { escrowAddress: STRANGER }, signerAddress: STRANGER, evidenceHash: `0x${"cd".repeat(32)}`,
};

describe.each(FILES)("%s", (_file, plugin) => {
  let app: FastifyInstance;
  const routes: Array<{ method: string; url: string }> = [];

  beforeAll(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("PCC_ADMIN_KEY", "TEST_walk_admin_key");
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    vi.stubEnv("DEPLOYER_PRIVATE_KEY", "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    vi.stubEnv("LIT_API_KEY", "TEST_lit_account_key");
    vi.stubEnv("MOCK_SETTLEMENT", "");
    // Chain reads may try the network and fail; an order at the Lit account is a spend.
    vi.stubGlobal("fetch", (...args: unknown[]) => {
      if (String(args[0]).includes("add_usage_api_key")) spend.calls.push("lit add_usage_api_key");
      return Promise.reject(new Error("STAND_IN offline"));
    });
    initStore({ seed: true });
    sc.__resetScopeCacheForTests();
    app = Fastify({ logger: false });
    app.decorateRequest("userId", null);
    app.decorateRequest("apiKeyId", null);
    app.decorateRequest("operatorId", null);
    await app.register(cookie, { secret: "TEST_walk_cookie_secret_value_long_enough" });
    await app.register(apiGate);
    await app.register(sc.scopeChecker);
    app.addHook("onRoute", (r) => {
      for (const method of [r.method].flat()) if (method !== "HEAD") routes.push({ method, url: r.url });
    });
    await app.register(plugin);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    closeStore();
    sc.__resetScopeCacheForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("walks every route with a stranger's wallet and with nobody signed in: no write succeeds and nothing is spent", async () => {
    const token = randomUUID();
    const now = new Date().toISOString();
    getRepos().sessions.insert({
      id: randomUUID(), walletAddress: STRANGER, token, createdAt: now,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastActiveAt: now,
    });
    expect(routes.length).toBeGreaterThan(0);
    spend.calls.length = 0;
    const results: string[] = [];
    for (const route of routes) {
      const url = route.url.replace(/:[A-Za-z]+/g, (p) => (p === ":jobId" ? "job-001" : p === ":kernelId" ? "kernel-nyc" : "0"));
      for (const [who, headers] of [["stranger", { authorization: `Bearer ${token}` }], ["nobody", {}]] as const) {
        const res = await app.inject({ method: route.method as "GET", url, headers, ...(route.method === "GET" || route.method === "DELETE" ? {} : { payload: BODY }) });
        if (route.method !== "GET" && res.statusCode < 300 && !PUBLIC_WRITES[`${route.method} ${route.url}`]) results.push(`${who} ${route.method} ${route.url} -> ${res.statusCode}`);
        if (route.method === "GET" && /txHash|transaction/i.test(res.body) && res.statusCode < 300 && /0x[0-9a-f]{64}/i.test(res.body)) {
          results.push(`${who} GET ${route.url} answered a transaction`);
        }
      }
    }
    expect(results).toEqual([]);
    // Both name the same wallet, and they are two callers: the stranger by its signed-in wallet,
    // nobody by its address. A named wallet is never handed another caller's identity, so each
    // sign-up writes one, within the limits per caller.
    const allowed = routes.flatMap((r) => PUBLIC_WRITES[`${r.method} ${r.url}`] ?? []);
    expect(spend.calls).toEqual(allowed.flatMap((call) => [call, call]));
  }, 120_000);
});
