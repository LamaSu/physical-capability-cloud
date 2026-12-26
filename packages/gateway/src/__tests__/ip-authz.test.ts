import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicOrigin } from "../services/public-origin.js";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { schema, sql } from "@pcc/store";
import { getLicensingEngine, resetStoryIPService, StoryIPService } from "@pcc/contracts";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { __resetNonceLimitsForTests, siweAuthPlugin } from "../auth/siwe-auth.js";
import { closeStore, getRepos, getStore, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { kernelRoutes } from "../routes/kernels.js";
import { capabilityRoutes } from "../routes/capabilities.js";
import { ipRoutes } from "../routes/ip.js";
import { walletsRoutes } from "../routes/wallets.js";
import { CONSENT_SHA256 } from "../services/wallet-links/consent.js";
import { EVM_A, EVM_B } from "./helpers/kernel-registration-fixture.js";

vi.mock("../services/posthog-service.js", () => ({ trackServerEvent: vi.fn() }));
vi.mock("../middleware/security-hardening.js", () => ({ canProvision: () => true, canSiweVerify: () => true }));

const OWNER = EVM_A.address.toLowerCase();
const OTHER = EVM_B.address.toLowerCase();
const ADMIN_SECRET = "n10a-admin-secret";
const READ_MARKER = "N10A-READ-FAILURE-MARKER";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
// Literal expectations keep these cells independent of the new ownership module, including red-before.
const bodies = {
  authentication_required: { error: "authentication_required", message: "This operator action needs an API key or a signed-in wallet." },
  explicit_credential_required: { error: "explicit_credential_required", message: "This decision needs an API key or a session key in the Authorization header; the sign-in cookie alone can't authorize it." },
  ip_owner_unknown: { error: "ip_owner_unknown", message: "No owner is recorded for this IP, so no one can change it, the gateway admin included." },
  wallet_proof_required: { error: "wallet_proof_required", message: "This IP action needs a proven wallet. Sign in with the wallet, then send a session key or the session token in the Authorization header." },
  not_kernel_operator: { error: "not_kernel_operator", message: "Only the recorded operator of this kernel can register its IP." },
  not_ip_owner: { error: "not_ip_owner", message: "Only the recorded owner of this IP can set its licensing terms." },
  designer_must_be_owner: { error: "designer_must_be_owner", message: "designerAddress must be the recorded owner of this IP." },
  operator_must_be_owner: { error: "operator_must_be_owner", message: "operatorAddress must be the recorded operator of this job's kernel." },
  not_parent_owner: { error: "not_parent_owner", message: "The parent IP's recorded owner is not this job's operator." },
  capability_not_found: { error: "capability_not_found", message: "No capability with this id is recorded, so it can't be registered as an IP." },
  job_not_found: { error: "job_not_found", message: "No job with this id is recorded." },
  capability_kernel_mismatch: { error: "capability_kernel_mismatch", message: "capability.kernelId is not the kernel recorded for this capability." },
  parent_not_job_capability: { error: "parent_not_job_capability", message: "parentIpId must be the IP registered for this job's own capability." },
  already_registered: { error: "already_registered", message: "This is already registered, or its registration is in progress." },
  registration_not_recorded: { error: "registration_not_recorded", message: "The gateway couldn't record this IP registration, so it doesn't count as registered. Try again." },
  derivative_not_recorded: { error: "derivative_not_recorded", message: "The gateway couldn't record this job's derivative link, so it doesn't count as registered. Try again." },
  read_failed: { error: "read_failed", message: "The gateway couldn't read the records that say who owns this IP. Try again shortly." },
  capability_fields_required: { error: "designerAddress and designerName are required" },
  job_fields_required: { error: "parentIpId, jobId, evidenceBundleHash, operatorAddress, and operatorName are required" },
  terms_fields_required: { error: "ipId and designerAddress are required" },
};
type Refusal = keyof typeof bodies;
const callers = ["ADMIN", "OWNER_KEY", "OWNER_BEARER", "OWNER_COOKIE", "CLAIMED", "STRANGER", "ANON"] as const;
type Caller = typeof callers[number];
const actions = ["register-capability", "register-job-evidence", "set-licensing-terms", "dispute"] as const;
type Action = typeof actions[number];
let apps: FastifyInstance[];
let logs: { level: number; msg: string; err?: { message?: string } }[];

beforeEach(() => {
  __resetNonceLimitsForTests(); // each test signs in many times from one address
  vi.stubEnv("PCC_DB_PATH", ":memory:");
  vi.stubEnv("PCC_PUBLIC_URL", "https://capability.network");
  vi.stubEnv("PCC_ADMIN_KEY", ADMIN_SECRET);
  for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_GATEWAY_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY", "POSTHOG_API_KEY", "VITE_POSTHOG_KEY", "PCC_WILDCARD_KEY_MIGRATION", "PCC_WILDCARD_KEY_KEEP_IDS", "PCC_WILDCARD_KEY_REVOKE_IDS", "CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET", "LIT_API_KEY", "PRIVY_APP_ID", "PRIVY_APP_SECRET"]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  vi.stubEnv("LIT_API_KEY", randomUUID());
  vi.stubEnv("STORY_MOCK", "true");
  resetStoryIPService();
  closeStore();
  initStore({ seed: false });
  __resetScopeCacheForTests();
  apps = [];
  logs = [];
});
afterEach(async () => {
  for (const app of apps) await app.close();
  closeStore();
  resetStoryIPService();
  __resetScopeCacheForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function buildApp(noGate = false) {
  const stream = new Writable({ write(chunk, _encoding, done) {
    for (const line of chunk.toString().split("\n")) if (line) logs.push(JSON.parse(line));
    done();
  } });
  const app = Fastify({ logger: { level: "warn", stream } });
  apps.push(app);
  if (!noGate) {
    app.decorateRequest("userId", null);
    app.decorateRequest("apiKeyId", null);
    app.decorateRequest("operatorId", null);
    await app.register(cookie, { secret: "n176-signed-session-cookie-secret" });
    await app.register(apiGate);
    await app.register(scopeChecker);
    await app.register(siweAuthPlugin);
    await app.register(kernelRoutes);
    await app.register(capabilityRoutes);
  }
  await app.register(ipRoutes);
  await app.ready();
  return app;
}
// Copy n176's real EIP-4361 nonce/signature flow; do not import another test file.
async function signIn(app: FastifyInstance, account = EVM_A) {
  const { host } = publicOrigin();
  const nonce = await app.inject({ url: "/api/auth/nonce", headers: { host } });
  expect(nonce.statusCode, nonce.body).toBe(200);
  const message = [
    `${host} wants you to sign in with your Ethereum account:`, account.address.toLowerCase(),
    "", "Sign in to PCC.", "", `URI: ${publicOrigin().origin}`, "Version: 1", "Chain ID: 84532",
    `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  const response = await app.inject({ method: "POST", url: "/api/auth/verify", headers: { host },
    payload: { message, signature: await account.signMessage({ message }) } });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ token: string }>();
}
async function credentials(app: FastifyInstance): Promise<Record<Caller, Record<string, string>>> {
  const owner = await signIn(app);
  const stranger = await signIn(app, EVM_B);
  async function key(token: string) {
    const minted = await app.inject({ method: "POST", url: "/api/auth/session-key", headers: bearer(token) });
    expect(minted.statusCode, minted.body).toBe(201);
    return bearer(minted.json<{ api_key: string }>().api_key);
  }
  return {
    ADMIN: { ...bearer(provisionApiKey({ operatorId: "n10a-admin-ops" }).rawKey), "x-admin-key": ADMIN_SECRET },
    OWNER_KEY: await key(owner.token), OWNER_BEARER: bearer(owner.token),
    OWNER_COOKIE: { cookie: `pcc_session=${app.signCookie(owner.token)}` },
    CLAIMED: bearer(provisionApiKey({ operatorId: OWNER }).rawKey), STRANGER: await key(stranger.token), ANON: {},
  };
}
async function kernel(app: FastifyInstance, headers: Record<string, string>, id = "n10a-k") {
  const res = await app.inject({ method: "POST", url: "/api/kernels", headers, payload: { id, name: "N10a recorded operator" } });
  expect(res.statusCode, res.body).toBe(201);
  return id;
}
async function capability(app: FastifyInstance, headers: Record<string, string>, kernelId: string, id = "n10a-c") {
  const payload = { id, kernelId, name: "N10a capability", type: "fdm-printer" };
  const res = await app.inject({ method: "POST", url: "/api/capabilities", headers, payload });
  expect(res.statusCode, res.body).toBe(201);
  expect(getRepos().capabilities.findById(id)).toBeDefined();
  return payload;
}
function job(kernelId: string, capabilityId: string, id = "n10a-j") {
  return getRepos().jobs.insert({ id, kernelId, capabilityId, stepId: `step-${id}`, cwmId: `cwm-${id}`, status: "completed", assignedDevices: [] });
}
const capBody = (cap: { id: string; kernelId: string; name: string; type: string }, designerAddress = OWNER) => ({ capability: cap, designerAddress, designerName: "Recorded designer" });
const jobBody = (parentIpId: string, jobId = "n10a-j", operatorAddress = OWNER) => ({ parentIpId, jobId, operatorAddress, operatorName: "Recorded operator", evidenceBundleHash: "sha256:n10a" });
const termsBody = (ipId: string, designerAddress = OWNER) => ({ ipId, designerAddress, autoLicense: {
  minRevSharePercent: 5, minAssuranceTier: 0, allowedCapabilityTypes: ["fdm-printer"], allowedKinds: ["base"],
  cloneThreshold: 0.9, derivativeThreshold: 0.9, commercialUse: true, allowedRegions: ["US"],
}, standingOffers: [], defaultRevShare: 5, allowSubDerivatives: true, derivativeDecayRate: 0.5 });
const disputeBody = { evidenceHash: "sha256:disputed", reason: "N10a evidence disputed" };
async function register(app: FastifyInstance, headers: Record<string, string>, cap: Parameters<typeof capBody>[0], designer = OWNER) {
  const res = await app.inject({ method: "POST", url: "/api/ip/register-capability", headers, payload: capBody(cap, designer) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ registration: { ipId: string } }>().registration.ipId;
}
async function owned() {
  const app = await buildApp();
  const headers = await credentials(app);
  const k = await kernel(app, headers.OWNER_KEY);
  const cap = await capability(app, headers.OWNER_KEY, k);
  job(k, cap.id);
  const ip = await register(app, headers.OWNER_KEY, cap);
  const derivative = await app.inject({ method: "POST", url: "/api/ip/register-job-evidence", headers: headers.OWNER_KEY, payload: jobBody(ip) });
  expect(derivative.statusCode, derivative.body).toBe(200);
  const child = derivative.json<{ link: { childIpId: string } }>().link.childIpId;
  const freshCap = await capability(app, headers.OWNER_KEY, k, "n10a-fresh-c");
  job(k, cap.id, "n10a-fresh-j");
  const terms = await app.inject({ method: "POST", url: "/api/ip/set-licensing-terms", headers: headers.OWNER_KEY, payload: { ...termsBody(ip), defaultRevShare: 7 } });
  expect(terms.statusCode, terms.body).toBe(200);
  return { app, headers, k, cap, ip, child, freshCap };
}
type Fixture = Awaited<ReturnType<typeof owned>>;
function request(f: Fixture, action: Action, ip = f.ip): { url: string; payload: Record<string, unknown> } {
  if (action === "register-capability") return { url: "/api/ip/register-capability", payload: capBody(f.freshCap) };
  if (action === "register-job-evidence") return { url: "/api/ip/register-job-evidence", payload: jobBody(f.ip, "n10a-fresh-j") };
  if (action === "set-licensing-terms") return { url: "/api/ip/set-licensing-terms", payload: termsBody(ip) };
  return { url: `/api/ip/${ip}/dispute`, payload: disputeBody };
}
function spies() {
  return [vi.spyOn(StoryIPService.prototype, "registerCapabilityAsIP"), vi.spyOn(StoryIPService.prototype, "registerJobAsDerivative"),
    vi.spyOn(StoryIPService.prototype, "raiseDispute"), vi.spyOn(getLicensingEngine(), "setTerms")];
}
function counts() {
  return { registrations: getRepos().story.listIpRegistrations().length,
    links: getStore().db.select().from(schema.storyDerivativeLinks).all().length };
}
function expectWarning(message: string, marker: string) {
  const warnings = logs.filter(log => log.level === 40);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({ level: 40, msg: message, err: { message: marker } });
}
async function refuse(f: Fixture, caller: Caller, action: Action, error: Refusal | "api_key_required", status = 403, req = request(f, action)) {
  const calls = spies();
  const calledBefore = calls.map(spy => spy.mock.calls.length);
  const before = counts();
  const termsUrl = `/api/ip/${String(req.payload.ipId ?? f.ip)}/licensing-terms`;
  const prior = action === "set-licensing-terms" ? await f.app.inject({ url: termsUrl, headers: f.headers.OWNER_KEY }) : null;
  const res = await f.app.inject({ method: "POST", ...req, headers: f.headers[caller] });
  expect(res.statusCode, res.body).toBe(status);
  if (error === "api_key_required") expect(res.json().error).toBe("api_key_required");
  else expect(res.json()).toEqual(bodies[error]);
  calls.forEach((spy, i) => expect(spy).toHaveBeenCalledTimes(calledBefore[i]));
  expect(counts()).toEqual(before);
  if (prior) {
    const after = await f.app.inject({ url: termsUrl, headers: f.headers.OWNER_KEY });
    expect(after.statusCode).toBe(prior.statusCode);
    expect(after.json()).toEqual(prior.json());
  }
  return res;
}
function recordIp(ipId: string, capabilityId: string | null) {
  getRepos().story.insertIpRegistration({ ipId, capabilityId, nftTokenId: "1", licenseTermsId: "1", txHash: "0xfixture", csdUrl: "pcc://fixture", chain: "story-aeneid", registeredAt: new Date().toISOString() });
}
function recordLink(parentIpId: string, childIpId: string, jobId: string | null) {
  getRepos().story.insertDerivativeLink({ id: randomUUID(), parentIpId, childIpId, jobId, licenseTokenId: "1", evidenceBundleHash: "sha256:fixture", txHash: "0xfixture", linkedAt: new Date().toISOString() });
}

describe("A1 owned-IP caller matrix (S1)", () => {
  it.each(callers.flatMap(caller => actions.map(action => ({ caller, action }))))("$caller / $action", async ({ caller, action }) => {
    const f = await owned();
    if (caller === "ANON") return void await refuse(f, caller, action, "api_key_required", 401);
    if (caller === "OWNER_COOKIE") return void await refuse(f, caller, action, "explicit_credential_required");
    if (caller === "CLAIMED" || (caller === "ADMIN" && action === "dispute")) return void await refuse(f, caller, action, "wallet_proof_required");
    if (caller === "STRANGER" && action !== "dispute") return void await refuse(f, caller, action, action === "set-licensing-terms" ? "not_ip_owner" : "not_kernel_operator");
    const res = await f.app.inject({ method: "POST", ...request(f, action), headers: f.headers[caller] });
    expect(res.statusCode, res.body).toBe(200);
    if (action === "dispute") expect(res.json().raisedBy).toBe(caller === "STRANGER" ? OTHER : OWNER);
  });
  it.each(["set-licensing-terms", "dispute"] as const)("owned derivative / %s", async action => {
    const f = await owned();
    const res = await f.app.inject({ method: "POST", ...request(f, action, f.child), headers: f.headers.OWNER_KEY });
    expect(res.statusCode, res.body).toBe(200);
    if (action === "dispute") expect(res.json().raisedBy).toBe(OWNER);
  });
});

describe("A2 ownerless-IP caller matrix", () => {
  const states = ["S2-null-capability", "S3-zero", "S3-empty", "S4-non-wallet", "S5-capability-gone", "S6-null-job", "S6-two-links", "unknown", "S6-job-gone", "kernel-gone"] as const;
  const cells = states.flatMap(state => actions.filter(action =>
    action === "set-licensing-terms" || action === "dispute" || ["S3-zero", "S3-empty", "S4-non-wallet"].includes(state),
  ).flatMap(action => (["ADMIN", "OWNER_KEY", "CLAIMED", "STRANGER", "OWNER_COOKIE", "ANON"] as const).map(caller => ({ state, action, caller }))));
  it.each(cells)("$state / $caller / $action", async ({ state, caller, action }) => {
    const f = await owned();
    let ip = "0x3333333333333333333333333333333333333333";
    if (state === "S2-null-capability") recordIp(ip, null);
    else if (state === "S3-zero" || state === "S3-empty" || state === "S4-non-wallet") {
      getRepos().kernels.update(f.k, { operatorAddress: state === "S3-zero" ? "0x0000000000000000000000000000000000000000" : state === "S3-empty" ? "" : "ops-team" });
      ip = f.ip;
    } else if (state === "S5-capability-gone" || state === "kernel-gone" || state === "S6-job-gone") {
      getStore().db.run(sql`PRAGMA foreign_keys = OFF`);
      try {
        if (state === "S5-capability-gone") recordIp(ip, "n10a-no-capability");
        else if (state === "S6-job-gone") recordLink(f.ip, ip, "n10a-no-job");
        else { getStore().db.run(sql`DELETE FROM shop_kernels WHERE id = ${f.k}`); ip = f.ip; }
      } finally { getStore().db.run(sql`PRAGMA foreign_keys = ON`); }
    } else if (state === "S6-null-job") recordLink(f.ip, ip, null);
    else if (state === "S6-two-links") { recordLink(f.ip, ip, "n10a-j"); recordLink(f.ip, ip, "n10a-fresh-j"); }
    const error = caller === "ANON" ? "api_key_required" : caller === "OWNER_COOKIE" ? "explicit_credential_required" : "ip_owner_unknown";
    await refuse(f, caller, action, error, caller === "ANON" ? 401 : 403, request(f, action, ip));
  });
});

describe("A3 required records", () => {
  it.each(["capability_not_found", "capability_kernel_mismatch", "job_not_found"] as const)("%s", async error => {
    const f = await owned();
    const action = error === "job_not_found" ? "register-job-evidence" : "register-capability";
    const req = error === "job_not_found" ? { url: "/api/ip/register-job-evidence", payload: jobBody(f.ip, "missing-job") }
      : { url: "/api/ip/register-capability", payload: capBody({ ...f.freshCap, ...(error === "capability_not_found" ? { id: "missing-cap" } : { kernelId: "body-kernel" }) }) };
    await refuse(f, "OWNER_KEY", action, error, error === "capability_kernel_mismatch" ? 409 : 404, req);
  });
});

describe("A4 once-only registrations", () => {
  it.each(["register-capability", "register-job-evidence"] as const)("%s / sequential duplicate", async action => {
    const f = await owned();
    const spy = vi.spyOn(StoryIPService.prototype, action === "register-capability" ? "registerCapabilityAsIP" : "registerJobAsDerivative");
    const before = counts();
    const first = await f.app.inject({ method: "POST", ...request(f, action), headers: f.headers.OWNER_KEY });
    expect(first.statusCode, first.body).toBe(200);
    await refuse(f, "OWNER_KEY", action, "already_registered", 409);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(counts()).toEqual({ registrations: before.registrations + (action === "register-capability" ? 1 : 0), links: before.links + (action === "register-job-evidence" ? 1 : 0) });
    if (action === "register-capability") expect(getRepos().story.listIpRegistrations().filter(row => row.capabilityId === f.freshCap.id)).toHaveLength(1);
    else expect(getRepos().story.findDerivativeLinksByJob("n10a-fresh-j")).toHaveLength(1);
  });
  it.each(["register-capability", "register-job-evidence"] as const)("%s / concurrent duplicate", async action => {
    const f = await owned();
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const method = action === "register-capability" ? "registerCapabilityAsIP" : "registerJobAsDerivative";
    const original = StoryIPService.prototype[method];
    let entries = 0;
    const spy = vi.spyOn(StoryIPService.prototype, method).mockImplementation(async function (this: StoryIPService, ...args: unknown[]) {
      entered();
      // A missing in-flight guard must fail promptly rather than leave both requests waiting.
      if (++entries > 1) release();
      await barrier;
      return Reflect.apply(original, this, args);
    });
    const before = counts();
    // .then starts light-my-request's lazy promise before the barrier is observed.
    const first = f.app.inject({ method: "POST", ...request(f, action), headers: f.headers.OWNER_KEY }).then(res => res);
    await started;
    const second = f.app.inject({ method: "POST", ...request(f, action), headers: f.headers.OWNER_KEY }).then(res => res);
    try {
      const refused = await second;
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toEqual(bodies.already_registered);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(counts()).toEqual(before);
    } finally { release(); }
    const results = await Promise.all([first, second]);
    expect(results.map(res => res.statusCode).sort()).toEqual([200, 409]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(counts()).toEqual({ registrations: before.registrations + (action === "register-capability" ? 1 : 0), links: before.links + (action === "register-job-evidence" ? 1 : 0) });
  });
});

describe("A5 body addresses and parent ownership", () => {
  it.each((["OWNER_KEY", "ADMIN"] as const).flatMap(caller => (["register-capability", "set-licensing-terms"] as const).map(action => ({ caller, action }))))("$caller / $action / designer must be owner", async ({ caller, action }) => {
    const f = await owned();
    const req = request(f, action);
    req.payload.designerAddress = OTHER;
    await refuse(f, caller, action, "designer_must_be_owner", 403, req);
  });
  it.each(["OWNER_KEY", "ADMIN"] as const)("%s / operator must be owner", async caller => {
    const f = await owned();
    await refuse(f, caller, "register-job-evidence", "operator_must_be_owner", 403, { url: "/api/ip/register-job-evidence", payload: jobBody(f.ip, "n10a-fresh-j", OTHER) });
  });
  it("another IP of the same owner is not the job's capability parent", async () => {
    const f = await owned();
    const otherIp = await register(f.app, f.headers.OWNER_KEY, f.freshCap);
    await refuse(f, "OWNER_KEY", "register-job-evidence", "parent_not_job_capability", 409, { url: "/api/ip/register-job-evidence", payload: jobBody(otherIp, "n10a-fresh-j") });
  });
  it("a job's kernel operator must also own its capability parent", async () => {
    const f = await owned();
    const k = await kernel(f.app, f.headers.STRANGER, "n10a-other-k");
    const cap = await capability(f.app, f.headers.STRANGER, k, "n10a-other-c");
    const parentIp = await register(f.app, f.headers.STRANGER, cap, OTHER);
    job(f.k, cap.id, "n10a-cross-kernel-j");
    await refuse(f, "OWNER_KEY", "register-job-evidence", "not_parent_owner", 403, { url: "/api/ip/register-job-evidence", payload: jobBody(parentIp, "n10a-cross-kernel-j") });
  });
});

describe("A6 registrations require recorded rows", () => {
  it.each(["register-capability", "register-job-evidence"] as const)("%s / failed insert hides result and retry succeeds", async action => {
    const f = await owned();
    const marker = "N10A-INSERT-FAILURE-MARKER";
    const before = counts();
    const persist = action === "register-capability" ? vi.spyOn(getRepos().story, "insertIpRegistration") : vi.spyOn(getRepos().story, "insertDerivativeLink");
    persist.mockImplementationOnce(() => { throw new Error(marker); });
    const res = await f.app.inject({ method: "POST", ...request(f, action), headers: f.headers.OWNER_KEY });
    expect(res.statusCode, res.body).toBe(500);
    expect(res.json()).toEqual(bodies[action === "register-capability" ? "registration_not_recorded" : "derivative_not_recorded"]);
    expect(res.body).not.toContain(marker);
    expectWarning(action === "register-capability" ? "ip register-capability: registration row not recorded" : "ip register-job-evidence: derivative link not recorded", marker);
    expect(counts()).toEqual(before);
    if (action === "register-capability") {
      const get = await f.app.inject({ url: `/api/ip/capability/${f.freshCap.id}`, headers: f.headers.OWNER_KEY });
      expect(get.statusCode, get.body).toBe(404);
      expect(get.json()).toEqual({ error: "ip_registration_not_found" });
    }
    persist.mockRestore();
    const retry = await f.app.inject({ method: "POST", ...request(f, action), headers: f.headers.OWNER_KEY });
    expect(retry.statusCode, retry.body).toBe(200);
    if (action === "register-capability") expect(getRepos().story.findIpByCapabilityId(f.freshCap.id)).toBeDefined();
    else expect(getRepos().story.findDerivativeLinksByJob("n10a-fresh-j")).toHaveLength(1);
  });
  it.each(["register-capability", "register-job-evidence"] as const)("%s / falsy insert is not recorded", async action => {
    const f = await owned();
    const persist = action === "register-capability" ? vi.spyOn(getRepos().story, "insertIpRegistration") : vi.spyOn(getRepos().story, "insertDerivativeLink");
    persist.mockReturnValueOnce(undefined);
    const before = counts();
    const res = await f.app.inject({ method: "POST", ...request(f, action), headers: f.headers.OWNER_KEY });
    expect(res.statusCode, res.body).toBe(500);
    expect(res.json()).toEqual(bodies[action === "register-capability" ? "registration_not_recorded" : "derivative_not_recorded"]);
    expect(counts()).toEqual(before);
  });
  it("GET capability confirms that the recorded row names the requested capability", async () => {
    const f = await owned();
    vi.spyOn(StoryIPService.prototype, "getIPRegistration").mockResolvedValueOnce({ ipId: f.ip } as Awaited<ReturnType<StoryIPService["getIPRegistration"]>>);
    const res = await f.app.inject({ url: `/api/ip/capability/${f.freshCap.id}`, headers: f.headers.OWNER_KEY });
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toEqual({ error: "ip_registration_not_found" });
  });
});

describe("A7 store reads fail closed", () => {
  async function readFailedWithoutChanges(f: Fixture, action: Action) {
    const termsUrl = `/api/ip/${f.ip}/licensing-terms`;
    const prior = await f.app.inject({ url: termsUrl, headers: f.headers.OWNER_KEY });
    expect(prior.statusCode, prior.body).toBe(200);
    const res = await refuse(f, "OWNER_KEY", action, "read_failed", 503);
    expect(res.body).not.toContain(READ_MARKER);
    const after = await f.app.inject({ url: termsUrl, headers: f.headers.OWNER_KEY });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json()).toEqual(prior.json());
  }
  it("capabilities.findById / register-capability", async () => {
    const f = await owned();
    vi.spyOn(getRepos().capabilities, "findById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    const res = await refuse(f, "OWNER_KEY", "register-capability", "read_failed", 503);
    expect(res.body).not.toContain(READ_MARKER);
    expectWarning("ip register-capability: capability read failed", READ_MARKER);
  });
  it("story.findIpById / set-licensing-terms", async () => {
    const f = await owned();
    vi.spyOn(getRepos().story, "findIpById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    const res = await refuse(f, "OWNER_KEY", "set-licensing-terms", "read_failed", 503);
    expect(res.body).not.toContain(READ_MARKER);
    expectWarning("ip set-licensing-terms: owner read failed", READ_MARKER);
  });
  it("confirm story.findIpById / GET capability", async () => {
    const f = await owned();
    const before = counts();
    vi.spyOn(getRepos().story, "findIpById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    const res = await f.app.inject({ url: `/api/ip/capability/${f.cap.id}`, headers: f.headers.OWNER_KEY });
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json()).toEqual(bodies.read_failed);
    expect(res.body).not.toContain(READ_MARKER);
    expectWarning("ip GET capability: registration read failed", READ_MARKER);
    expect(counts()).toEqual(before);
  });
  it("kernels.findById / register-capability", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().kernels, "findById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-capability");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-capability: kernel read failed", READ_MARKER);
  });
  it("kernels.findById / register-job-evidence", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().kernels, "findById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-job-evidence");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-job-evidence: kernel read failed", READ_MARKER);
  });
  it("story.findIpByCapabilityId / register-capability", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().story, "findIpByCapabilityId").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-capability");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-capability: registration read failed", READ_MARKER);
    read.mockRestore();
    const retry = await f.app.inject({ method: "POST", ...request(f, "register-capability"), headers: f.headers.OWNER_KEY });
    expect(retry.statusCode, retry.body).toBe(200);
  });
  it("jobs.findById / register-job-evidence", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().jobs, "findById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-job-evidence");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-job-evidence: job read failed", READ_MARKER);
  });
  it("story.findIpByCapabilityId / register-job-evidence", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().story, "findIpByCapabilityId").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-job-evidence");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-job-evidence: parent IP read failed", READ_MARKER);
  });
  it("story.findIpById / register-job-evidence parent owner", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().story, "findIpById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-job-evidence");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-job-evidence: parent owner read failed", READ_MARKER);
  });
  it("story.findDerivativeLinksByJob / register-job-evidence", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().story, "findDerivativeLinksByJob").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "register-job-evidence");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip register-job-evidence: derivative link read failed", READ_MARKER);
    read.mockRestore();
    const retry = await f.app.inject({ method: "POST", ...request(f, "register-job-evidence"), headers: f.headers.OWNER_KEY });
    expect(retry.statusCode, retry.body).toBe(200);
  });
  it("story.findIpById / dispute", async () => {
    const f = await owned();
    const read = vi.spyOn(getRepos().story, "findIpById").mockImplementationOnce(() => { throw new Error(READ_MARKER); });
    await readFailedWithoutChanges(f, "dispute");
    expect(read).toHaveBeenCalledTimes(1);
    expectWarning("ip dispute: owner read failed", READ_MARKER);
  });
});

describe("A8 anonymous writes without a gate", () => {
  it.each(actions)("%s / authentication required", async action => {
    const app = await buildApp(true);
    const calls = spies();
    const before = counts();
    const ip = "0x1111111111111111111111111111111111111111";
    const payload = action === "register-capability" ? capBody({ id: "c", name: "C", type: "fdm-printer", kernelId: "k" })
      : action === "register-job-evidence" ? jobBody(ip) : action === "set-licensing-terms" ? termsBody(ip) : disputeBody;
    const url = action === "dispute" ? `/api/ip/${ip}/dispute` : `/api/ip/${action}`;
    const prior = action === "set-licensing-terms" ? await app.inject({ url: `/api/ip/${ip}/licensing-terms` }) : null;
    const res = await app.inject({ method: "POST", url, payload });
    expect(res.statusCode, res.body).toBe(401);
    expect(res.json()).toEqual(bodies.authentication_required);
    calls.forEach(spy => expect(spy).not.toHaveBeenCalled());
    expect(counts()).toEqual(before);
    if (prior) expect((await app.inject({ url: `/api/ip/${ip}/licensing-terms` })).json()).toEqual(prior.json());
  });
});

describe("A9 mixed-case recorded owner (S7)", () => {
  it.each([EVM_A.address, OWNER])("designer %s is accepted and Story receives lowercase", async designer => {
    const f = await owned();
    getRepos().kernels.update(f.k, { operatorAddress: EVM_A.address });
    const spy = vi.spyOn(StoryIPService.prototype, "registerCapabilityAsIP");
    await register(f.app, f.headers.OWNER_KEY, f.freshCap, designer);
    expect(spy).toHaveBeenCalledWith(f.freshCap, expect.objectContaining({ designerAddress: OWNER }));
  });
});

describe("A10 E24 claimed kernel owner needs wallet proof", () => {
  it("CLAIMED records EVM_A; only the proven OWNER_KEY acts on all four writes", async () => {
    const app = await buildApp();
    const headers = await credentials(app);
    const k = await kernel(app, headers.CLAIMED);
    expect(getRepos().kernels.findById(k)?.operatorAddress).toBe(OWNER);
    const cap = await capability(app, headers.CLAIMED, k);
    job(k, cap.id);
    const f: Fixture = { app, headers, k, cap, freshCap: cap, ip: "0x4444444444444444444444444444444444444444", child: "" };
    await refuse(f, "CLAIMED", "register-capability", "wallet_proof_required");
    f.ip = await register(app, headers.OWNER_KEY, cap);
    const req = { url: "/api/ip/register-job-evidence", payload: jobBody(f.ip) };
    await refuse(f, "CLAIMED", "register-job-evidence", "wallet_proof_required", 403, req);
    const derivative = await app.inject({ method: "POST", ...req, headers: headers.OWNER_KEY });
    expect(derivative.statusCode, derivative.body).toBe(200);
    await refuse(f, "CLAIMED", "set-licensing-terms", "wallet_proof_required");
    const terms = await app.inject({ method: "POST", ...request(f, "set-licensing-terms"), headers: headers.OWNER_KEY });
    expect(terms.statusCode, terms.body).toBe(200);
    await refuse(f, "CLAIMED", "dispute", "wallet_proof_required");
    const dispute = await app.inject({ method: "POST", ...request(f, "dispute"), headers: headers.OWNER_KEY });
    expect(dispute.statusCode, dispute.body).toBe(200);
    expect(dispute.json().raisedBy).toBe(OWNER);
  });
});

describe("A11 E24b capability creator and admin act for the recorded operator", () => {
  it("ADMIN creates C2 on the owner's kernel (a stranger cannot); OWNER_KEY and ADMIN act for EVM_A", async () => {
    const f = await owned();
    const refused = await f.app.inject({ method: "POST", url: "/api/capabilities", headers: f.headers.STRANGER, payload: { id: "n10a-c2", kernelId: f.k, type: "fdm" } });
    // A stranger gets the answer for a kernel that is not registered.
    expect(refused.statusCode, refused.body).toBe(404);
    expect(refused.json().error).toBe("kernel_not_found");
    const c2 = await capability(f.app, f.headers.ADMIN, f.k, "n10a-c2");
    for (const designer of [OTHER, OWNER]) await refuse(f, "STRANGER", "register-capability", "not_kernel_operator", 403, { url: "/api/ip/register-capability", payload: capBody(c2, designer) });
    const ip = await register(f.app, f.headers.OWNER_KEY, c2);
    const spy = vi.spyOn(StoryIPService.prototype, "registerCapabilityAsIP");
    await register(f.app, f.headers.ADMIN, f.freshCap, EVM_A.address);
    expect(spy).toHaveBeenLastCalledWith(f.freshCap, expect.objectContaining({ designerAddress: OWNER }));
    await refuse(f, "STRANGER", "set-licensing-terms", "not_ip_owner", 403, request(f, "set-licensing-terms", ip));
    const terms = await f.app.inject({ method: "POST", url: "/api/ip/set-licensing-terms", headers: f.headers.ADMIN, payload: termsBody(ip, EVM_A.address) });
    expect(terms.statusCode, terms.body).toBe(200);
    const get = await f.app.inject({ url: `/api/ip/${ip}/licensing-terms`, headers: f.headers.OWNER_KEY });
    expect(get.statusCode).toBe(200);
    expect(get.json().terms.designerAddress).toBe(OWNER);
  });
});

describe("A12 a self-link:device proof is not an owner proof", () => {
  async function linked(role?: "device" | "agent") {
    const app = Fastify({ logger: false });
    apps.push(app);
    app.decorateRequest("userId", null);
    app.decorateRequest("apiKeyId", null);
    app.decorateRequest("operatorId", null);
    await app.register(cookie, { secret: "n176-signed-session-cookie-secret" });
    await app.register(siweAuthPlugin);
    await app.register(apiGate);
    await app.register(scopeChecker);
    await app.register(capabilityRoutes);
    await app.register(kernelRoutes);
    await app.register(walletsRoutes);
    await app.register(ipRoutes);
    await app.ready();

    const headers = await credentials(app);
    const k = await kernel(app, headers.OWNER_KEY);
    const cap = await capability(app, headers.OWNER_KEY, k);
    const ip = await register(app, headers.OWNER_KEY, cap);
    const freshCap = await capability(app, headers.OWNER_KEY, k, "n10a-fresh-c");
    job(k, cap.id, "n10a-fresh-j");
    const terms = await app.inject({ method: "POST", url: "/api/ip/set-licensing-terms", headers: headers.OWNER_KEY,
      payload: { ...termsBody(ip), defaultRevShare: 7 } });
    expect(terms.statusCode, terms.body).toBe(200);
    const otherHeaders = { ...bearer(provisionApiKey({ operatorId: "n10a-linked-account" }).rawKey), "x-pcc-wallet": OWNER };
    if (role) {
      const created = await app.inject({ method: "POST", url: "/api/wallets/link-requests", headers: otherHeaders,
        payload: { keyType: "secp256k1", address: OWNER, chainId: 84532, role, label: "n10a-owner-wallet" } });
      expect(created.statusCode, created.body).toBe(201);
      const linkRequest = created.json<{ requestId: string; userCode: string; message: string }>();
      const proof = await app.inject({ method: "POST", url: `/api/wallets/link-requests/${linkRequest.requestId}/proof`, headers: otherHeaders,
        payload: { signature: await EVM_A.signMessage({ message: linkRequest.message }) } });
      expect(proof.statusCode, proof.body).toBe(200);
      expect(proof.json()).toEqual({ status: "awaiting_approval" });
      const approved = await app.inject({ method: "POST", url: `/api/wallets/link-requests/${linkRequest.requestId}/approve`, headers: otherHeaders,
        payload: { userCode: linkRequest.userCode, decision: "approve", consentSha256: CONSENT_SHA256 } });
      expect(approved.statusCode, approved.body).toBe(200);
    }
    const f: Fixture = { app, headers, k, cap, ip, child: "", freshCap };
    return { f, otherHeaders };
  }

  it.each(["register-capability", "register-job-evidence", "set-licensing-terms"] as const)("device / %s", async action => {
    const { f, otherHeaders } = await linked("device");
    const calls = spies();
    const before = counts();
    const termsUrl = `/api/ip/${f.ip}/licensing-terms`;
    const prior = await f.app.inject({ url: termsUrl, headers: otherHeaders });
    expect(prior.statusCode, prior.body).toBe(200);
    const res = await f.app.inject({ method: "POST", ...request(f, action), headers: otherHeaders });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toEqual(bodies[action === "set-licensing-terms" ? "not_ip_owner" : "not_kernel_operator"]);
    calls.forEach(spy => expect(spy).not.toHaveBeenCalled());
    expect(counts()).toEqual(before);
    const after = await f.app.inject({ url: termsUrl, headers: otherHeaders });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json()).toEqual(prior.json());
  });
  it("device / dispute", async () => {
    const { f, otherHeaders } = await linked("device");
    const spy = vi.spyOn(StoryIPService.prototype, "raiseDispute");
    const res = await f.app.inject({ method: "POST", ...request(f, "dispute"), headers: otherHeaders });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ dispute: expect.any(Object), raisedBy: OWNER, simulated: true });
    expect(spy).toHaveBeenCalledWith(f.ip, { hash: disputeBody.evidenceHash, reason: disputeBody.reason });
  });
  it("agent control / register-capability", async () => {
    const { f, otherHeaders } = await linked("agent");
    const spy = vi.spyOn(StoryIPService.prototype, "registerCapabilityAsIP");
    const before = counts();
    const res = await f.app.inject({ method: "POST", ...request(f, "register-capability"), headers: otherHeaders });
    expect(res.statusCode, res.body).toBe(200);
    expect(spy).toHaveBeenCalledWith(f.freshCap, expect.objectContaining({ designerAddress: OWNER }));
    expect(counts()).toEqual({ ...before, registrations: before.registrations + 1 });
  });
  it("no link control / register-capability", async () => {
    const { f, otherHeaders } = await linked();
    const calls = spies();
    const before = counts();
    const res = await f.app.inject({ method: "POST", ...request(f, "register-capability"), headers: otherHeaders });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toEqual(bodies.wallet_proof_required);
    calls.forEach(spy => expect(spy).not.toHaveBeenCalled());
    expect(counts()).toEqual(before);
  });
});

describe("A13 letter case on register-job-evidence", () => {
  it("checksummed operatorAddress reaches Story in lowercase", async () => {
    const f = await owned();
    const parent = getRepos().story.findIpById(f.ip)!;
    const spy = vi.spyOn(StoryIPService.prototype, "registerJobAsDerivative");
    const before = counts();
    const res = await f.app.inject({ method: "POST", url: "/api/ip/register-job-evidence", headers: f.headers.OWNER_KEY,
      payload: jobBody(parent.ipId, "n10a-fresh-j", EVM_A.address) });
    expect(res.statusCode, res.body).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(parent.ipId, expect.objectContaining({ operatorAddress: OWNER }));
    expect(counts()).toEqual({ ...before, links: before.links + 1 });
  });
  it("uppercase parentIpId reaches Story and the link with its recorded spelling", async () => {
    const f = await owned();
    const parent = getRepos().story.findIpById(f.ip)!;
    const parentIpId = `0x${parent.ipId.slice(2).toUpperCase()}`;
    expect(parentIpId).not.toBe(parent.ipId);
    const spy = vi.spyOn(StoryIPService.prototype, "registerJobAsDerivative");
    const before = counts();
    const res = await f.app.inject({ method: "POST", url: "/api/ip/register-job-evidence", headers: f.headers.OWNER_KEY,
      payload: jobBody(parentIpId, "n10a-fresh-j") });
    expect(res.statusCode, res.body).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(parent.ipId);
    const links = getRepos().story.findDerivativeLinksByJob("n10a-fresh-j");
    expect(links).toHaveLength(1);
    expect(links[0].parentIpId).toBe(parent.ipId);
    expect(counts()).toEqual({ ...before, links: before.links + 1 });
  });
});

describe("A14 non-string addresses answer 400", () => {
  it.each([
    { action: "register-capability", field: "designerAddress", error: "capability_fields_required" },
    { action: "register-job-evidence", field: "operatorAddress", error: "job_fields_required" },
    { action: "register-job-evidence", field: "parentIpId", error: "job_fields_required" },
    { action: "set-licensing-terms", field: "designerAddress", error: "terms_fields_required" },
  ] as const)("$field / $action", async ({ action, field, error }) => {
    const f = await owned();
    const req = request(f, action);
    req.payload[field] = 42;
    await refuse(f, "OWNER_KEY", action, error, 400, req);
  });
});
