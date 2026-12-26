/**
 * POST /api/evidence/encrypted/:bundleId/grant lets another address read an encrypted bundle.
 * Only a caller who may read the evidence of the bundle's job, proven as the job's read rule
 * asks (a proven wallet that operates the job's kernel or bought it, or the administrator),
 * may let somebody in. A stranger, the operator of another kernel and a key that only names
 * the operator's wallet each get the answer that a bundle which is not stored gets, and
 * nothing is stored for them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

vi.mock("../auth/siwe-auth.js", () => ({ resolveSession: vi.fn(() => null) }));

import { initStore, closeStore, getStore } from "../db.js";
import { schema } from "@pcc/store";
import { encryptionService } from "../services.js";
import { evidenceEncryptedRoutes } from "../routes/evidence-encrypted.js";

// Public test accounts of the local chain (31337).
const OPERATOR = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const OTHER_OPERATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const RECIPIENT = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const KERNEL = "TEST_kernel_grant";
const OTHER_KERNEL = "TEST_kernel_grant_other";
const JOB = "TEST_job_grant";
const BUNDLE = "TEST_bundle_grant";
const ABSENT = "TEST_bundle_absent";
const ADMIN = "TEST_grant_admin";

type Caller = { wallet: string } | { namedKey: string } | null;
let STAND_IN_caller: Caller = null;
let app: FastifyInstance;

function grant(bundleId: string, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: `/api/evidence/encrypted/${bundleId}/grant`, payload: { recipientAddress: RECIPIENT }, headers });
}

function storedGrants() {
  return getStore().repos.encryption.findGrantsByAddress(RECIPIENT);
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  process.env.PCC_ADMIN_KEY = ADMIN;
  initStore({ seed: false });
  const { db, repos } = getStore();
  const now = new Date().toISOString();
  for (const [id, operatorAddress] of [[KERNEL, OPERATOR], [OTHER_KERNEL, OTHER_OPERATOR]]) {
    repos.kernels.insert({
      id, name: "TEST kernel", operatorAddress, location: { lat: 0, lng: 0 }, physicalAddress: "TEST",
      maxAssuranceTier: 0, publicKey: "TEST_key", status: "online", registeredAt: now, lastHeartbeat: now, validUntil: now, version: "1.0.0",
    } as never);
  }
  db.insert(schema.jobs).values({ id: JOB, stepId: "step-1", cwmId: "TEST_cwm_grant", capabilityId: "cap-1", kernelId: KERNEL, status: "running", assignedDevices: [], progress: 0 } as never).run();
  repos.evidence.insert({
    id: BUNDLE, jobId: JOB, stepId: "step-1", kernelId: KERNEL, assuranceTier: 0, bundleHash: "sha256:" + "0".repeat(64),
    kernelSignature: { signer: OPERATOR, algorithm: "secp256k1", value: "TEST_sig" }, createdAt: now,
  } as never);
  repos.encryption.insertEncryptedBundle({
    id: "TEST_enc_grant", bundleId: BUNDLE, bundleHash: "TEST_hash", ciphertext: "TEST_ct", iv: "TEST_iv", authTag: "TEST_tag", encryptedAt: now,
  } as never);

  app = Fastify({ logger: false });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  // Stands in for the API gate: a SIWE session proves a wallet; a key made long ago only names one.
  app.addHook("onRequest", async (req) => {
    const r = req as unknown as Record<string, unknown>;
    const c = STAND_IN_caller;
    const wallet = c && "wallet" in c ? c.wallet : null;
    r.provenWallet = wallet;
    r.provenWalletVia = wallet ? "siwe-session" : null;
    r.provenWalletCarrier = wallet ? "bearer-session" : null;
    r.userId = wallet;
    if (c && "namedKey" in c) {
      r.apiKeyId = "TEST_key_named";
      r.operatorId = c.namedKey;
      r.userId = c.namedKey;
    }
  });
  await app.register(evidenceEncryptedRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeStore();
  delete process.env.PCC_ADMIN_KEY;
});

beforeEach(() => {
  vi.restoreAllMocks();
  STAND_IN_caller = null;
});

describe("who may let another address read an encrypted bundle", () => {
  const refused: Array<[string, Caller]> = [
    ["a stranger's proven wallet", { wallet: STRANGER }],
    ["the proven wallet of another kernel's operator", { wallet: OTHER_OPERATOR }],
    ["a key that only names the operator's wallet", { namedKey: OPERATOR }],
    ["nobody", null],
  ];

  it.each(refused)("%s gets the answer of a bundle that is not stored, and nothing is stored", async (_name, caller) => {
    STAND_IN_caller = caller;
    const spy = vi.spyOn(encryptionService, "grantAccess");
    const named = await grant(BUNDLE);
    const absent = await grant(ABSENT);
    expect(named.statusCode).toBe(absent.statusCode);
    expect(named.json()).toEqual(absent.json());
    expect(named.statusCode).not.toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(storedGrants()).toEqual([]);
  });

  it("a stranger and another kernel's operator are told not_found", async () => {
    for (const wallet of [STRANGER, OTHER_OPERATOR]) {
      STAND_IN_caller = { wallet };
      const res = await grant(BUNDLE);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not_found" });
    }
    expect(storedGrants()).toEqual([]);
  });

  it("the job's kernel operator, as a proven wallet, lets the address in, and the grant is stored", async () => {
    STAND_IN_caller = { wallet: OPERATOR };
    const res = await grant(BUNDLE);
    expect(res.statusCode).toBe(200);
    expect(res.json().grant.grantedTo.toLowerCase()).toBe(RECIPIENT);
    expect(storedGrants()).toHaveLength(1);
  });

  it("the administrator lets the address in", async () => {
    const before = storedGrants().length;
    const res = await grant(BUNDLE, { "x-admin-key": ADMIN });
    expect(res.statusCode).toBe(200);
    expect(storedGrants()).toHaveLength(before + 1);
  });
});
