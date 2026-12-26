/**
 * A dispute filed from outside an order is shown as such and resolved on the chain only by the
 * administrator; the smart-account lookup names only the caller's own account; the sign-up's chain
 * write waits for the server-spend limits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const GATEWAY = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const OUTSIDER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const JOB_ESCROW = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const STAND_IN_SMART_ACCOUNT = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";

// The Lit account key is read when the route module loads.
vi.hoisted(() => { process.env.LIT_API_KEY = "TEST_lit_account_key"; });

const h = vi.hoisted(() => ({
  challenger: "",
  status: "Disputed",
  resolveEscrowDispute: vi.fn(),
  readContract: vi.fn(),
  smartAccountCreate: vi.fn(),
  registerAgentOnChain: vi.fn(),
  clients: [] as Array<{ chain?: { id: number }; rpc?: string }>,
}));

vi.mock("@pcc/kernel/evidence-storage-factory", () => ({
  createEvidenceStorage: vi.fn().mockResolvedValue({
    init: vi.fn().mockResolvedValue(undefined), isReady: vi.fn().mockReturnValue(true),
    archiveBundle: vi.fn(), retrieveBundle: vi.fn(), stop: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("../contracts/escrow-client.js", async (orig) => {
  const real = await orig<typeof import("../contracts/escrow-client.js")>();
  return {
    ...real,
    isWriteEnabled: () => true,
    waitForReceipt: vi.fn().mockResolvedValue({ status: "success", blockNumber: 1 }),
    getEscrowStateV2: vi.fn(async () => ({ payer: GATEWAY, arbiter: GATEWAY })),
    getMilestoneV2: vi.fn(async () => ({ operator: GATEWAY, statusName: h.status })),
    getDisputeV2: vi.fn(async () => ({ challenger: h.challenger, challengerBond: "0.000001", challengerEvidenceHash: "0x", reason: "", resolved: false, challengerWon: false })),
  };
});
vi.mock("../contracts/protocol-client.js", async (orig) => {
  const real = await orig<typeof import("../contracts/protocol-client.js")>();
  return { ...real, resolveEscrowDispute: h.resolveEscrowDispute };
});
vi.mock("../contracts/batch-settlement.js", () => ({
  isBatchEnabled: () => false, getSmartAccountAddress: () => null, submitSettlement: vi.fn(), flushSettlements: vi.fn(),
  getQueueStatus: () => ({ pending: 0, totalValue: 0n }), getEpochHistory: () => [],
}));
vi.mock("viem", async (orig) => {
  const real = await orig<typeof import("viem")>();
  return {
    ...real,
    http: (url?: string) => ({ TEST_rpc: url }),
    createPublicClient: (opts: { chain?: { id: number }; transport?: { TEST_rpc?: string } }) => {
      h.clients.push({ chain: opts?.chain, rpc: opts?.transport?.TEST_rpc });
      return { readContract: h.readContract, getCode: async () => "0x" };
    },
  };
});
vi.mock("@pcc/bundler", async (orig) => {
  const real = await orig<typeof import("@pcc/bundler")>();
  return { ...real, SmartAccountClient: { create: h.smartAccountCreate } };
});
vi.mock("../services/erc8004-identity-write.js", async (orig) => {
  const real = await orig<typeof import("../services/erc8004-identity-write.js")>();
  return { ...real, isIdentityWriteEnabled: () => true, registerAgentOnChain: h.registerAgentOnChain };
});

import { settlementRoutes } from "../routes/settlement.js";
import { gaslessRoutes } from "../routes/gasless.js";
import { provisionRoutes } from "../routes/provision.js";
import { litProvisionRoutes } from "../routes/lit-provision.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { schema } from "@pcc/store";
import { actAsJobParty, SEED_OPERATORS } from "./helpers/job-read-party.js";
import { __resetServerSpendForTests } from "../services/server-spend.js";
import { __resetSignerLockForTests, withSignerLock } from "../contracts/signer-lock.js";

const ADMIN = { "x-admin-key": "TEST_dispute_admin_key" };
const apps: FastifyInstance[] = [];

async function build(register: (app: FastifyInstance) => PromiseLike<unknown>): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  apps.push(app);
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await register(app);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_ADMIN_KEY", "TEST_dispute_admin_key");
  initStore({ seed: true });
  __resetServerSpendForTests();
  __resetSignerLockForTests();
  h.challenger = OUTSIDER;
  h.status = "Disputed";
  h.resolveEscrowDispute.mockReset().mockResolvedValue({ transactionHash: `0x${"34".repeat(32)}`, status: "submitted" });
  h.readContract.mockReset().mockResolvedValue(STAND_IN_SMART_ACCOUNT);
  h.smartAccountCreate.mockReset();
  h.registerAgentOnChain.mockReset().mockResolvedValue({ agentId: 9n, txHash: `0x${"56".repeat(32)}`, registryAddress: GATEWAY, chainId: 31337 });
  const now = new Date().toISOString();
  getStore().db.insert(schema.negotiationSessions).values({
    id: "sess-TEST-dispute", status: "committed", userAgentId: "TEST_buyer", kernelId: "kernel-nyc", capabilityType: "fdm",
    selections: {}, operatorConstraints: {}, transitions: [], jobId: "job-001", cwmId: "cwm-TEST-dispute", createdAt: now, expiresAt: now,
  } as never).run();
  getRepos().escrows.insert({
    id: "esc-TEST-dispute", cwmId: "cwm-TEST-dispute", contractAddress: JOB_ESCROW, payer: "TEST_buyer",
    totalAmount: "10.00", currency: "USDC", status: "funded", createdAt: now, deadline: now, version: "v2",
  });
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  closeStore();
  vi.unstubAllEnvs();
});

describe("a dispute filed from outside the order", () => {
  it("is shown as such to the job's party, and a stranger gets the answer of a missing job", async () => {
    const app = await build(async (a) => { actAsJobParty(a); await a.register(settlementRoutes); });
    const party = await app.inject({ method: "GET", url: "/api/settlement/job-001/dispute/0" });
    expect(party.statusCode).toBe(200);
    expect(party.json()).toMatchObject({ escrowAddress: JOB_ESCROW, dispute: { challenger: OUTSIDER, filedBy: "outside_the_order", resolved: false } });
    const stranger = await app.inject({ method: "GET", url: "/api/settlement/job-001/dispute/0", headers: { "x-test-principal": OUTSIDER } });
    const missing = await app.inject({ method: "GET", url: "/api/settlement/job-TEST-missing/dispute/0", headers: { "x-test-principal": OUTSIDER } });
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json()).toEqual(missing.json());
  });

  it("a dispute by a party is shown as the party's", async () => {
    h.challenger = GATEWAY;
    const app = await build(async (a) => { actAsJobParty(a); await a.register(settlementRoutes); });
    const res = await app.inject({ method: "GET", url: "/api/settlement/job-001/dispute/0" });
    expect(res.json().dispute.filedBy).toBe("party");
  });

  it("only the administrator resolves it on the chain, on the job's own escrow, inside the signer's lock", async () => {
    const app = await build(async (a) => { actAsJobParty(a, SEED_OPERATORS["kernel-nyc"]); await a.register(settlementRoutes); });
    const party = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", payload: { jobId: "job-001", milestoneIndex: 0, outcome: "release" } });
    expect(party.statusCode).toBe(403);
    expect(h.resolveEscrowDispute).not.toHaveBeenCalled();

    const release = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-001", milestoneIndex: 0, outcome: "release" } });
    expect(release.statusCode).toBe(200);
    expect(release.json()).toMatchObject({ status: "resolved", escrowAddress: JOB_ESCROW, outcome: "release" });
    expect(h.resolveEscrowDispute).toHaveBeenLastCalledWith(JOB_ESCROW, 0, false);

    const refund = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-001", milestoneIndex: 0, outcome: "refund" } });
    expect(refund.statusCode).toBe(200);
    expect(h.resolveEscrowDispute).toHaveBeenLastCalledWith(JOB_ESCROW, 0, true);
  });

  it("reads the dispute inside the signer's lock, so a dispute resolved while it waited is not sent again", async () => {
    const app = await build(async (a) => { await a.register(settlementRoutes); });
    let release!: () => void;
    const held = withSignerLock(() => new Promise<void>((resolve) => { release = resolve; }));
    const pending = app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-001", outcome: "release" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Resolved by the call that held the lock.
    h.status = "Resolved";
    release();
    await held;
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("no_open_dispute");
    expect(h.resolveEscrowDispute).not.toHaveBeenCalled();
  });

  it("the administrator's route refuses a party's dispute, a milestone without one, and a missing outcome", async () => {
    const app = await build(async (a) => { await a.register(settlementRoutes); });
    const noOutcome = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-001" } });
    expect(noOutcome.statusCode).toBe(400);
    h.challenger = GATEWAY;
    const byParty = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-001", outcome: "release" } });
    expect(byParty.statusCode).toBe(409);
    expect(byParty.json().error).toBe("dispute_filed_by_party");
    h.challenger = "0x0000000000000000000000000000000000000000";
    h.status = "Attested";
    const none = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-001", outcome: "release" } });
    expect(none.statusCode).toBe(409);
    expect(none.json().error).toBe("no_open_dispute");
    const notJobs = await app.inject({ method: "POST", url: "/api/settlement/resolve-dispute", headers: ADMIN, payload: { jobId: "job-TEST-missing", outcome: "release" } });
    expect(notJobs.statusCode).toBe(404);
    expect(h.resolveEscrowDispute).not.toHaveBeenCalled();
  });
});

describe("the smart-account lookup names only the caller's own account", () => {
  const GATEWAY_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const GATEWAY_EOA = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
  const SIGNER = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";

  it("reads the signer's own address from the account factory and never uses the server's key", async () => {
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", GATEWAY_KEY);
    const app = await build((a) => a.register(gaslessRoutes));
    const res = await app.inject({ method: "POST", url: "/api/gasless/onboard", payload: { signerAddress: SIGNER } });
    expect(res.statusCode).toBe(200);
    expect(res.json().smartAccountAddress).toBe(STAND_IN_SMART_ACCOUNT);
    expect(h.readContract.mock.calls[0]?.[0]).toMatchObject({ functionName: "getAddress", args: [SIGNER, 0n] });
    expect(h.smartAccountCreate).not.toHaveBeenCalled();
    expect(res.body.toLowerCase()).not.toContain(GATEWAY_EOA.slice(2));
  });

  it("on Base it reads through Base's own endpoint, and without one it names no address", async () => {
    vi.stubEnv("PCC_NETWORK", "base");
    vi.stubEnv("BASE_SEPOLIA_RPC", "http://127.0.0.1:9/TEST_sepolia");
    vi.stubEnv("BASE_RPC_URL", "");
    h.clients.length = 0;
    const app = await build((a) => a.register(gaslessRoutes));
    const missing = await app.inject({ method: "POST", url: "/api/gasless/onboard", payload: { signerAddress: SIGNER } });
    expect(missing.json().smartAccountAddress).toBeNull();
    expect(h.clients.filter((c) => c.rpc?.includes("TEST_sepolia"))).toEqual([]);
    vi.stubEnv("BASE_RPC_URL", "http://127.0.0.1:9/TEST_base");
    const res = await app.inject({ method: "POST", url: "/api/gasless/onboard", payload: { signerAddress: SIGNER } });
    expect(res.json().smartAccountAddress).toBe(STAND_IN_SMART_ACCOUNT);
    expect(h.clients.at(-1)).toMatchObject({ chain: { id: 8453 }, rpc: "http://127.0.0.1:9/TEST_base" });
  });

  it("when the chain cannot be read, it names no address at all", async () => {
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", GATEWAY_KEY);
    h.readContract.mockRejectedValueOnce(new Error("STAND_IN offline"));
    const app = await build((a) => a.register(gaslessRoutes));
    const res = await app.inject({ method: "POST", url: "/api/gasless/onboard", payload: { signerAddress: SIGNER } });
    expect(res.json().smartAccountAddress).toBeNull();
    expect(res.json().addressUnavailable).toMatch(/could not be read/);
    expect(res.body).not.toMatch(/counterfactual:/);
    expect(h.smartAccountCreate).not.toHaveBeenCalled();
  });
});

describe("the sign-up's chain write comes after the server-spend limits", () => {
  it("without the limits, the key is made and its identity stays pending; nothing is sent", async () => {
    const app = await build((a) => a.register(provisionRoutes));
    const res = await app.inject({ method: "POST", url: "/api/auth/provision", payload: { walletAddress: "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().onchain.status).toBe("pending");
    expect(h.registerAgentOnChain).not.toHaveBeenCalled();
  });

  it("within the limits, a second sign-up of a wallet its caller has proven writes nothing again", async () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    const wallet = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8F";
    const { record: siweKey } = provisionApiKey({ operatorId: wallet.toLowerCase(), metadata: { source: "siwe-session" } });
    const app = await build(async (a) => {
      a.addHook("onRequest", async (req) => { if (req.headers["x-test-siwe"]) req.apiKeyId = siweKey!.id; });
      await a.register(provisionRoutes);
    });
    const first = await app.inject({ method: "POST", url: "/api/auth/provision", headers: { "x-test-siwe": "1" }, payload: { walletAddress: wallet } });
    const second = await app.inject({ method: "POST", url: "/api/auth/provision", headers: { "x-test-siwe": "1" }, payload: { walletAddress: wallet.toLowerCase() } });
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(h.registerAgentOnChain).toHaveBeenCalledTimes(1);
    expect(second.json().onchain).toMatchObject({ status: "written", agentId: "9" });
  });

  it("a sign-up that only names a wallet is not handed the identity written for that wallet", async () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    const app = await build((a) => a.register(provisionRoutes));
    const wallet = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8F";
    await app.inject({ method: "POST", url: "/api/auth/provision", remoteAddress: "127.0.0.8", payload: { walletAddress: wallet } });
    h.registerAgentOnChain.mockResolvedValueOnce({ agentId: 10n, txHash: `0x${"57".repeat(32)}`, registryAddress: GATEWAY, chainId: 31337 });
    const named = await app.inject({ method: "POST", url: "/api/auth/provision", remoteAddress: "127.0.0.8", payload: { walletAddress: wallet } });
    expect(named.statusCode).toBe(201);
    expect(named.json().onchain).toMatchObject({ status: "written", agentId: "10" });
  });

  it("the limit per caller counts the address the sign-ups come from, not the identifier they name", async () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    const app = await build((a) => a.register(provisionRoutes));
    const first = await app.inject({ method: "POST", url: "/api/auth/provision", remoteAddress: "127.0.0.9", payload: { email: "TEST_one@example.test" } });
    const second = await app.inject({ method: "POST", url: "/api/auth/provision", remoteAddress: "127.0.0.9", payload: { email: "TEST_two@example.test" } });
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(h.registerAgentOnChain).toHaveBeenCalledTimes(1);
    expect(second.json().onchain.status).toBe("pending");
  });
});

describe("a Lit usage key is minted only for the kernel's own operator", () => {
  const order = vi.fn();
  beforeEach(() => {
    order.mockReset().mockResolvedValue({ ok: true, json: async () => ({ usage_api_key: "TEST_usage_key" }) });
    vi.stubGlobal("fetch", order);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("a stranger is answered like a missing kernel and nothing is ordered", async () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    const app = await build(async (a) => { actAsJobParty(a, OUTSIDER); await a.register(litProvisionRoutes); });
    const foreign = await app.inject({ method: "POST", url: "/api/lit/provision", payload: { kernelId: "kernel-nyc", operatorDid: "did:pcc:TEST" } });
    const missing = await app.inject({ method: "POST", url: "/api/lit/provision", payload: { kernelId: "kernel-TEST-missing", operatorDid: "did:pcc:TEST" } });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(missing.json());
    expect(order).not.toHaveBeenCalled();
  });

  it("the kernel's proven operator gets one, within the limits; without them nothing is ordered", async () => {
    const app = await build(async (a) => { actAsJobParty(a); await a.register(litProvisionRoutes); });
    const unset = await app.inject({ method: "POST", url: "/api/lit/provision", payload: { kernelId: "kernel-nyc", operatorDid: "did:pcc:TEST" } });
    expect(unset.statusCode).toBe(503);
    expect(unset.json()).toMatchObject({ error: "server_spend_limits_unset", spend: "lit_usage_key" });
    expect(order).not.toHaveBeenCalled();
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    const first = await app.inject({ method: "POST", url: "/api/lit/provision", payload: { kernelId: "kernel-nyc", operatorDid: "did:pcc:TEST" } });
    const second = await app.inject({ method: "POST", url: "/api/lit/provision", payload: { kernelId: "kernel-nyc", operatorDid: "did:pcc:TEST" } });
    expect([first.statusCode, second.statusCode]).toEqual([201, 429]);
    expect(order).toHaveBeenCalledTimes(1);
  });

  it("two sign-up keys without a proven wallet each count by their own key, not under one shared name", async () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1000");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    const handles = [`signup_${"c3".repeat(16)}`, `signup_${"d4".repeat(16)}`];
    const now = new Date().toISOString();
    for (const handle of handles) {
      getRepos().kernels.insert({
        id: `TEST_kernel_${handle}`, name: "TEST kernel", operatorAddress: handle, location: { lat: 0, lng: 0 }, physicalAddress: "TEST",
        maxAssuranceTier: 0, publicKey: "TEST_key", status: "online", registeredAt: now, lastHeartbeat: now, version: "1.0.0",
      } as never);
    }
    const app = await build(async (a) => {
      // Stand-in for apiGate: the key of a sign-up handle, nothing proven beyond holding it.
      a.addHook("onRequest", async function STAND_IN_apiGate(req) {
        const handle = req.headers["x-test-handle"];
        if (typeof handle === "string") Object.assign(req as object, { operatorId: handle, apiKeyId: `TEST_key-${handle}` });
      });
      await a.register(litProvisionRoutes);
    });
    const mint = (handle: string) => app.inject({ method: "POST", url: "/api/lit/provision", headers: { "x-test-handle": handle }, payload: { kernelId: `TEST_kernel_${handle}`, operatorDid: "did:pcc:TEST" } });
    const [one, other, oneAgain] = [await mint(handles[0]!), await mint(handles[1]!), await mint(handles[0]!)];
    expect([one.statusCode, other.statusCode, oneAgain.statusCode]).toEqual([201, 201, 429]);
    expect(order).toHaveBeenCalledTimes(2);
  });
});
