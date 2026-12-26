/**
 * A route app on an in-memory database whose callers are set by test headers:
 * the admin secret, a proven wallet (with the carrier that proved it), or only a
 * claimed identity. Used by the tests that walk one route file with the owner,
 * a stranger's wallet and nobody signed in.
 */
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { closeStore, getRepos, getStore, initStore } from "../../db.js";
import { schema } from "@pcc/store";

export const TEST_ADMIN_KEY = "TEST_walk_admin_key";
/** Public test accounts of the local chain (31337). */
export const OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
export const STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";

export const ADMIN = { "x-admin-key": TEST_ADMIN_KEY };
export const NOBODY: Record<string, string> = {};
/** A wallet proven by an API key minted from a wallet sign-in. */
export const PROVEN = (wallet: string, carrier: "key" | "cookie" | "bearer-session" = "key") => ({
  "x-test-caller": wallet,
  "x-test-proven-wallet": wallet,
  "x-test-proof-carrier": carrier,
});
/** A key that only names a wallet or e-mail address: the identity is claimed, not proven. */
export const CLAIMED = (identity: string) => ({ "x-test-caller": identity, "x-test-api-key": "TEST_key_" + identity });

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["PCC_ADMIN_KEY", "PCC_DB_PATH", "DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH"];

export async function walkApp(...plugins: FastifyPluginAsync[]): Promise<FastifyInstance> {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
  process.env.PCC_DB_PATH = ":memory:";
  delete process.env.DATABASE_URL;
  delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
  closeStore();
  initStore({ seed: false });
  const app = Fastify({ logger: false });
  for (const name of ["operatorId", "userId", "apiKeyId", "provenWallet", "provenWalletVia", "provenWalletCarrier"]) {
    app.decorateRequest(name, null);
  }
  app.addHook("onRequest", async (req) => {
    const r = req as unknown as Record<string, unknown>;
    const claim = req.headers["x-test-caller"];
    if (typeof claim === "string") { r.operatorId = claim; r.userId = claim; }
    const key = req.headers["x-test-api-key"];
    if (typeof key === "string") r.apiKeyId = key;
    const proven = req.headers["x-test-proven-wallet"];
    if (typeof proven === "string") {
      r.provenWallet = proven;
      r.provenWalletVia = "siwe-session";
      r.apiKeyId = r.apiKeyId ?? "TEST_key_" + proven;
    }
    const carrier = req.headers["x-test-proof-carrier"];
    if (typeof carrier === "string") r.provenWalletCarrier = carrier;
  });
  for (const p of plugins) await app.register(p);
  await app.ready();
  return app;
}

export async function closeWalkApp(app: FastifyInstance): Promise<void> {
  await app.close();
  closeStore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

export function seedKernel(id: string, operatorAddress: string): void {
  const now = new Date().toISOString();
  getRepos().kernels.insert({
    id, name: id, operatorAddress,
    location: { lat: 0, lng: 0 }, physicalAddress: "1 Test St",
    maxAssuranceTier: 2, publicKey: "pk", reputation: 0,
    totalJobsCompleted: 0, status: "online", registeredAt: now,
    lastHeartbeat: now, version: "1",
  } as Parameters<ReturnType<typeof getRepos>["kernels"]["insert"]>[0]);
}

/** A machine registration whose operator is `operatorWallet`. */
export function seedRegistration(id: string, operatorWallet: string): void {
  getRepos().registrations.insert({
    id, name: "TEST_ machine", category: "fdm", manufacturer: "TEST_", model: "TEST_",
    photos: [], capabilities: [] as never, spaceRequirements: {} as never,
    pricing: { baseCost: "0", minimum: "0", currency: "USDC" } as never,
    operator: { walletAddress: operatorWallet, displayName: "TEST_", certifications: [], trainingAcknowledgments: {} } as never,
    status: "submitted", createdAt: new Date().toISOString(),
  } as never);
}

/** A job on `kernelId` in `status`, whose one negotiation session names `buyerWallet`. */
export function seedBoughtJob(jobId: string, kernelId: string, buyerWallet: string, status = "completed"): void {
  const { db } = getStore();
  const now = new Date().toISOString();
  const capId = `cap-${kernelId}-TEST-${jobId}`;
  db.insert(schema.capabilities).values({
    id: capId, kernelId, type: "fdm", name: "TEST_", description: "", location: { lat: 0, lng: 0 },
    pricing: { currency: "USDC", baseCost: "0", minimum: "0" }, materials: [], assuranceTiers: [0], availability: {},
  } as never).run();
  db.insert(schema.jobs).values({
    id: jobId, stepId: "TEST_step", cwmId: "TEST_cwm", capabilityId: capId, kernelId, status,
    assignedDevices: [], progress: 100,
  } as never).run();
  db.insert(schema.negotiationSessions).values({
    id: `TEST-session-${jobId}`, userAgentId: buyerWallet, kernelId, capabilityType: "fdm",
    operatorConstraints: {}, createdAt: now, expiresAt: now, jobId,
  } as never).run();
}
