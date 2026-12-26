/**
 * passkey.ts verify-attestation: the credential of a challenge bound to an operator id is saved on a
 * key that holds that id by proof, whether or not the verify call carries the key (the dashboard
 * sends verify without one). A key that only names the same id never receives it.
 *
 * The WebAuthn check itself is replaced by STAND_IN_verifyRegistrationResponse; everything else is
 * the real route on an in-memory database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";

vi.mock("@simplewebauthn/server", () => ({
  verifyRegistrationResponse: async function STAND_IN_verifyRegistrationResponse() {
    return {
      verified: true,
      registrationInfo: { credentialID: "TEST_credential", credentialPublicKey: new Uint8Array([1, 2, 3]) },
    };
  },
}));

const { passkeyRoutes, _resetPasskeyRateForTests } = await import("../routes/passkey.js");
const { initStore, closeStore, getRepos } = await import("../db.js");
const api = await import("../auth/api-key-auth.js");

const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

beforeAll(async () => {
  process.env.PCC_PASSKEY_ENABLED = "true";
  await initStore();
});
afterAll(async () => { await closeStore(); delete process.env.PCC_PASSKEY_ENABLED; });
beforeEach(() => _resetPasskeyRateForTests());

async function enroll(challengeKey: string, verifyHeaders: Record<string, string>, named?: string) {
  const app = Fastify();
  await app.register(passkeyRoutes);
  const auth = { authorization: `Bearer ${challengeKey}` };
  const operatorId = named ?? api.resolveApiKey({ headers: auth } as never)!.operatorId;
  const challenge = await app.inject({ method: "POST", url: "/api/onboard/passkey/register-challenge", headers: auth, payload: { operatorId } });
  expect(challenge.statusCode, challenge.body).toBe(201);
  const verify = await app.inject({
    method: "POST", url: "/api/onboard/passkey/verify-attestation", headers: verifyHeaders,
    payload: { sessionId: challenge.json().sessionId, attestationResponse: { id: "TEST" } },
  });
  await app.close();
  return verify;
}

describe("passkey verify saves the credential on a key that holds the identity by proof", () => {
  it("a sign-up handle's key, verify sent without a key as the dashboard does", async () => {
    const handle = api.newSignupHandle();
    const { rawKey, record } = api.provisionApiKey({ operatorId: handle });
    const res = await enroll(rawKey, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().persisted).toBe(true);
    expect(getRepos().apiKeys.findById(record!.id)!.passkeyCredentialId).toBe("TEST_credential");
  });

  it("a wallet key minted with proof; a key that only names the wallet receives nothing", async () => {
    const named = api.provisionApiKey({ operatorId: OWNER.toLowerCase(), metadata: { source: "landing-page" } });
    const proven = api.provisionApiKey({ operatorId: OWNER.toLowerCase(), metadata: { identityProof: api.PROVEN_AT_MINT } });
    const res = await enroll(proven.rawKey, {});
    expect(res.json().persisted).toBe(true);
    expect(getRepos().apiKeys.findById(proven.record!.id)!.passkeyCredentialId).toBe("TEST_credential");
    expect(getRepos().apiKeys.findById(named.record!.id)!.passkeyCredentialId ?? null).toBeNull();
  });

  it("a wallet named in other capital letters than its key holds it is the same operator", async () => {
    const wallet = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    const proven = api.provisionApiKey({ operatorId: wallet.toLowerCase(), metadata: { identityProof: api.PROVEN_AT_MINT } });
    const res = await enroll(proven.rawKey, {}, wallet);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().persisted).toBe(true);
  });
});
