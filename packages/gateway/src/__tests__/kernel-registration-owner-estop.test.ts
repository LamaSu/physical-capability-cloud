import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicOrigin } from "../services/public-origin.js";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { privateKeyToAccount } from "viem/accounts";
import { siweAuthPlugin } from "../auth/siwe-auth.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker, SELF_SERVICE_KEY_SCOPES } from "../middleware/scope-checker.js";
import { deviceRelayRoutes, emergencyStopState } from "../routes/device-relay.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRoutes } from "../routes/operator.js";
import { provisionRoutes } from "../routes/provision.js";
import { walletsRoutes } from "../routes/wallets.js";
import { CONSENT_SHA256 } from "../services/wallet-links/consent.js";

const OWNER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const KERNEL = "w5-wallet-only-owner-estop";
const LINK_REQUESTS = "/api/wallets/link-requests";
type Headers = Record<string, string>;
const bearer = (key: string): Headers => ({ authorization: `Bearer ${key}` });
let app: FastifyInstance;
let testNumber = 0;
let remoteAddress: string;

beforeEach(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("DATABASE_URL", ":memory:");
  vi.stubEnv("PCC_PUBLIC_URL", "https://capability.network");
  vi.stubEnv("PCC_DEPLOYMENT_ENV", "staging");
  vi.stubEnv("PCC_CHAIN_ID", "84532");
  vi.stubEnv("NODE_ENV", "staging");
  for (const name of ["RAILWAY_VOLUME_MOUNT_PATH", "PCC_ADMIN_KEY", "PCC_GATEWAY_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY", "POSTHOG_API_KEY", "VITE_POSTHOG_KEY", "PCC_KERNEL_LEGACY_SIGNING_PROOF"]) {
    vi.stubEnv(name, "");
  }
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  remoteAddress = `192.0.2.${++testNumber}`;
  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: "w5-owner-estop-test-cookie-secret" });
  await app.register(siweAuthPlugin);
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(provisionRoutes);
  await app.register(kernelRoutes);
  await app.register(deviceRelayRoutes);
  await app.register(operatorRoutes);
  // Like production, the self-link resolver must also reach earlier sibling routes.
  await app.register(walletsRoutes);
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  closeStore();
  __resetScopeCacheForTests();
  vi.unstubAllEnvs();
});

/**
 * A key whose operatorId names the owner's wallet without proof. Sign-up no longer makes these (a
 * named wallet stays a remark), so this writes one as sign-up wrote it before that change.
 */
async function claimedOwnerKey(): Promise<string> {
  const { rawKey, record } = provisionApiKey({
    operatorId: OWNER.address, scopes: [...SELF_SERVICE_KEY_SCOPES], metadata: { source: "landing-page" },
  });
  expect(record!.operatorId).toBe(OWNER.address);
  expect(JSON.parse(record!.scopes)).toEqual(SELF_SERVICE_KEY_SCOPES);
  return rawKey;
}

async function selfLinkedOwner(): Promise<Headers> {
  const key = await claimedOwnerKey();
  const created = await app.inject({
    method: "POST", url: LINK_REQUESTS, headers: bearer(key),
    payload: { keyType: "secp256k1", address: OWNER.address.toLowerCase(), chainId: 84532,
      role: "agent", label: "w5-owner-estop" },
  });
  expect(created.statusCode, created.body).toBe(201);
  const request = created.json<{ requestId: string; userCode: string; message: string }>();
  const proved = await app.inject({
    method: "POST", url: `${LINK_REQUESTS}/${request.requestId}/proof`,
    payload: { signature: await OWNER.signMessage({ message: request.message }) },
  });
  expect(proved.statusCode, proved.body).toBe(200);
  const approved = await app.inject({
    method: "POST", url: `${LINK_REQUESTS}/${request.requestId}/approve`, headers: bearer(key),
    payload: { userCode: request.userCode, decision: "approve", consentSha256: CONSENT_SHA256 },
  });
  expect(approved.statusCode, approved.body).toBe(200);
  return { ...bearer(key), "x-pcc-wallet": OWNER.address };
}

async function sessionOwnerKey(): Promise<Headers> {
  const { host: hostname } = publicOrigin();
  const nonce = await app.inject({ method: "GET", url: "/api/auth/nonce", headers: { host: hostname } });
  expect(nonce.statusCode, nonce.body).toBe(200);
  const message = [
    `${hostname} wants you to sign in with your Ethereum account:`, OWNER.address,
    "", "Sign in to PCC.", "", `URI: ${publicOrigin().origin}`, "Version: 1", "Chain ID: 84532",
    `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  const session = await app.inject({
    method: "POST", url: "/api/auth/verify", remoteAddress, headers: { host: hostname },
    payload: { message, signature: await OWNER.signMessage({ message }) },
  });
  expect(session.statusCode, session.body).toBe(200);
  const minted = await app.inject({
    method: "POST", url: "/api/auth/session-key", headers: bearer(session.json().token),
  });
  expect(minted.statusCode, minted.body).toBe(201);
  expect(minted.json().scopes).toEqual(SELF_SERVICE_KEY_SCOPES);
  const key = getRepos().apiKeys.findById(minted.json().key_id)!;
  expect(key.operatorId).toBe(OWNER.address);
  expect(key.operatorWalletCustody).toBeNull();
  expect(JSON.parse(key.metadata!)).toMatchObject({ source: "siwe-session" });
  // Use only the minted key: no session cookie, self-link or selected wallet header.
  return bearer(minted.json().api_key);
}

async function registerKernel(headers: Headers) {
  const challenge = await app.inject({
    method: "POST", url: "/api/kernels/registration-challenges", headers,
    payload: { kernelId: KERNEL, signer: { algorithm: "secp256k1", address: OWNER.address } },
  });
  expect(challenge.statusCode, challenge.body).toBe(201);
  const registered = await app.inject({
    method: "POST", url: "/api/kernels", headers,
    payload: {
      id: KERNEL, name: "Wallet-only owner kernel",
      signingKeyAlgorithm: "secp256k1", signingAddress: OWNER.address,
      registrationProof: {
        challengeId: challenge.json().challengeId,
        signature: await OWNER.signMessage({ message: challenge.json().message }),
      },
    },
  });
  expect(registered.statusCode, registered.body).toBe(201);
  expect(getRepos().kernels.findById(KERNEL)).toMatchObject({
    operatorAddress: OWNER.address, signingKeyAlgorithm: "secp256k1", signingAddress: OWNER.address,
  });
  expect(emergencyStopState(KERNEL)).toBe("clear");
}

async function expectRelayState(headers: Headers, stopped: boolean) {
  expect(emergencyStopState(KERNEL)).toBe(stopped ? "stopped" : "clear");
  const polled = await app.inject({ method: "GET", url: `/api/relay/${KERNEL}/tool-call/pending`, headers });
  expect(polled.statusCode, polled.body).toBe(200);
  expect(polled.json()).toMatchObject({ calls: [], count: 0 });
  expect(polled.json().emergencyStop).toBe(stopped ? true : undefined);
}

async function engage(headers: Headers) {
  const response = await app.inject({
    method: "POST", url: "/api/operator/emergency-stop", headers,
    payload: { kernelId: KERNEL, reason: "Owner emergency-stop regression" },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ stopped: true, kernelId: KERNEL });
  await expectRelayState(headers, true);
}

async function resume(headers: Headers) {
  const response = await app.inject({
    method: "POST", url: "/api/operator/emergency-resume", headers, payload: { kernelId: KERNEL },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ resumed: true, kernelId: KERNEL });
  await expectRelayState(headers, false);
}

describe("W5 wallet-only owner emergency stop (steward #8754 and #8783)", () => {
  it("keeps ENGAGE and RESUME available to an agent self-linked owner after fresh W5 registration", async () => {
    const headers = await selfLinkedOwner();
    await registerKernel(headers);
    await engage(headers);
    await resume(headers);
  });

  describe("a key minted from the owner's real SIWE session", () => {
    let headers: Headers;
    beforeEach(async () => {
      headers = await sessionOwnerKey();
      await registerKernel(headers);
    });

    it("keeps ENGAGE available after fresh W5 registration", async () => {
      await engage(headers);
    });

    describe("after ENGAGE", () => {
      beforeEach(async () => { await engage(headers); });

      it("allows RESUME (N173: the SIWE session key carries the owner's proven wallet)", async () => {
        await resume(headers);
      });
    });
  });

  it("a key only claiming the owner's wallet may ENGAGE, as it may run the kernel, but not RESUME without proof", async () => {
    const ownerHeaders = await selfLinkedOwner();
    await registerKernel(ownerHeaders);
    const headers = bearer(await claimedOwnerKey());
    const stop = await app.inject({
      method: "POST", url: "/api/operator/emergency-stop", headers, payload: { kernelId: KERNEL, reason: "a stop from a key that only names the owner" },
    });
    expect(stop.statusCode, stop.body).toBe(200);
    await expectRelayState(ownerHeaders, true);
    const response = await app.inject({
      method: "POST", url: "/api/operator/emergency-resume", headers, payload: { kernelId: KERNEL },
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toMatchObject({ error: "forbidden", reason: "operator_proof_required" });
    await expectRelayState(headers, true);
  });
});

/** The node's own signing key (local chain 31337 test account #1); the operator holds no wallet proof. */
const NODE = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const EMAIL_OPERATOR = "TEST_operator_signed_up_by_email";

/** A key as an email sign-up made it before sign-up handles: its operator id proves nothing. */
function emailOperatorKey(): string {
  const { rawKey } = provisionApiKey({ operatorId: EMAIL_OPERATOR, scopes: [...SELF_SERVICE_KEY_SCOPES], metadata: { source: "landing-page" } });
  return rawKey;
}

async function registerSignedByNode(headers: Headers, signer = NODE) {
  const challenge = await app.inject({
    method: "POST", url: "/api/kernels/registration-challenges", headers,
    payload: { kernelId: KERNEL, signer: { algorithm: "secp256k1", address: signer.address } },
  });
  expect(challenge.statusCode, challenge.body).toBe(201);
  const registered = await app.inject({
    method: "POST", url: "/api/kernels", headers,
    payload: {
      id: KERNEL, name: "Email operator kernel", signingKeyAlgorithm: "secp256k1", signingAddress: signer.address,
      registrationProof: { challengeId: challenge.json().challengeId, signature: await signer.signMessage({ message: challenge.json().message }) },
    },
  });
  expect(registered.statusCode, registered.body).toBe(201);
  expect(getRepos().kernels.findById(KERNEL)).toMatchObject({ operatorAddress: EMAIL_OPERATOR, signingAddress: signer.address });
}

async function stopWith(headers: Headers) {
  return app.inject({ method: "POST", url: "/api/operator/emergency-stop", headers, payload: { kernelId: KERNEL, reason: "TEST_stop" } });
}

describe("the key that made a kernel's signed registration keeps the emergency stop, and only the stop", () => {
  it("stops the kernel; resume, policy writes and approvals still need this version's proof", async () => {
    const headers = bearer(emailOperatorKey());
    await registerSignedByNode(headers);
    const stop = await stopWith(headers);
    expect(stop.statusCode, stop.body).toBe(200);
    expect(stop.json()).toMatchObject({ stopped: true, kernelId: KERNEL });
    expect(emergencyStopState(KERNEL)).toBe("stopped");

    for (const [url, payload, method] of [
      ["/api/operator/emergency-resume", { kernelId: KERNEL }, "POST"],
      [`/api/operator/policy/${KERNEL}`, { emergencyStop: false }, "PATCH"],
      ["/api/operator/approvals", { kernelId: KERNEL, agentId: "TEST_agent", capabilityType: "fdm_printing" }, "POST"],
    ] as const) {
      const refused = await app.inject({ method, url, headers, payload });
      expect(refused.statusCode, `${method} ${url}: ${refused.body}`).toBe(403);
      expect(refused.json()).toMatchObject({ error: "forbidden", reason: "operator_proof_required" });
    }
    expect(emergencyStopState(KERNEL)).toBe("stopped");
  });

  it("an older key of the same operator stops it too, and gets nothing more; another operator's key gets 403", async () => {
    const registering = bearer(emailOperatorKey());
    await registerSignedByNode(registering);
    const stranger = bearer(provisionApiKey({ operatorId: "TEST_another_operator", scopes: [...SELF_SERVICE_KEY_SCOPES] }).rawKey);
    const refused = await stopWith(stranger);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toMatchObject({ error: "forbidden", reason: "operator_proof_required" });
    expect(refused.json().message).toContain("a key whose operator id is the kernel's recorded operator");
    expect(refused.body).not.toContain(EMAIL_OPERATOR);
    expect(emergencyStopState(KERNEL)).toBe("clear");
    const older = bearer(emailOperatorKey());
    const stop = await stopWith(older);
    expect(stop.statusCode, stop.body).toBe(200);
    expect(emergencyStopState(KERNEL)).toBe("stopped");
    const resumed = await app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers: older, payload: { kernelId: KERNEL } });
    expect(resumed.statusCode, resumed.body).toBe(403);
    expect((await stopWith(registering)).statusCode).toBe(200);
  });

  it("the registering key stops the kernel by its id alone, also when it names another operator than the kernel's", async () => {
    const registering = bearer(emailOperatorKey());
    await registerSignedByNode(registering);
    getRepos().kernels.update(KERNEL, { operatorAddress: "TEST_operator_recorded_later" });
    // Another key of the operator the registering key names may no longer run the kernel, so it may not stop it.
    const sameName = bearer(emailOperatorKey());
    const refused = await stopWith(sameName);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(emergencyStopState(KERNEL)).toBe("clear");
    const stop = await stopWith(registering);
    expect(stop.statusCode, stop.body).toBe(200);
    expect(stop.json()).toMatchObject({ stopped: true, kernelId: KERNEL });
    expect(emergencyStopState(KERNEL)).toBe("stopped");
    const resumed = await app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers: registering, payload: { kernelId: KERNEL } });
    expect(resumed.statusCode, resumed.body).toBe(403);
    expect(emergencyStopState(KERNEL)).toBe("stopped");
  });

  it("a different key that asks for a challenge and signs with a new key doesn't rebind the kernel; it stops it only as a key that may run it", async () => {
    const first = bearer(emailOperatorKey());
    await registerSignedByNode(first);
    const second = bearer(emailOperatorKey());
    const rotated = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    const challenge = await app.inject({
      method: "POST", url: "/api/kernels/registration-challenges", headers: second,
      payload: { kernelId: KERNEL, signer: { algorithm: "secp256k1", address: rotated.address } },
    });
    expect(challenge.statusCode, challenge.body).toBe(201);
    const again = await app.inject({
      method: "POST", url: "/api/kernels", headers: second,
      payload: {
        id: KERNEL, name: "Email operator kernel", signingKeyAlgorithm: "secp256k1", signingAddress: rotated.address,
        registrationProof: { challengeId: challenge.json().challengeId, signature: await rotated.signMessage({ message: challenge.json().message }) },
      },
    });
    expect(again.statusCode, again.body).toBe(403);
    expect(getRepos().kernels.findById(KERNEL)).toMatchObject({ signingAddress: NODE.address });
    expect((await stopWith(second)).statusCode).toBe(200);
    expect((await stopWith(first)).statusCode).toBe(200);
  });
});

describe("the registration record that proves the stop outlives the challenge's time limit", () => {
  async function laterChallengeForAnotherKernel() {
    const other = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
    const res = await app.inject({
      method: "POST", url: "/api/kernels/registration-challenges", headers: bearer(emailOperatorKey()),
      payload: { kernelId: "TEST_another_kernel", signer: { algorithm: "secp256k1", address: other.address } },
    });
    expect(res.statusCode, res.body).toBe(201);
  }

  it("the registering key still stops the kernel after the time limit, when another caller's challenge has pruned expired ones", async () => {
    const headers = bearer(emailOperatorKey());
    await registerSignedByNode(headers);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      await laterChallengeForAnotherKernel();
      const stop = await stopWith(headers);
      expect(stop.statusCode, stop.body).toBe(200);
      expect(emergencyStopState(KERNEL)).toBe("stopped");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused rebind burnt later does not erase the record once both expire", async () => {
    const first = bearer(emailOperatorKey());
    await registerSignedByNode(first);
    const second = bearer(emailOperatorKey());
    const rotated = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    const challenge = await app.inject({
      method: "POST", url: "/api/kernels/registration-challenges", headers: second,
      payload: { kernelId: KERNEL, signer: { algorithm: "secp256k1", address: rotated.address } },
    });
    const again = await app.inject({
      method: "POST", url: "/api/kernels", headers: second,
      payload: {
        id: KERNEL, name: "Email operator kernel", signingKeyAlgorithm: "secp256k1", signingAddress: rotated.address,
        registrationProof: { challengeId: challenge.json().challengeId, signature: await rotated.signMessage({ message: challenge.json().message }) },
      },
    });
    expect(again.statusCode, again.body).toBe(403);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      await laterChallengeForAnotherKernel();
      const stranger = bearer(provisionApiKey({ operatorId: "TEST_another_operator", scopes: [...SELF_SERVICE_KEY_SCOPES] }).rawKey);
      expect((await stopWith(stranger)).statusCode).toBe(403);
      expect((await stopWith(second)).statusCode).toBe(200);
      const stop = await stopWith(first);
      expect(stop.statusCode, stop.body).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("whoever may run a kernel may always stop it", () => {
  it("a kernel recorded under an e-mail operator that never registered with a challenge: its owner's key stops it, not resumes it; another person's key gets 403", async () => {
    const { getKernelFacade } = await import("../facades/index.js");
    expect((await getKernelFacade().register({
      id: KERNEL, name: "TEST print kernel", operatorAddress: EMAIL_OPERATOR, location: { lat: 1, lng: 1 },
      physicalAddress: "TEST address", maxAssuranceTier: 1,
    } as never, EMAIL_OPERATOR)).success).toBe(true);
    const owner = bearer(emailOperatorKey());
    const stranger = bearer(provisionApiKey({ operatorId: "TEST_another_operator", scopes: [...SELF_SERVICE_KEY_SCOPES] }).rawKey);
    expect((await stopWith(stranger)).statusCode).toBe(403);
    expect(emergencyStopState(KERNEL)).toBe("clear");
    expect((await stopWith({})).statusCode).toBe(401);
    const stop = await stopWith(owner);
    expect(stop.statusCode, stop.body).toBe(200);
    expect(emergencyStopState(KERNEL)).toBe("stopped");
    const resumed = await app.inject({ method: "POST", url: "/api/operator/emergency-resume", headers: owner, payload: { kernelId: KERNEL } });
    expect(resumed.statusCode, resumed.body).toBe(403);
    expect(resumed.json()).toMatchObject({ reason: "operator_proof_required" });
    expect(emergencyStopState(KERNEL)).toBe("stopped");
  });
});
