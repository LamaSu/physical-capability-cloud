/**
 * The contributor quickstart takes an e-mail address it does not prove: the key it makes holds a
 * handle this server makes, and neither the answer nor the profile shows the e-mail as a proven
 * identity.
 */
import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { contributorRoutes } from "../routes/contributors.js";
import { actAsAdministrator } from "./act-as-administrator.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { isSignupHandle, ownIdentityOfKey, resolveApiKeyFromToken } from "../auth/api-key-auth.js";

const EMAIL = "test-contributor@example.invalid";

describe("the quickstart's e-mail is not a proven identity", () => {
  afterEach(() => closeStore());

  it("the key holds a server-made handle, and the answer and profile never show the e-mail as the identity", async () => {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: false });
    const app = Fastify({ logger: false });
    await app.register(contributorRoutes);
    await app.ready();
    actAsAdministrator(app);
    const res = await app.inject({ method: "POST", url: "/api/contributors/quickstart", payload: { email: EMAIL, role: "model-author", ratePercent: 1.5 } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    const key = resolveApiKeyFromToken(body.apiKey, { countUse: false });
    expect(key).not.toBeNull();
    expect(isSignupHandle(key!.operatorId)).toBe(true);
    expect(ownIdentityOfKey(key)).toBe(key!.operatorId);
    expect(getRepos().apiKeys.findById(body.keyId)!.operatorId).not.toContain(EMAIL);
    for (const field of ["operatorId", "identity", "provenIdentity", "provenWallet", "owner", "profileId", "walletAddress"]) {
      expect(String(body[field] ?? ""), field).not.toContain(EMAIL);
    }
    const profile = await app.inject({ method: "GET", url: `/api/contributors/${body.walletAddress}` });
    expect(profile.body).not.toContain(EMAIL);
    await app.close();
  });
});
