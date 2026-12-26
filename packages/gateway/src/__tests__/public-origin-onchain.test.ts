/**
 * The address written on chain is the one public address (services/public-origin.ts), read
 * when a key is written: provisioning and the identity sweeper take PCC_PUBLIC_URL over the
 * older PCC_GATEWAY_URL, and the sweeper does not keep the value it saw when it started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { __resetServerSpendForTests } from "../services/server-spend.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: vi.fn() }));
vi.mock("../services/audit-service.js", () => ({
  auditService: { log: vi.fn(), query: vi.fn().mockReturnValue([]), stats: vi.fn().mockReturnValue([]) },
}));

const { STAND_IN_registerAgentOnChain } = vi.hoisted(() => ({ STAND_IN_registerAgentOnChain: vi.fn() }));

vi.mock("../services/erc8004-identity-write.js", () => ({
  registerAgentOnChain: STAND_IN_registerAgentOnChain,
  isIdentityWriteEnabled: () => true,
  getIdentityRegistryAddress: () => "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  checkSignerFunding: vi.fn(async () => ({ signer: undefined, balanceWei: 0n, balanceEth: "0", sufficientForOneRegister: false })),
  resetClientsForTest: vi.fn(),
  readAgentURI: vi.fn(),
  getIdentityWriteSigner: vi.fn(),
}));

import { provisionRoutes } from "../routes/provision.js";
import { startIdentitySweeper, stopIdentitySweeper } from "../services/erc8004-identity-sweeper.js";
import { initStore, closeStore, getRepos } from "../db.js";

const TEST_PUBLIC_URL = "http://127.0.0.2:4599";
const TEST_OLDER_URL = "http://127.0.0.3:4600";
const TEST_WRITTEN = {
  agentId: 7n,
  txHash: `0x${"ab".repeat(32)}`,
  registryAddress: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  chainId: 31337,
};

beforeEach(() => {
  vi.clearAllMocks();
  STAND_IN_registerAgentOnChain.mockResolvedValue(TEST_WRITTEN);
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_PUBLIC_URL", "");
  vi.stubEnv("PCC_GATEWAY_URL", "");
  initStore({ seed: false });
});

afterEach(() => {
  stopIdentitySweeper();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  closeStore();
});

describe("the address written on chain", () => {
  it("provisioning writes PCC_PUBLIC_URL, not the older PCC_GATEWAY_URL", async () => {
    vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "100");
    vi.stubEnv("PCC_SERVER_SPEND_ALL", "100");
    vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
    __resetServerSpendForTests();
    const app: FastifyInstance = Fastify({ logger: false });
    await app.register(provisionRoutes);
    await app.ready();
    try {
      vi.stubEnv("PCC_PUBLIC_URL", TEST_PUBLIC_URL);
      vi.stubEnv("PCC_GATEWAY_URL", TEST_OLDER_URL);
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/provision",
        payload: { walletAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", name: "TEST operator" },
      });
      expect(res.statusCode).toBe(201);
      expect(STAND_IN_registerAgentOnChain).toHaveBeenCalledTimes(1);
      expect(STAND_IN_registerAgentOnChain.mock.calls[0]?.[0]?.agentUrl).toBe(TEST_PUBLIC_URL);
    } finally {
      await app.close();
    }
  });

  it("the sweeper reads the public address when it writes a key, not when it starts", async () => {
    getRepos().apiKeys.insert({
      id: "TEST_sweeper_key",
      keyHash: "TEST_sweeper_hash",
      keyPrefix: "pcc_live_test",
      operatorId: "TEST_sweeper_operator",
      scopes: '["*"]',
      rateLimit: "1000/hour",
      usageCount: "0",
      createdAt: new Date().toISOString(),
    });
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "development"); // the sweeper does not start under NODE_ENV=test
    vi.stubEnv("ERC8004_SWEEPER_DISABLED", "");
    const STAND_IN_log = { info: vi.fn(), warn: vi.fn() };
    startIdentitySweeper({ intervalMs: 1000, batchSize: 5, logger: STAND_IN_log });
    // Set after the start: the write reads it then.
    vi.stubEnv("PCC_PUBLIC_URL", TEST_PUBLIC_URL);
    vi.stubEnv("PCC_GATEWAY_URL", TEST_OLDER_URL);
    await vi.advanceTimersByTimeAsync(1000);
    expect(STAND_IN_registerAgentOnChain).toHaveBeenCalledTimes(1);
    expect(STAND_IN_registerAgentOnChain.mock.calls[0]?.[0]?.agentUrl).toBe(TEST_PUBLIC_URL);
  });
});
