/**
 * The sign-up route is public, so the gate proves nothing there; the route reads the signed-in wallet
 * itself, and the server-spend limits count a sign-up by that wallet, else by the caller's address.
 * Walked over the real gate (siwe sign-in, apiGate, scope checker) with a stand-in for the chain write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { randomUUID } from "node:crypto";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { publicOrigin } from "../services/public-origin.js";
import { siweAuthPlugin } from "../auth/siwe-auth.js";
import { closeStore, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { provisionRoutes } from "../routes/provision.js";
import { __resetServerSpendForTests } from "../services/server-spend.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: vi.fn() }));
vi.mock("../middleware/security-hardening.js", () => ({
  canProvision: () => true, canSiweVerify: () => true,
}));
const { STAND_IN_registerAgentOnChain } = vi.hoisted(() => ({ STAND_IN_registerAgentOnChain: vi.fn() }));
vi.mock("../services/erc8004-identity-write.js", () => ({
  registerAgentOnChain: STAND_IN_registerAgentOnChain,
  isIdentityWriteEnabled: () => true,
  getIdentityRegistryAddress: () => "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  checkSignerFunding: vi.fn(async () => ({ signer: undefined, balanceWei: 0n, balanceEth: "0", sufficientForOneRegister: false })),
  resetClientsForTest: vi.fn(),
  readAgentURI: vi.fn(),
  getIdentityWriteSigner: vi.fn(),
}));

// The local chain's public test accounts (31337).
const A = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const B = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

let app: FastifyInstance;
let agentSeq = 0;

beforeEach(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_NETWORK", "base-sepolia");
  vi.stubEnv("PCC_PUBLIC_URL", "https://capability.network");
  vi.stubEnv("PCC_ADMIN_KEY", `TEST_admin_${randomUUID()}`);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", "1");
  vi.stubEnv("PCC_SERVER_SPEND_ALL", "10");
  vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", "60000");
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_GATEWAY_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY",
    "POSTHOG_API_KEY", "VITE_POSTHOG_KEY", "TENANT_ENFORCE"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  __resetServerSpendForTests();
  STAND_IN_registerAgentOnChain.mockReset();
  STAND_IN_registerAgentOnChain.mockImplementation(async () => ({
    agentId: BigInt(++agentSeq), txHash: `0x${String(agentSeq).padStart(64, "0")}`,
    registryAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3", chainId: 31337,
  }));
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: randomUUID() });
  await app.register(siweAuthPlugin);
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(provisionRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  closeStore();
  __resetScopeCacheForTests();
  __resetServerSpendForTests();
  vi.unstubAllEnvs();
});

/** The session cookie of a wallet sign-in. */
async function signIn(account: PrivateKeyAccount): Promise<Record<string, string>> {
  const { host } = publicOrigin();
  const nonce = await app.inject({ url: "/api/auth/nonce", headers: { host } });
  expect(nonce.statusCode).toBe(200);
  const message = [
    `${host} wants you to sign in with your Ethereum account:`, account.address.toLowerCase(),
    "", "Sign in to PCC.", "", `URI: ${publicOrigin().origin}`, "Version: 1", "Chain ID: 84532",
    `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  const verified = await app.inject({
    method: "POST", url: "/api/auth/verify", headers: { host },
    payload: { message, signature: await account.signMessage({ message }) },
  });
  expect(verified.statusCode).toBe(200);
  return { cookie: `pcc_session=${app.signCookie(verified.json<{ token: string }>().token)}` };
}

const signUp = (headers: Record<string, string>, walletAddress: string) =>
  app.inject({ method: "POST", url: "/api/auth/provision", headers, payload: { walletAddress, name: "TEST Op" } });

describe("a sign-up counts by the signed-in wallet, else by the address", () => {
  it("two wallets signed in from one address each get their own place; two sign-ups without a wallet share one", async () => {
    const [a, b] = [await signIn(A), await signIn(B)];
    const byA = await signUp(a, A.address);
    expect(byA.statusCode).toBe(201);
    expect(byA.json().onchain.status).toBe("written");
    const byB = await signUp(b, B.address);
    expect(byB.statusCode).toBe(201);
    expect(byB.json().onchain.status).toBe("written");
    expect(STAND_IN_registerAgentOnChain).toHaveBeenCalledTimes(2);

    const first = await signUp({}, "0x90F79bf6EB2c4f870365E785982E1f101E93b906");
    expect(first.json().onchain.status).toBe("written");
    const second = await signUp({}, "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65");
    expect(second.statusCode).toBe(201);
    expect(second.json().onchain.status).toBe("pending");
    expect(STAND_IN_registerAgentOnChain).toHaveBeenCalledTimes(3);
  });
});
