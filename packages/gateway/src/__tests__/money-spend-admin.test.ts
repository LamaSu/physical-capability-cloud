/**
 * The administrator's spends of the server's own funds: the test faucet, the protocol escrow and an
 * order the server pays for itself. Each is the administrator's, within the server-spend limits,
 * checked before anything is built, and answered truthfully.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

const h = vi.hoisted(() => ({
  sendTransaction: vi.fn(),
  createEscrowViaProtocol: vi.fn(),
}));

vi.mock("viem", async (orig) => {
  const real = await orig<typeof import("viem")>();
  return { ...real, createWalletClient: () => ({ sendTransaction: h.sendTransaction }) };
});
vi.mock("../contracts/protocol-client.js", async (orig) => {
  const real = await orig<typeof import("../contracts/protocol-client.js")>();
  return {
    ...real, isWriteEnabled: () => true, getProtocolAddress: () => "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    createEscrowViaProtocol: h.createEscrowViaProtocol,
  };
});
vi.mock("@pcc/kernel/evidence-storage-factory", () => ({
  createEvidenceStorage: vi.fn().mockResolvedValue({
    init: vi.fn().mockResolvedValue(undefined), isReady: vi.fn().mockReturnValue(true),
    archiveBundle: vi.fn(), retrieveBundle: vi.fn(), stop: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { fiatRampRoutes } from "../routes/fiat-ramp.js";
import { pccProtocolRoutes } from "../routes/pcc-protocol.js";
import {
  paidJobFlowRoutes, createJobFromSession, serverPaidOrderRefusal, ServerPaidOrderRefused, SERVER_PAID_ORDER_ADMIN_ONLY,
} from "../routes/paid-job-flow.js";
import { withSignerLock, __resetSignerLockForTests } from "../contracts/signer-lock.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { schema } from "@pcc/store";
import { actAsJobParty, SEED_OPERATORS } from "./helpers/job-read-party.js";
import { __resetServerSpendForTests, takeServerSpend } from "../services/server-spend.js";

const ADMIN = { "x-admin-key": "TEST_spend_admin_key" };
const WALLET = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TX = `0x${"12".repeat(32)}`;
const apps: FastifyInstance[] = [];

function limits(perCaller = "1000", all = "1000") {
  vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", perCaller);
  vi.stubEnv("PCC_SERVER_SPEND_ALL", all);
  vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
}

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
  vi.stubEnv("PCC_ADMIN_KEY", "TEST_spend_admin_key");
  vi.stubEnv("DEPLOYER_PRIVATE_KEY", "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
  initStore({ seed: true });
  h.sendTransaction.mockReset().mockResolvedValue(TX);
  h.createEscrowViaProtocol.mockReset().mockResolvedValue({ transactionHash: TX, status: "submitted" });
  __resetSignerLockForTests();
  __resetServerSpendForTests();
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  closeStore();
  vi.unstubAllEnvs();
});

describe("the test faucet is the administrator's", () => {
  it("refuses everybody else on both methods, and sends nothing", async () => {
    limits();
    const app = await build((a) => a.register(fiatRampRoutes));
    const post = await app.inject({ method: "POST", url: "/api/faucet/usdc", payload: { walletAddress: WALLET, amount: 5 } });
    const get = await app.inject({ method: "GET", url: `/api/faucet/usdc?wallet=${WALLET}&amount=5` });
    expect([post.statusCode, get.statusCode]).toEqual([403, 403]);
    expect(post.json()).toMatchObject({ error: "admin_required", spend: "testnet_faucet" });
    expect(h.sendTransaction).not.toHaveBeenCalled();
  });

  it("checks the address and a whole amount within the limit before anything is built", async () => {
    limits();
    const app = await build((a) => a.register(fiatRampRoutes));
    const cases: Array<[unknown, unknown, string]> = [
      ["0x123", 5, "invalid_wallet_address"], [42, 5, "invalid_wallet_address"],
      [WALLET, 1.5, "invalid_amount"], [WALLET, "abc", "invalid_amount"], [WALLET, 0, "invalid_amount"], [WALLET, 1001, "invalid_amount"],
    ];
    for (const [walletAddress, amount, error] of cases) {
      const res = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress, amount } });
      expect({ walletAddress, amount, status: res.statusCode, error: res.json().error }).toEqual({ walletAddress, amount, status: 400, error });
    }
    expect(h.sendTransaction).not.toHaveBeenCalled();
  });

  it("sends one mint for the administrator and answers its real transaction", async () => {
    limits();
    const app = await build((a) => a.register(fiatRampRoutes));
    const res = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress: WALLET, amount: 5 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, txHash: TX, walletAddress: WALLET, amount: "5.00" });
    expect(h.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("a sending that fails is answered as failed, with no transaction", async () => {
    limits();
    h.sendTransaction.mockRejectedValueOnce(new Error("STAND_IN rpc down"));
    const app = await build((a) => a.register(fiatRampRoutes));
    const res = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress: WALLET, amount: 5 } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ success: false, error: "faucet_send_failed" });
    expect(res.body).not.toMatch(/txHash|0x[0-9a-f]{64}/i);
  });

  it("a missing signing key or missing limits refuse by name, with no transaction", async () => {
    const app = await build((a) => a.register(fiatRampRoutes));
    const unset = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress: WALLET, amount: 5 } });
    expect(unset.statusCode).toBe(503);
    expect(unset.json()).toMatchObject({ error: "server_spend_limits_unset", spend: "testnet_faucet" });
    limits();
    vi.stubEnv("DEPLOYER_PRIVATE_KEY", "");
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "");
    const nokey = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress: WALLET, amount: 5 } });
    expect(nokey.statusCode).toBe(503);
    expect(nokey.json().error).toBe("faucet_not_configured");
    expect(`${unset.body}${nokey.body}`).not.toMatch(/txHash|0x[0-9a-f]{64}/i);
    expect(h.sendTransaction).not.toHaveBeenCalled();
  });

  it("the limit per caller holds the administrator too", async () => {
    limits("1", "1000");
    const app = await build((a) => a.register(fiatRampRoutes));
    const first = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress: WALLET, amount: 5 } });
    const second = await app.inject({ method: "POST", url: "/api/faucet/usdc", headers: ADMIN, payload: { walletAddress: WALLET, amount: 5 } });
    expect([first.statusCode, second.statusCode]).toEqual([200, 429]);
    expect(second.json().error).toBe("server_spend_caller_limit");
    expect(h.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("the administrator's GET describes the faucet and sends nothing", async () => {
    limits();
    const app = await build((a) => a.register(fiatRampRoutes));
    const res = await app.inject({ method: "GET", url: `/api/faucet/usdc?wallet=${WALLET}&amount=5`, headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty("success");
    expect(res.body).not.toMatch(/txHash/);
    expect(h.sendTransaction).not.toHaveBeenCalled();
  });
});

describe("the protocol escrow is the administrator's and is sent inside the signer's lock", () => {
  const BODY = {
    payer: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", arbiter: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    token: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", cwmId: `0x${"ab".repeat(32)}`,
  };

  it("refuses everybody else and creates nothing", async () => {
    limits();
    const app = await build((a) => a.register(pccProtocolRoutes));
    const res = await app.inject({ method: "POST", url: "/api/protocol/create-escrow", payload: BODY });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "admin_required", spend: "protocol_escrow" });
    expect(h.createEscrowViaProtocol).not.toHaveBeenCalled();
  });

  it("waits for the signer's lock before it sends", async () => {
    limits();
    const app = await build((a) => a.register(pccProtocolRoutes));
    let release!: () => void;
    const held = withSignerLock(() => new Promise<void>((resolve) => { release = resolve; }));
    const pending = app.inject({ method: "POST", url: "/api/protocol/create-escrow", headers: ADMIN, payload: BODY });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.createEscrowViaProtocol).not.toHaveBeenCalled();
    release();
    await held;
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(h.createEscrowViaProtocol).toHaveBeenCalledTimes(1);
  });
});

describe("an order the server pays for itself is the administrator's", () => {
  const countRows = () => {
    const { db } = getStore();
    return {
      sessions: db.select().from(schema.negotiationSessions).all().length,
      jobs: db.select().from(schema.jobs).all().length,
      escrows: getRepos().escrows.findAll().length,
    };
  };

  it("a buyer who is not the administrator is told by name that the kernel takes no buyer funding yet, and nothing is written", async () => {
    limits();
    vi.stubEnv("MOCK_SETTLEMENT", "");
    const app = await build(async (a) => { actAsJobParty(a, WALLET); await a.register(paidJobFlowRoutes); });
    const before = countRows();
    const res = await app.inject({
      method: "POST", url: "/api/jobs/submit-from-discovery",
      payload: { kernelId: "kernel-nyc", capabilityType: "fdm", userAgentId: WALLET },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: SERVER_PAID_ORDER_ADMIN_ONLY, kernelId: "kernel-nyc" });
    expect(res.json().message).toContain("does not take the buyer's own funding yet");
    expect(countRows()).toEqual(before);
  });

  it("createJobFromSession without the administrator refuses before any write", async () => {
    vi.stubEnv("MOCK_SETTLEMENT", "");
    vi.stubEnv("PCC_GATEWAY_PRIVATE_KEY", "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    const before = countRows();
    const session = { id: "sess-TEST", kernelId: "kernel-nyc", userAgentId: WALLET, capabilityType: "fdm", quote: { totalPrice: "1.00" }, contractTerms: {}, jobId: null, cwmId: null } as never;
    await expect(createJobFromSession(session)).rejects.toBeInstanceOf(ServerPaidOrderRefused);
    expect(countRows()).toEqual(before);
  });

  it("the administrator passes within the limits, and the limits are its own refusal", async () => {
    vi.stubEnv("MOCK_SETTLEMENT", "");
    const app = await build(async (a) => {
      a.get("/TEST_refusal", async (req) => ({ refusal: serverPaidOrderRefusal("kernel-nyc", SEED_OPERATORS["kernel-nyc"], req) }));
    });
    const unset = await app.inject({ method: "GET", url: "/TEST_refusal", headers: ADMIN });
    expect(unset.json().refusal).toMatchObject({ status: 503, body: { error: "server_spend_limits_unset" } });
    limits();
    const within = await app.inject({ method: "GET", url: "/TEST_refusal", headers: ADMIN });
    expect(within.json().refusal).toBeNull();
    const stranger = await app.inject({ method: "GET", url: "/TEST_refusal" });
    expect(stranger.json().refusal).toMatchObject({ status: 409 });
  });

  it("mock settlement spends nothing, so it is not refused", () => {
    vi.stubEnv("MOCK_SETTLEMENT", "true");
    expect(serverPaidOrderRefusal("kernel-nyc", WALLET, undefined)).toBeNull();
  });
});

describe("the server-spend limits", () => {
  it("a call refused by the limit for all callers does not use up the caller's own", () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "1");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "1000");
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(10_000);
      expect(takeServerSpend("TEST_spend", "TEST_caller_a")).toBeNull();
      now.mockReturnValue(10_600);
      expect(takeServerSpend("TEST_spend", "TEST_caller_b")?.body.error).toBe("server_spend_shared_limit");
      // The shared window has passed; the second caller has not spent anything yet.
      now.mockReturnValue(11_100);
      expect(takeServerSpend("TEST_spend", "TEST_caller_b")).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it("a clock set back before a window's start keeps the window shut: it bounds money", () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "5");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "1000");
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(50_000);
      expect(takeServerSpend("TEST_spend_back", "TEST_caller_a")).toBeNull();
      now.mockReturnValue(20_000);
      expect(takeServerSpend("TEST_spend_back", "TEST_caller_a")?.body.error).toBe("server_spend_caller_limit");
    } finally {
      now.mockRestore();
    }
  });
});
