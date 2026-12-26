/**
 * Every request route, walked over the real gate: the creator (a signed-in wallet with its
 * session as bearer, or a key) may write the request while this server remembers who created
 * it; another wallet, another key, nobody and the creator's cookie alone are refused. Reads
 * never show who a node was assigned to, except to the admin.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import { privateKeyToAccount } from "viem/accounts";
import { schema } from "@pcc/store";
import {
  requestRoutes, resetRequestsStore, RequestCreators, REQUEST_CREATORS_REMEMBERED, _setLLMClientForTests,
} from "../routes/requests.js";
import { initStore, closeStore, getRepos, getStore } from "../db.js";
import { initJobOffersStore, _resetJobOffersStoreForTests, getJobOffersStore } from "../services/job-offers-store.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { __resetNonceLimitsForTests, siweAuthPlugin } from "../auth/siwe-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { __resetScopeCacheForTests, scopeChecker } from "../middleware/scope-checker.js";
import { __resetRateLimitState } from "../middleware/rate-limiter.js";
import { publicOrigin } from "../services/public-origin.js";
import { setFeatureSwitch } from "../services/feature-switches.js";
import { getEventBus } from "../services/event-bus.js";
import { GATEWAY_LOGGER_OPTIONS } from "../services/telemetry-privacy.js";

const TEST_ADMIN_KEY = "TEST_requests_owner_admin_key";
const TEST_STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // local chain 31337, account 1
const TEST_ASSIGNEE = "TEST_assignee@example.invalid";

/** Sets what apiGate would set for a signed-in wallet named by the test header. */
function STAND_IN_apiGate(req: FastifyRequest): void {
  const wallet = req.headers["x-test-wallet"];
  if (typeof wallet !== "string") return;
  const r = req as unknown as Record<string, unknown>;
  r.provenWallet = wallet;
  r.provenWalletVia = "siwe-session";
  r.provenWalletCarrier = "bearer-session";
  r.userId = wallet;
  r.operatorId = wallet;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  for (const field of ["provenWallet", "provenWalletVia", "provenWalletCarrier", "userId", "operatorId", "apiKeyId"]) {
    app.decorateRequest(field, null);
  }
  app.addHook("onRequest", async (req) => STAND_IN_apiGate(req));
  await app.register(requestRoutes);
  await app.ready();
  return app;
}

const ROBOT_REQUEST = {
  title: "TEST plush desk robot",
  description: "Build a cute animatronic plush desk robot with servo-driven head movement and arm wave.",
  budget: 2500,
};

let app: FastifyInstance;
let requestId: string;
let nodeId: string;

const callers: Array<[string, Record<string, string>]> = [
  ["a stranger's wallet", { "x-test-wallet": TEST_STRANGER }],
  ["nobody signed in", {}],
];

describe("reads never show who was assigned, except to the admin", () => {
  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    process.env.PCC_ADMIN_KEY = TEST_ADMIN_KEY;
    initStore({ seed: true });
    initJobOffersStore({});
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.PCC_ADMIN_KEY;
    closeStore();
    _resetJobOffersStoreForTests();
  });

  beforeEach(async () => {
    resetRequestsStore();
    const create = await app.inject({ method: "POST", url: "/api/requests", headers: { "x-test-wallet": TEST_STRANGER }, payload: ROBOT_REQUEST });
    expect(create.statusCode).toBe(201);
    requestId = create.json().request.id;
    nodeId = create.json().request.capabilityDag[0].id;
    // A step is assigned only on a published request.
    const published = await app.inject({ method: "POST", url: `/api/requests/${requestId}/publish`, headers: { "x-admin-key": TEST_ADMIN_KEY } });
    expect(published.statusCode).toBe(200);
    const res = await app.inject({
      method: "POST",
      url: `/api/requests/${requestId}/nodes/${nodeId}/assign`,
      headers: { "x-admin-key": TEST_ADMIN_KEY },
      payload: { operatorId: TEST_ASSIGNEE },
    });
    expect(res.statusCode).toBe(200);
  });

  for (const [who, headers] of callers) {
    it(`hides the assignee from ${who} on the list, the request, the DAG and the critical path`, async () => {
      for (const url of ["/api/requests", `/api/requests/${requestId}`, `/api/requests/${requestId}/dag`, `/api/requests/${requestId}/critical-path`]) {
        const res = await app.inject({ method: "GET", url, headers });
        expect(res.statusCode, url).toBe(200);
        expect(res.body, url).not.toContain(TEST_ASSIGNEE);
      }
    });
  }

  it("shows the assignee to the admin", async () => {
    const res = await app.inject({ method: "GET", url: `/api/requests/${requestId}/dag`, headers: { "x-admin-key": TEST_ADMIN_KEY } });
    expect(res.body).toContain(TEST_ASSIGNEE);
  });
});

// ---------------------------------------------------------------------------
// The creator's writes, over the real gate
// ---------------------------------------------------------------------------

/** Public test accounts of the local chain (31337). */
const CREATOR_ACCOUNT = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const OTHER_ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const TEST_GATE_ADMIN_KEY = "TEST_requests_creator_admin_key";
const TEST_COOKIE_SECRET = "TEST_requests_creator_cookie_secret";
const TEST_PRINT_KERNEL = "TEST-kernel-print";
const TEST_MILL_KERNEL = "TEST-kernel-mill";
const TEST_PRINT_CAP = "TEST-cap-fdm";
const TEST_MILL_CAP = "TEST-cap-cnc";
const MISSING = "req-TEST-missing";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const SEVERAL_STEPS = {
  title: "TEST bracket, printed then milled",
  description: "TEST print a bracket on an fdm printer, then finish it on a cnc mill.",
  budget: 500,
  deadline: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
};

/** The planner model's two steps; each names a registered capability. */
const STAND_IN_PLAN_STEPS = vi.fn(async () => [
  { title: "TEST print", description: "TEST fdm print of the bracket", searchQuery: "fdm print", kind: "make" as const },
  { title: "TEST mill", description: "TEST cnc milling of the bracket", searchQuery: "cnc milling", kind: "make" as const },
]);

function seedListings(): void {
  const { db } = getStore();
  const now = new Date().toISOString();
  const kernel = {
    location: { lat: 0, lng: 0 }, physicalAddress: "TEST", maxAssuranceTier: 1, publicKey: "TEST_pk",
    reputation: 0, totalJobsCompleted: 0, status: "online", registeredAt: now, lastHeartbeat: now, version: "1",
  };
  db.insert(schema.shopKernels).values([
    { ...kernel, id: TEST_PRINT_KERNEL, name: "TEST print shop", operatorAddress: "TEST_print_operator" },
    { ...kernel, id: TEST_MILL_KERNEL, name: "TEST mill shop", operatorAddress: "TEST_mill_operator" },
  ] as never).run();
  const cap = { availability: {}, location: { lat: 0, lng: 0 }, queueDepth: 0, description: "", assuranceTiers: [0, 1] };
  db.insert(schema.capabilities).values([
    { ...cap, id: TEST_PRINT_CAP, kernelId: TEST_PRINT_KERNEL, type: "fdm", name: "FDM print (PLA)", materials: ["PLA"],
      pricing: { currency: "USDC", baseCost: "20", minimum: "20" } },
    { ...cap, id: TEST_MILL_CAP, kernelId: TEST_MILL_KERNEL, type: "cnc-3axis", name: "CNC milling 6061", materials: ["6061"],
      pricing: { currency: "USDC", baseCost: "60", minimum: "60" } },
  ] as never).run();
}

describe("the creator of a request may write it while this server remembers who created it", () => {
  let gate: FastifyInstance;
  let creators: RequestCreators;
  let walletSession: Record<string, string>;
  let walletCookie: Record<string, string>;
  let otherWallet: Record<string, string>;
  let key: Record<string, string>;
  let otherKey: Record<string, string>;
  const extraApps: FastifyInstance[] = [];

  async function gateApp(remembered: RequestCreators, logs?: string[]): Promise<FastifyInstance> {
    const app = Fastify({
      logger: logs ? { ...GATEWAY_LOGGER_OPTIONS, level: "trace", stream: { write: (l: string) => { logs.push(l); } } } : false,
    });
    app.decorateRequest("userId", null);
    app.decorateRequest("apiKeyId", null);
    app.decorateRequest("operatorId", null);
    await app.register(cookie, { secret: TEST_COOKIE_SECRET });
    await app.register(siweAuthPlugin);
    await app.register(apiGate);
    await app.register(scopeChecker);
    await app.register(requestRoutes, { creators: remembered });
    const { jobOffersRoutes } = await import("../routes/job-offers.js");
    await app.register(jobOffersRoutes);
    const { courierJobsRoutes } = await import("../routes/courier-jobs.js");
    await app.register(courierJobsRoutes);
    await app.ready();
    return app;
  }

  /** The real EIP-4361 nonce and signature flow; returns the session token. */
  async function signIn(app: FastifyInstance, account: typeof CREATOR_ACCOUNT): Promise<string> {
    const { host, origin } = publicOrigin();
    const nonce = await app.inject({ url: "/api/auth/nonce", headers: { host } });
    expect(nonce.statusCode, nonce.body).toBe(200);
    const message = [
      `${host} wants you to sign in with your Ethereum account:`, account.address.toLowerCase(),
      "", "Sign in to PCC.", "", `URI: ${origin}`, "Version: 1", "Chain ID: 31337",
      `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
    ].join("\n");
    const res = await app.inject({
      method: "POST", url: "/api/auth/verify", headers: { host },
      payload: { message, signature: await account.signMessage({ message }) },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ token: string }>().token;
  }

  async function create(app: FastifyInstance, headers: Record<string, string>): Promise<{ id: string; nodeIds: string[] }> {
    const res = await app.inject({ method: "POST", url: "/api/requests", headers, payload: SEVERAL_STEPS });
    expect(res.statusCode, res.body).toBe(201);
    const request = res.json().request;
    expect(request.status).toBe("decomposed");
    expect(request.capabilityDag.length).toBeGreaterThan(1);
    return { id: request.id, nodeIds: request.capabilityDag.map((n: { id: string }) => n.id) };
  }

  /** The six writes, in the order a creator takes them. */
  const sixWrites = (id: string, nodeId: string) => [
    { name: "change", method: "PUT" as const, url: `/api/requests/${id}`, payload: { title: "TEST changed by the creator" } },
    { name: "decompose", method: "POST" as const, url: `/api/requests/${id}/decompose` },
    { name: "publish", method: "POST" as const, url: `/api/requests/${id}/publish` },
    { name: "assign", method: "POST" as const, url: `/api/requests/${id}/nodes/${nodeId}/assign`, payload: { operatorId: "TEST_print_operator" } },
    { name: "mark", method: "PUT" as const, url: `/api/requests/${id}/nodes/${nodeId}/status`, payload: { status: "in_progress" } },
    { name: "cancel", method: "DELETE" as const, url: `/api/requests/${id}` },
  ];

  const rowBytes = (id: string) => JSON.stringify(getRepos().requests.findById(id));

  beforeAll(async () => {
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    vi.stubEnv("PCC_ADMIN_KEY", TEST_GATE_ADMIN_KEY);
    vi.stubEnv("PCC_AGENTIC_DECOMPOSE_ENABLED", "1");
    for (const name of ["DATABASE_URL", "RAILWAY_VOLUME_MOUNT_PATH", "PCC_PUBLIC_URL", "PCC_GATEWAY_URL", "POSTHOG_API_KEY", "ANTHROPIC_API_KEY"]) {
      vi.stubEnv(name, "");
      delete process.env[name];
    }
    closeStore();
    initStore({ seed: false });
    initJobOffersStore({});
    __resetScopeCacheForTests();
    __resetNonceLimitsForTests();
    setFeatureSwitch("request_planner", true, "TEST_admin");
    _setLLMClientForTests({ planSteps: STAND_IN_PLAN_STEPS });
    seedListings();
    creators = new RequestCreators();
    gate = await gateApp(creators);
    walletSession = bearer(await signIn(gate, CREATOR_ACCOUNT));
    walletCookie = { cookie: `pcc_session=${gate.signCookie(walletSession.authorization.slice("Bearer ".length))}` };
    otherWallet = bearer(await signIn(gate, OTHER_ACCOUNT));
    key = bearer(provisionApiKey({ operatorId: "TEST_key_holder", scopes: ["*"] }).rawKey);
    otherKey = bearer(provisionApiKey({ operatorId: "TEST_other_key_holder", scopes: ["*"] }).rawKey);
  }, 60_000);

  beforeEach(() => { __resetRateLimitState(); });

  afterEach(async () => {
    while (extraApps.length > 0) await extraApps.pop()!.close();
  });

  afterAll(async () => {
    _setLLMClientForTests(undefined);
    await gate?.close();
    closeStore();
    _resetJobOffersStoreForTests();
    __resetScopeCacheForTests();
    vi.unstubAllEnvs();
  });

  for (const who of ["a signed-in wallet with its session as bearer", "a key"] as const) {
    it(`${who} creates a request of several steps, changes, decomposes, publishes, assigns, marks and cancels it`, async () => {
      const headers = who === "a key" ? key : walletSession;
      const { id } = await create(gate, headers);
      const remembered = creators.creatorOf(id);
      expect(remembered).toMatch(/^[0-9a-f]{64}$/);

      const changed = await gate.inject({ method: "PUT", url: `/api/requests/${id}`, headers, payload: { title: "TEST changed by the creator" } });
      expect(changed.statusCode, changed.body).toBe(200);
      expect(changed.json().request.title).toBe("TEST changed by the creator");
      // The requester's fields stay the admin's.
      const requester = await gate.inject({ method: "PUT", url: `/api/requests/${id}`, headers, payload: { requesterEmail: "TEST@example.invalid" } });
      expect(requester.statusCode).toBe(403);
      expect(requester.json()).toEqual({ error: "forbidden", reason: "requester_fields_admin_only" });

      const decomposed = await gate.inject({ method: "POST", url: `/api/requests/${id}/decompose`, headers });
      expect(decomposed.statusCode, decomposed.body).toBe(200);
      const dag = decomposed.json().request.capabilityDag as Array<{ id: string; matchStatus?: string }>;
      expect(dag.length).toBeGreaterThan(1);
      expect(dag.every((n) => n.matchStatus === "matched")).toBe(true);

      const published = await gate.inject({ method: "POST", url: `/api/requests/${id}/publish`, headers });
      expect(published.statusCode).toBe(200);
      const offers = published.json().jobOffers.created as Array<{ nodeId: string; offerId: string }>;
      expect(offers.map((o) => o.nodeId).sort()).toEqual(dag.map((n) => n.id).sort());
      const listed: string[] = [];
      for (const type of ["fdm", "cnc-3axis"]) {
        const list = await gate.inject({ method: "GET", url: `/api/job-offers/open?capabilityType=${type}`, headers: otherKey });
        expect(list.statusCode, list.body).toBe(200);
        listed.push(list.body);
      }
      for (const offer of offers) expect(listed.join("")).toContain(offer.offerId);

      const assigned = await gate.inject({ method: "POST", url: `/api/requests/${id}/nodes/${dag[0]!.id}/assign`, headers, payload: { operatorId: "TEST_print_operator" } });
      expect(assigned.statusCode, assigned.body).toBe(200);
      expect(assigned.json().node.status).toBe("assigned");
      const audit = getStore().db.select().from(schema.auditLog).all()
        .filter((r) => (r as { resourceId?: string }).resourceId === dag[0]!.id);
      expect(audit.map((r) => (r as { actor?: string }).actor)).toEqual(["creator"]);

      const marked = await gate.inject({ method: "PUT", url: `/api/requests/${id}/nodes/${dag[0]!.id}/status`, headers, payload: { status: "in_progress" } });
      expect(marked.statusCode, marked.body).toBe(200);
      expect(marked.json().node.status).toBe("in_progress");

      const cancelled = await gate.inject({ method: "DELETE", url: `/api/requests/${id}`, headers });
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expect(cancelled.json()).toEqual({ deleted: true, id });
      // Nothing of the remembered creator stands in an answer.
      for (const res of [changed, requester, decomposed, published, assigned, marked, cancelled]) {
        expect(res.body).not.toContain(remembered);
      }
      // Nor in the audit log.
      expect(JSON.stringify(getStore().db.select().from(schema.auditLog).all())).not.toContain(remembered);
    });
  }

  it("refuses another wallet, another key and nobody the same way, and the creator's cookie alone by name; the row is unchanged", async () => {
    for (const [creatorName, creatorHeaders] of [["wallet", walletSession], ["key", key]] as const) {
      const { id, nodeIds } = await create(gate, creatorHeaders);
      const before = rowBytes(id);
      const refusedBy: Array<[string, Record<string, string>]> = [
        ["another wallet", otherWallet],
        ["another key", otherKey],
        [creatorName === "wallet" ? "the key" : "the wallet", creatorName === "wallet" ? key : walletSession],
      ];
      for (const [who, headers] of refusedBy) {
        for (const w of sixWrites(id, nodeIds[0]!)) {
          const res = await gate.inject({ method: w.method, url: w.url, headers, payload: w.payload });
          expect(res.statusCode, `${who} ${w.name}`).toBe(403);
          expect(res.json(), `${who} ${w.name}`).toMatchObject({ error: "forbidden", reason: "request_creator_unrecorded" });
          expect(res.json().message).toContain("creator");
        }
      }
      for (const w of sixWrites(id, nodeIds[0]!)) {
        const res = await gate.inject({ method: w.method, url: w.url, payload: w.payload });
        expect(res.statusCode, `nobody ${w.name}`).toBe(401);
      }
      if (creatorName === "wallet") {
        const otherCookie = { cookie: `pcc_session=${gate.signCookie(otherWallet.authorization.slice("Bearer ".length))}` };
        for (const w of sixWrites(id, nodeIds[0]!)) {
          const res = await gate.inject({ method: w.method, url: w.url, headers: otherCookie, payload: w.payload });
          expect(res.statusCode, `another cookie ${w.name}`).toBe(403);
          expect(res.json(), `another cookie ${w.name}`).toMatchObject({ error: "forbidden", reason: "request_creator_unrecorded" });
        }
        for (const w of sixWrites(id, nodeIds[0]!)) {
          const res = await gate.inject({ method: w.method, url: w.url, headers: walletCookie, payload: w.payload });
          expect(res.statusCode, `cookie ${w.name}`).toBe(403);
          expect(res.json(), `cookie ${w.name}`).toEqual({
            error: "explicit_credential_required",
            message: "This decision needs an API key or a session key in the Authorization header; the sign-in cookie alone can't authorize it.",
          });
        }
      }
      expect(rowBytes(id)).toBe(before);
    }
  });

  it("for each of the six writes, answers a request that does not exist as it answers somebody else's", async () => {
    const { id, nodeIds } = await create(gate, walletSession);
    for (const headers of [otherWallet, otherKey, {} as Record<string, string>]) {
      const real = sixWrites(id, nodeIds[0]!);
      const missing = sixWrites(MISSING, nodeIds[0]!);
      for (let i = 0; i < real.length; i++) {
        const a = await gate.inject({ method: real[i]!.method, url: real[i]!.url, headers, payload: real[i]!.payload });
        const b = await gate.inject({ method: missing[i]!.method, url: missing[i]!.url, headers, payload: missing[i]!.payload });
        expect(b.statusCode, real[i]!.name).toBe(a.statusCode);
        expect(b.body, real[i]!.name).toBe(a.body);
      }
    }
  });

  it("a server that started after the creation refuses the creator; the admin still writes", async () => {
    const { id, nodeIds } = await create(gate, walletSession);
    const restarted = await gateApp(new RequestCreators());
    extraApps.push(restarted);
    const before = rowBytes(id);
    for (const w of sixWrites(id, nodeIds[0]!)) {
      const res = await restarted.inject({ method: w.method, url: w.url, headers: walletSession, payload: w.payload });
      expect(res.statusCode, w.name).toBe(403);
      expect(res.json().reason, w.name).toBe("request_creator_unrecorded");
    }
    expect(rowBytes(id)).toBe(before);
    const admin = await restarted.inject({ method: "PUT", url: `/api/requests/${id}`, headers: { ...otherKey, "x-admin-key": TEST_GATE_ADMIN_KEY }, payload: { title: "TEST changed by the admin" } });
    expect(admin.statusCode, admin.body).toBe(200);
    const published = await restarted.inject({ method: "POST", url: `/api/requests/${id}/publish`, headers: { ...otherKey, "x-admin-key": TEST_GATE_ADMIN_KEY } });
    expect(published.statusCode, published.body).toBe(200);
    const assigned = await restarted.inject({ method: "POST", url: `/api/requests/${id}/nodes/${nodeIds[0]!}/assign`, headers: { ...otherKey, "x-admin-key": TEST_GATE_ADMIN_KEY }, payload: { operatorId: "TEST_print_operator" } });
    expect(assigned.statusCode, assigned.body).toBe(200);
    const audit = getStore().db.select().from(schema.auditLog).all()
      .filter((r) => (r as { resourceId?: string }).resourceId === nodeIds[0]);
    expect(audit.map((r) => (r as { actor?: string }).actor)).toEqual(["admin"]);
  });

  it(`remembers the newest ${REQUEST_CREATORS_REMEMBERED}: entry ${REQUEST_CREATORS_REMEMBERED + 1} pushes out the oldest`, async () => {
    const fresh = new RequestCreators();
    const app = await gateApp(fresh);
    extraApps.push(app);
    const oldest = await create(app, walletSession);
    for (let i = 1; i < REQUEST_CREATORS_REMEMBERED; i++) fresh.remember(`req-TEST-filler-${i}`, `TEST_digest_${i}`);
    expect(fresh.size).toBe(REQUEST_CREATORS_REMEMBERED);
    const newest = await create(app, walletSession);
    expect(fresh.size).toBe(REQUEST_CREATORS_REMEMBERED);
    const refused = await app.inject({ method: "PUT", url: `/api/requests/${oldest.id}`, headers: walletSession, payload: { title: "TEST late" } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().reason).toBe("request_creator_unrecorded");
    const allowed = await app.inject({ method: "PUT", url: `/api/requests/${newest.id}`, headers: walletSession, payload: { title: "TEST in time" } });
    expect(allowed.statusCode, allowed.body).toBe(200);
  });

  it(`one creator with ${REQUEST_CREATORS_REMEMBERED} requests can't push out another creator's single one`, async () => {
    const fresh = new RequestCreators();
    const app = await gateApp(fresh);
    extraApps.push(app);
    // The single request first, then the flood: the flood gives its own oldest entries.
    const before = await create(app, walletSession);
    for (let i = 0; i < REQUEST_CREATORS_REMEMBERED; i++) fresh.remember(`req-TEST-flood-${i}`, "TEST_digest_flood");
    expect(fresh.size).toBe(REQUEST_CREATORS_REMEMBERED);
    expect(fresh.creatorOf("req-TEST-flood-0")).toBeUndefined();
    expect(fresh.creatorOf(`req-TEST-flood-${REQUEST_CREATORS_REMEMBERED - 1}`)).toBe("TEST_digest_flood");
    const first = await app.inject({ method: "POST", url: `/api/requests/${before.id}/publish`, headers: walletSession });
    expect(first.statusCode, first.body).toBe(200);
    // Another flood of the same size still keeps the single one; a second request of its creator takes the flood's oldest.
    for (let i = 0; i < REQUEST_CREATORS_REMEMBERED; i++) fresh.remember(`req-TEST-flood2-${i}`, "TEST_digest_flood");
    expect(fresh.creatorOf(before.id)).toBeDefined();
    const after = await create(app, walletSession);
    expect(fresh.size).toBe(REQUEST_CREATORS_REMEMBERED);
    expect(fresh.creatorOf("req-TEST-flood2-1")).toBeUndefined();
    expect(fresh.creatorOf("req-TEST-flood2-2")).toBe("TEST_digest_flood");
    expect(fresh.creatorOf(before.id)).toBe(fresh.creatorOf(after.id));
    const second = await app.inject({ method: "POST", url: `/api/requests/${after.id}/publish`, headers: walletSession });
    expect(second.statusCode, second.body).toBe(200);
  });

  it("a full memory gives up the oldest entry of whoever holds the most, the newcomer's own when it holds as many", () => {
    const small = new RequestCreators(4);
    small.remember("r1", "TEST_a"); small.remember("r2", "TEST_b"); small.remember("r3", "TEST_a"); small.remember("r4", "TEST_c");
    small.remember("r5", "TEST_b"); // a holds the most (2): its oldest, r1, goes
    expect(["r1", "r2", "r3", "r4", "r5"].map((r) => small.creatorOf(r))).toEqual([undefined, "TEST_b", "TEST_a", "TEST_c", "TEST_b"]);
    small.remember("r6", "TEST_b"); // b holds 2, as many as anybody: its own oldest, r2, goes
    expect(["r2", "r3", "r4", "r5", "r6"].map((r) => small.creatorOf(r))).toEqual([undefined, "TEST_a", "TEST_c", "TEST_b", "TEST_b"]);
    small.remember("r7", "TEST_d"); // b holds the most (2): r5 goes
    expect(["r3", "r4", "r5", "r6", "r7"].map((r) => small.creatorOf(r))).toEqual(["TEST_a", "TEST_c", undefined, "TEST_b", "TEST_d"]);
    expect(small.size).toBe(4);
  });

  it("posting an offer with a session cookie beside a key the server doesn't know is refused by what is missing", async () => {
    const payload = { capabilityType: "TEST.cap", requirements: {}, pricing: { amount: 1, currency: "USD", model: "fixed" } };
    const unproven = await gate.inject({ method: "POST", url: "/api/job-offers", headers: { ...walletCookie, authorization: "Bearer pcc_TEST_unknown_key" }, payload });
    expect(unproven.statusCode, unproven.body).toBe(401);
    expect(unproven.json().error).toBe("poster_identity_required");
    const proven = await gate.inject({ method: "POST", url: "/api/job-offers", headers: walletSession, payload });
    expect(proven.statusCode, proven.body).toBeLessThan(300);
  });

  it("posting a courier job with a session cookie beside a key the server doesn't know is refused by what is missing", async () => {
    const payload = { deliveryId: "TEST_delivery_1", pickup: { address: "TEST_pickup" }, dropoff: { address: "TEST_dropoff" } };
    const unproven = await gate.inject({ method: "POST", url: "/api/courier-jobs", headers: { ...walletCookie, authorization: "Bearer pcc_TEST_unknown_key" }, payload });
    expect(unproven.statusCode, unproven.body).toBe(401);
    expect(unproven.json().error).toBe("poster_identity_required");
    const proven = await gate.inject({ method: "POST", url: "/api/courier-jobs", headers: walletSession, payload: { ...payload, deliveryId: "TEST_delivery_2" } });
    expect(proven.statusCode, proven.body).toBeLessThan(300);
  });

  it("a creation whose row can't be stored leaves no entry", async () => {
    const fresh = new RequestCreators();
    const app = await gateApp(fresh);
    extraApps.push(app);
    const insert = vi.spyOn(getRepos().requests, "insert").mockImplementation(() => { throw new Error("TEST_store_refused"); });
    try {
      const res = await app.inject({ method: "POST", url: "/api/requests", headers: walletSession, payload: SEVERAL_STEPS });
      expect(res.statusCode).toBe(500);
    } finally {
      insert.mockRestore();
    }
    expect(fresh.size).toBe(0);
  });

  it("the creator's digest stands in no answer, event, log line or audit row of the creation and the six writes", async () => {
    for (const headers of [walletSession, key]) {
      const logs: string[] = [];
      const events: unknown[] = [];
      const fresh = new RequestCreators();
      const app = await gateApp(fresh, logs);
      extraApps.push(app);
      const listener = (e: unknown) => { events.push(e); };
      getEventBus().on("analytics", listener);
      const answers: string[] = [];
      let id = "";
      let nodeId = "";
      try {
        const created = await app.inject({ method: "POST", url: "/api/requests", headers, payload: SEVERAL_STEPS });
        expect(created.statusCode, created.body).toBe(201);
        answers.push(created.body);
        id = created.json().request.id as string;
        nodeId = created.json().request.capabilityDag[0].id as string;
        for (const w of sixWrites(id, nodeId)) {
          const res = await app.inject({ method: w.method, url: w.url, headers, payload: w.payload });
          expect(res.statusCode, `${w.name}: ${res.body}`).toBe(200);
          answers.push(res.body + JSON.stringify(res.headers));
        }
      } finally {
        getEventBus().off("analytics", listener);
      }
      const digest = fresh.creatorOf(id)!;
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(events.length).toBeGreaterThan(0);
      expect(logs.join("")).toContain("request completed");
      expect(answers.join("")).not.toContain(digest);
      expect(JSON.stringify(events)).not.toContain(digest);
      expect(logs.join("")).not.toContain(digest);
      const auditRows = getStore().db.select().from(schema.auditLog).all() as Array<Record<string, unknown>>;
      // The check below means something only when the assignment's audit row was written.
      expect(auditRows.some((r) => r.eventType === "request.node.assigned" && r.resourceId === nodeId)).toBe(true);
      expect(JSON.stringify(auditRows)).not.toContain(digest);
    }
  });

  it("a caller who proved no identity leaves no entry", async () => {
    // Behind the real gate every caller has proved a key or a wallet, so the route is reached here without it.
    const fresh = new RequestCreators();
    const app = Fastify({ logger: false });
    extraApps.push(app);
    for (const name of ["userId", "apiKeyId", "operatorId", "provenWallet", "provenWalletVia", "provenWalletCarrier"]) app.decorateRequest(name, null);
    await app.register(requestRoutes, { creators: fresh });
    await app.ready();
    const res = await app.inject({ method: "POST", url: "/api/requests", payload: SEVERAL_STEPS });
    expect(res.statusCode, res.body).toBe(201);
    expect(fresh.size).toBe(0);
  });
});
