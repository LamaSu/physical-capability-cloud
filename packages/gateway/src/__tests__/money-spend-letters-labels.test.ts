/**
 * Letters (Lob) and labels (EasyPost) spend the server's own accounts, so each one counts against the
 * server-spend limits (services/server-spend.ts) under its own id, and only the kernel's operator, proven,
 * may order one. Walked over the real gate (siwe sign-in, apiGate, scope checker) with a stand-in for
 * each provider that counts its calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { randomUUID } from "node:crypto";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { publicOrigin } from "../services/public-origin.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { EXPLICIT_CREDENTIAL_REQUIRED } from "../auth/kernel-authority.js";
import { siweAuthPlugin } from "../auth/siwe-auth.js";
import { closeStore, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { lobRoutes } from "../routes/lob.js";
import { carrierRoutes } from "../routes/carrier.js";
import { LobClient, _setLobClientForTests, type CreateLetterParams } from "../services/lob-client.js";
import { _resetLobLetterStoreForTests, getLobLetterStore } from "../services/lob-letter-store.js";
import {
  EasyPostClient, EasyPostError, _setEasyPostClientForTests,
  type BoughtShipment, type CreateLabelParams, type CreatedShipment,
} from "../services/easypost-client.js";
import { _resetCarrierShipmentStoreForTests, getCarrierShipmentStore, initCarrierShipmentStore } from "../services/carrier-shipment-store.js";
import { computeCid, type ICidBlobStorage } from "../services/cid-blob-storage.js";
import { __resetServerSpendForTests } from "../services/server-spend.js";
import { getJobFacade, getKernelFacade } from "../facades/index.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: vi.fn() }));
vi.mock("../middleware/security-hardening.js", () => ({
  canProvision: () => true, canSiweVerify: () => true,
}));

// The local chain's public test accounts (31337).
const A = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const B = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const C = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const WEBHOOK_SECRET = "TEST_whsec_letters_labels";
const WINDOW_MS = 60_000;
type Headers = Record<string, string>;
const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });

let apps: FastifyInstance[];
let lobCalls: number;
let createCalls: number;
let buyCalls: number;
let clockOffset: number;

class STAND_IN_Lob extends LobClient {
  /** When set, the next letter is sent but its answer is lost. */
  lostAnswerOnce = false;
  override async createLetter(params: CreateLetterParams) {
    lobCalls++;
    const sent = await super.createLetter(params);
    if (this.lostAnswerOnce) {
      this.lostAnswerOnce = false;
      throw new Error("TEST_lost answer after the letter was sent");
    }
    return sent;
  }
}
let lob: STAND_IN_Lob;

function memBlobStore(): ICidBlobStorage {
  const blobs = new Map<string, Uint8Array>();
  return {
    async put(bytes, opts) {
      const cid = computeCid(bytes);
      blobs.set(cid, bytes);
      return { cid, sizeBytes: bytes.length, mediaType: opts?.mediaType ?? "application/octet-stream", backend: "local", storedAt: new Date().toISOString() };
    },
    async get(cid) { const b = blobs.get(cid); if (!b) throw new Error("not found"); return b; },
    async getRange(cid, start, end) { return (await this.get(cid)).slice(start, end); },
    async exists(cid) { return blobs.has(cid); },
  };
}

class STAND_IN_EasyPost extends EasyPostClient {
  /** When set, the first /buy is dispatched but its answer is lost. */
  ambiguousOnce = false;
  override async createShipment(params: CreateLabelParams): Promise<CreatedShipment> {
    createCalls++;
    return super.createShipment(params);
  }
  override async buyRate(c: CreatedShipment): Promise<BoughtShipment> {
    buyCalls++;
    if (this.ambiguousOnce) {
      this.ambiguousOnce = false;
      throw new EasyPostError("easypost_buy_ambiguous", null, "TEST_lost answer after dispatch");
    }
    return super.buyRate(c);
  }
}
let easypost: STAND_IN_EasyPost;

function setLimits(perCaller: number, all: number) {
  vi.stubEnv("PCC_SERVER_SPEND_PER_CALLER", String(perCaller));
  vi.stubEnv("PCC_SERVER_SPEND_ALL", String(all));
  vi.stubEnv("PCC_SERVER_SPEND_WINDOW_MS", String(WINDOW_MS));
}
function unsetLimits() {
  for (const name of ["PCC_SERVER_SPEND_PER_CALLER", "PCC_SERVER_SPEND_ALL", "PCC_SERVER_SPEND_WINDOW_MS"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
}

beforeEach(async () => {
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_NETWORK", "base-sepolia");
  vi.stubEnv("PCC_PUBLIC_URL", "https://capability.network");
  vi.stubEnv("PCC_ADMIN_KEY", `TEST_admin_${randomUUID()}`);
  vi.stubEnv("NODE_ENV", "test");
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_GATEWAY_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY",
    "POSTHOG_API_KEY", "VITE_POSTHOG_KEY", "PCC_WILDCARD_KEY_MIGRATION", "PCC_WILDCARD_KEY_KEEP_IDS",
    "PCC_WILDCARD_KEY_REVOKE_IDS", "TENANT_ENFORCE", "LOB_API_KEY", "LOB_WEBHOOK_SECRET", "EASYPOST_API_KEY"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  unsetLimits();
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  __resetServerSpendForTests();
  _resetLobLetterStoreForTests();
  _resetCarrierShipmentStoreForTests();
  initCarrierShipmentStore({});
  lobCalls = 0; createCalls = 0; buyCalls = 0; clockOffset = 0;
  lob = new STAND_IN_Lob();
  _setLobClientForTests(lob);
  easypost = new STAND_IN_EasyPost({ webhookSecret: WEBHOOK_SECRET, blobStore: memBlobStore() });
  _setEasyPostClientForTests(easypost);
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  apps = [];
  for (const [id, owner] of [["TEST_kernel-a", A], ["TEST_kernel-b", B], ["TEST_kernel-c", C]] as const) {
    const k = await getKernelFacade().register(
      { id, name: "TEST kernel", operatorAddress: owner.address, location: { lat: 0, lng: 0 }, physicalAddress: "TEST_1 Shop Way", maxAssuranceTier: 2 } as never,
      owner.address,
    );
    if (!k.success) throw new Error(`kernel register failed: ${JSON.stringify(k.error)}`);
  }
});

afterEach(async () => {
  for (const app of apps) await app.close();
  closeStore();
  __resetScopeCacheForTests();
  __resetServerSpendForTests();
  _resetLobLetterStoreForTests();
  _resetCarrierShipmentStoreForTests();
  _setLobClientForTests(undefined);
  _setEasyPostClientForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  apps.push(app);
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  await app.register(cookie, { secret: randomUUID() });
  await app.register(siweAuthPlugin);
  await app.register(apiGate);
  await app.register(scopeChecker);
  await app.register(lobRoutes);
  await app.register(carrierRoutes);
  await app.ready();
  return app;
}

/** A wallet sign-in, the key minted from it, and the session cookie alone. */
async function credentials(app: FastifyInstance, account: PrivateKeyAccount) {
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
  const token = verified.json<{ token: string }>().token;
  const minted = await app.inject({ method: "POST", url: "/api/auth/session-key", headers: bearer(token) });
  expect(minted.statusCode).toBe(201);
  return { key: bearer(minted.json<{ api_key: string }>().api_key), cookie: { cookie: `pcc_session=${app.signCookie(token)}` } as Headers };
}

let jobSeq = 0;
async function newJob(kernelId: string): Promise<string> {
  const jobId = `TEST_job-${++jobSeq}`;
  const j = await getJobFacade().submit({ jobId, stepId: "TEST_step", kernelId, capabilityId: "TEST_cap-print-mail" }, "decide");
  if (!j.success) throw new Error(`job submit failed: ${JSON.stringify(j.error)}`);
  return jobId;
}

const address = { name: "TEST Clerk", addressLine1: "TEST_60 Centre St", addressCity: "New York", addressState: "NY", addressZip: "10007" };
const letter = (jobId: string, kernelId: string) => ({ jobId, kernelId, to: address, from: address, file: "<html><body>TEST document</body></html>" });
const label = (jobId: string, kernelId: string) => ({
  jobId, kernelId, documentHash: "ab".repeat(32),
  toAddress: { name: "TEST Clerk", street1: "TEST_60 Centre St", city: "New York", state: "NY", zip: "10007" },
  fromAddress: { name: "TEST Operator", street1: "TEST_1 Shop Way", city: "San Francisco", state: "CA", zip: "94103" },
  parcel: { weightOz: 2 },
});
const sendLetter = (app: FastifyInstance, headers: Headers, body: object) =>
  app.inject({ method: "POST", url: "/api/lob/letters", headers, payload: body });
const buyLabel = (app: FastifyInstance, headers: Headers, body: object) =>
  app.inject({ method: "POST", url: "/api/carrier/shipments", headers, payload: body });

describe("a letter counts against the server-spend limits", () => {
  it("no limits set: 503 server_spend_limits_unset, no call to Lob, no record", async () => {
    const app = await buildApp();
    const a = await credentials(app, A);
    const jobId = await newJob("TEST_kernel-a");
    const res = await sendLetter(app, a.key, letter(jobId, "TEST_kernel-a"));
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "server_spend_limits_unset", spend: "mail_letter" });
    expect(lobCalls).toBe(0);
    expect(getLobLetterStore().getByJobId(jobId)).toBeUndefined();
  });

  it("per caller and for all: the caller's next one gets 429, another caller's goes out until the limit for all; a repeat takes no place; after the window it goes through", async () => {
    setLimits(1, 2);
    const app = await buildApp();
    const [a, b, c] = [await credentials(app, A), await credentials(app, B), await credentials(app, C)];
    const [a1, a2, b1, c1] = [await newJob("TEST_kernel-a"), await newJob("TEST_kernel-a"), await newJob("TEST_kernel-b"), await newJob("TEST_kernel-c")];

    expect((await sendLetter(app, a.key, letter(a1, "TEST_kernel-a"))).statusCode).toBe(201);
    expect(lobCalls).toBe(1);

    const own = await sendLetter(app, a.key, letter(a2, "TEST_kernel-a"));
    expect(own.statusCode).toBe(429);
    expect(own.json()).toMatchObject({ error: "server_spend_caller_limit", spend: "mail_letter" });
    expect(JSON.stringify(own.json()).toLowerCase()).not.toContain(A.address.toLowerCase());
    expect(getLobLetterStore().getByJobId(a2)).toBeUndefined();
    expect(lobCalls).toBe(1);

    expect((await sendLetter(app, b.key, letter(b1, "TEST_kernel-b"))).statusCode).toBe(201);
    expect(lobCalls).toBe(2);

    const shared = await sendLetter(app, c.key, letter(c1, "TEST_kernel-c"));
    expect(shared.statusCode).toBe(429);
    expect(shared.json()).toMatchObject({ error: "server_spend_shared_limit", spend: "mail_letter" });
    expect(lobCalls).toBe(2);

    // The identical repeat is answered from the stored record while every place is used.
    const repeat = await sendLetter(app, a.key, letter(a1, "TEST_kernel-a"));
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().note).toBe("already created for this jobId");
    expect(lobCalls).toBe(2);

    clockOffset += WINDOW_MS + 1;
    expect((await sendLetter(app, a.key, letter(a2, "TEST_kernel-a"))).statusCode).toBe(201);
    expect(lobCalls).toBe(3);
  });

  it("two at once for the last place: one goes out", async () => {
    setLimits(5, 1);
    const app = await buildApp();
    const [a, b] = [await credentials(app, A), await credentials(app, B)];
    const [a1, b1] = [await newJob("TEST_kernel-a"), await newJob("TEST_kernel-b")];
    const answers = await Promise.all([sendLetter(app, a.key, letter(a1, "TEST_kernel-a")), sendLetter(app, b.key, letter(b1, "TEST_kernel-b"))]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([201, 429]);
    expect(lobCalls).toBe(1);
  });

  it("a letter that was sent but not recorded is sent again while the limits are used up, and while none is set", async () => {
    setLimits(1, 1);
    const app = await buildApp();
    const [a, b] = [await credentials(app, A), await credentials(app, B)];
    const [a1, b1] = [await newJob("TEST_kernel-a"), await newJob("TEST_kernel-b")];
    lob.lostAnswerOnce = true;
    expect((await sendLetter(app, a.key, letter(a1, "TEST_kernel-a"))).statusCode).toBe(502);
    expect(getLobLetterStore().getByJobId(a1)).toBeUndefined();
    // Every place is used now: the identical retry still goes to Lob, whose idempotency key answers it.
    expect((await sendLetter(app, b.key, letter(b1, "TEST_kernel-b"))).statusCode).toBe(429);
    // A different body for the same job is refused, as it is once the letter is recorded.
    const changed = await sendLetter(app, a.key, { ...letter(a1, "TEST_kernel-a"), file: "<html><body>TEST other</body></html>" });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error).toBe("idempotency_conflict");
    expect(lobCalls).toBe(1);
    const retried = await sendLetter(app, a.key, letter(a1, "TEST_kernel-a"));
    expect(retried.statusCode).toBe(201);
    expect(lobCalls).toBe(2);

    // And with no limits set at all.
    __resetServerSpendForTests();
    const a2 = await newJob("TEST_kernel-a");
    lob.lostAnswerOnce = true;
    expect((await sendLetter(app, a.key, letter(a2, "TEST_kernel-a"))).statusCode).toBe(502);
    unsetLimits();
    expect((await sendLetter(app, a.key, letter(a2, "TEST_kernel-a"))).statusCode).toBe(201);
    expect(lobCalls).toBe(4);
  });

  it("the key of the sign-up handle a kernel is registered under sends its letter, another handle's key does not; the administrator does", async () => {
    setLimits(5, 5);
    const app = await buildApp();
    const handle = `signup_${"a1".repeat(16)}`;
    const k = await getKernelFacade().register(
      { id: "TEST_kernel-handle", name: "TEST kernel", operatorAddress: handle, location: { lat: 0, lng: 0 }, physicalAddress: "TEST_1 Shop Way", maxAssuranceTier: 2 } as never,
      handle,
    );
    if (!k.success) throw new Error(`kernel register failed: ${JSON.stringify(k.error)}`);
    const [h1, h2] = [await newJob("TEST_kernel-handle"), await newJob("TEST_kernel-handle")];
    const other = bearer(provisionApiKey({ operatorId: `signup_${"b2".repeat(16)}` }).rawKey);
    const refused = await sendLetter(app, other, letter(h1, "TEST_kernel-handle"));
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe("not_kernel_operator");
    expect(lobCalls).toBe(0);
    expect((await sendLetter(app, bearer(provisionApiKey({ operatorId: handle }).rawKey), letter(h1, "TEST_kernel-handle"))).statusCode).toBe(201);
    expect(lobCalls).toBe(1);
    const asAdmin = await sendLetter(app, { ...other, "x-admin-key": process.env.PCC_ADMIN_KEY! }, letter(h2, "TEST_kernel-handle"));
    expect(asAdmin.statusCode).toBe(201);
    expect(lobCalls).toBe(2);
  });

  it("a key that only names the operator gets the label's refusal, and so does the cookie alone; no letter goes out", async () => {
    setLimits(5, 5);
    const app = await buildApp();
    const a = await credentials(app, A);
    const jobId = await newJob("TEST_kernel-a");
    const named = bearer(provisionApiKey({ operatorId: A.address }).rawKey);
    const byName = await sendLetter(app, named, letter(jobId, "TEST_kernel-a"));
    expect(byName.statusCode).toBe(403);
    expect(byName.json().error).toBe("not_kernel_operator");
    const byLabel = await buyLabel(app, named, label(jobId, "TEST_kernel-a"));
    expect(byLabel.statusCode).toBe(403);
    expect(byLabel.json().error).toBe(byName.json().error);

    const byCookie = await sendLetter(app, a.cookie, letter(jobId, "TEST_kernel-a"));
    expect(byCookie.statusCode).toBe(403);
    expect(byCookie.json()).toEqual(EXPLICIT_CREDENTIAL_REQUIRED);
    expect(lobCalls).toBe(0);
    expect(createCalls).toBe(0);
    expect(getLobLetterStore().getByJobId(jobId)).toBeUndefined();
  });
});

describe("a label counts against the server-spend limits", () => {
  it("no limits set: 503 server_spend_limits_unset, no call to EasyPost, no reservation", async () => {
    const app = await buildApp();
    const a = await credentials(app, A);
    const jobId = await newJob("TEST_kernel-a");
    const res = await buyLabel(app, a.key, label(jobId, "TEST_kernel-a"));
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "server_spend_limits_unset", spend: "carrier_label" });
    expect(createCalls + buyCalls).toBe(0);
    expect(getCarrierShipmentStore().getByJobId(jobId)).toBeUndefined();
  });

  it("per caller and for all; a refusal leaves no reservation and goes through after the window; a repeat takes no place", async () => {
    setLimits(1, 2);
    const app = await buildApp();
    const [a, b, c] = [await credentials(app, A), await credentials(app, B), await credentials(app, C)];
    const [a1, a2, b1, c1] = [await newJob("TEST_kernel-a"), await newJob("TEST_kernel-a"), await newJob("TEST_kernel-b"), await newJob("TEST_kernel-c")];

    expect((await buyLabel(app, a.key, label(a1, "TEST_kernel-a"))).statusCode).toBe(201);
    expect(buyCalls).toBe(1);
    const own = await buyLabel(app, a.key, label(a2, "TEST_kernel-a"));
    expect(own.statusCode).toBe(429);
    expect(own.json()).toMatchObject({ error: "server_spend_caller_limit", spend: "carrier_label" });
    expect(getCarrierShipmentStore().getByJobId(a2)).toBeUndefined();
    expect((await buyLabel(app, b.key, label(b1, "TEST_kernel-b"))).statusCode).toBe(201);
    const shared = await buyLabel(app, c.key, label(c1, "TEST_kernel-c"));
    expect(shared.statusCode).toBe(429);
    expect(shared.json()).toMatchObject({ error: "server_spend_shared_limit", spend: "carrier_label" });
    expect(createCalls).toBe(2);
    expect(buyCalls).toBe(2);

    const repeat = await buyLabel(app, a.key, label(a1, "TEST_kernel-a"));
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().note).toBe("already bought for this jobId");
    expect(buyCalls).toBe(2);

    clockOffset += WINDOW_MS + 1;
    expect((await buyLabel(app, a.key, label(a2, "TEST_kernel-a"))).statusCode).toBe(201);
    expect(buyCalls).toBe(3);
  });

  it("a purchase that was sent is finished while the limits are used up, and while none is set", async () => {
    setLimits(1, 1);
    const app = await buildApp();
    const [a, b] = [await credentials(app, A), await credentials(app, B)];
    const [a1, b1] = [await newJob("TEST_kernel-a"), await newJob("TEST_kernel-b")];
    easypost.ambiguousOnce = true;
    const first = await buyLabel(app, a.key, label(a1, "TEST_kernel-a"));
    expect(first.statusCode).toBe(502);
    expect(getCarrierShipmentStore().getByJobId(a1)!.status).toBe("buy_in_flight");
    // Every place is used now: the lookup and finish still go through.
    expect((await buyLabel(app, b.key, label(b1, "TEST_kernel-b"))).statusCode).toBe(429);
    const recovered = await buyLabel(app, a.key, label(a1, "TEST_kernel-a"));
    expect(recovered.statusCode).toBe(201);
    expect(recovered.json().note).toContain("recovered a dispatched purchase");
    expect(buyCalls).toBe(1);

    // And with no limits set at all.
    __resetServerSpendForTests();
    const [a2] = [await newJob("TEST_kernel-a")];
    easypost.ambiguousOnce = true;
    expect((await buyLabel(app, a.key, label(a2, "TEST_kernel-a"))).statusCode).toBe(502);
    unsetLimits();
    const unset = await buyLabel(app, a.key, label(a2, "TEST_kernel-a"));
    expect(unset.statusCode).toBe(201);
    expect(unset.json().note).toContain("recovered a dispatched purchase");
    expect(buyCalls).toBe(2);
  });

  it("two at once for the last place: one goes out", async () => {
    setLimits(5, 1);
    const app = await buildApp();
    const [a, b] = [await credentials(app, A), await credentials(app, B)];
    const [a1, b1] = [await newJob("TEST_kernel-a"), await newJob("TEST_kernel-b")];
    const answers = await Promise.all([buyLabel(app, a.key, label(a1, "TEST_kernel-a")), buyLabel(app, b.key, label(b1, "TEST_kernel-b"))]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([201, 429]);
    expect(buyCalls).toBe(1);
    expect(createCalls).toBe(1);
  });
});
