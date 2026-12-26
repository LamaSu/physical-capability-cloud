/**
 * A wallet or an e-mail address that a caller only names opens nothing. Boots the real gateway
 * (createGateway, in-memory database) and walks the routes of each file that decides who a caller
 * is, with a stranger's proven wallet, with a key that only names the owner, and with nobody signed in.
 *
 * Wallets are the local chain's public test accounts. Keys "made before" are written with
 * provisionApiKey exactly as sign-up wrote them then (operatorId = the named wallet, source
 * landing-page); sign-up no longer makes such keys.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const STRANGER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const KERNEL = "TEST_kernel-named-identity";
const ADMIN = "TEST_admin-secret-named-identity";
const HOUR = 3_600_000;

let app: FastifyInstance;
let ip = 0;
const saved = new Map<string, string | undefined>();
const ENV: Record<string, string> = {
  PCC_DB_PATH: ":memory:", NODE_ENV: "test", PCC_SEED_DATA: "true", SERVE_DASHBOARD: "false",
  PCC_ADMIN_KEY: ADMIN, PCC_TOOL_INDEX_ADMINS: OWNER, PCC_AGGREGATOR_ADMINS: OWNER, PCC_PASSKEY_ENABLED: "true",
};

let api: typeof import("../auth/api-key-auth.js");
let siwe: typeof import("../auth/siwe-auth.js");
let db: typeof import("../db.js");

let volume: string;

beforeAll(async () => {
  // Durable stores (the tool catalog, blobs) write under a temporary volume, never the working tree.
  volume = await mkdtemp(join(tmpdir(), "pcc-named-identity-"));
  ENV.RAILWAY_VOLUME_MOUNT_PATH = volume;
  ENV.PCC_BLOB_DIR = join(volume, "blobs");
  for (const [k, v] of Object.entries(ENV)) { saved.set(k, process.env[k]); process.env[k] = v; }
  const server = await import("../server.js");
  app = (await server.createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
  api = await import("../auth/api-key-auth.js");
  siwe = await import("../auth/siwe-auth.js");
  db = await import("../db.js");
  const switches = await import("../services/feature-switches.js");
  switches.setFeatureSwitch("key_minting", true, "TEST_actor");
  switches.setFeatureSwitch("signups", true, "TEST_actor");
  const { getKernelFacade } = await import("../facades/index.js");
  const registered = await getKernelFacade().register({
    id: KERNEL, name: "TEST kernel", operatorAddress: OWNER, location: { lat: 1, lng: 1 },
    physicalAddress: "TEST address", maxAssuranceTier: 1,
  } as never, OWNER);
  expect(registered.success).toBe(true);
}, 120_000);

afterAll(async () => {
  await app?.close();
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(volume, { recursive: true, force: true });
});

type Headers = Record<string, string>;
const bearer = (token: string): Headers => ({ authorization: `Bearer ${token}` });
const iso = (ms: number) => new Date(ms).toISOString();

function inject(method: string, url: string, headers: Headers = {}, payload?: unknown) {
  return app.inject({ method: method as "GET", url, headers, payload: payload as object, remoteAddress: `198.18.${Math.floor(++ip / 250)}.${ip % 250}` });
}

/** A wallet session, stored as sign-in stores it now (the token's hash). */
function session(wallet: string): Headers {
  const token = `TEST_${randomUUID()}`;
  const now = Date.now();
  db.getRepos().sessions.insert({ id: randomUUID(), token: siwe.storedSessionToken(token), walletAddress: wallet,
    createdAt: iso(now), lastActiveAt: iso(now), expiresAt: iso(now + HOUR) });
  return bearer(token);
}

/** A key minted from a wallet session: it carries that wallet's proof. Earlier session keys of the wallet are revoked first, so tests never meet the key limit. */
async function sessionKey(wallet: string): Promise<{ headers: Headers; id: string }> {
  for (const key of db.getRepos().apiKeys.listActive()) {
    if (key.operatorId.toLowerCase() === wallet.toLowerCase() && api.ownIdentityOfKey(key)) db.getRepos().apiKeys.revoke(key.id);
  }
  const res = await inject("POST", "/api/auth/session-key", session(wallet));
  expect(res.statusCode, res.body).toBe(201);
  return { headers: bearer(res.json().api_key), id: res.json().key_id };
}

/** A key made before sign-up recorded proof, whose operatorId only names `wallet`. */
function namedKey(wallet: string): { headers: Headers; id: string } {
  const { rawKey, record } = api.provisionApiKey({ operatorId: wallet, metadata: { source: "landing-page" } });
  return { headers: bearer(rawKey), id: record!.id };
}

describe("named identities open nothing", () => {
  it("provision.ts: a sign-up records only what it proves; a stranger and nobody walk every route", async () => {
    // Nobody signed in, naming the owner's wallet or an e-mail address: a handle of its own.
    for (const named of [{ walletAddress: OWNER }, { email: "TEST_owner@example.invalid" }]) {
      const res = await inject("POST", "/api/auth/provision", {}, named);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().operator_id).toMatch(/^signup_[0-9a-f]{32}$/);
      expect(res.json().identity.proven).toBe(false);
      const row = db.getRepos().apiKeys.findById(res.json().key_id)!;
      expect(JSON.parse(row.metadata!).namedIdentity).toEqual(named);
    }
    // A stranger's proven session naming the owner's wallet: still a handle, never the owner.
    const strangerNaming = await inject("POST", "/api/auth/provision", session(STRANGER), { walletAddress: OWNER });
    expect(strangerNaming.json().operator_id).toMatch(/^signup_/);
    // The owner's own session naming its wallet: proven in this call, so it is recorded.
    const proven = await inject("POST", "/api/auth/provision", session(OWNER), { walletAddress: OWNER });
    expect(proven.statusCode, proven.body).toBe(201);
    expect(proven.json().operator_id).toBe(OWNER.toLowerCase());
    expect(proven.json().identity.proven).toBe(true);
    const ownerKeyId = proven.json().key_id as string;

    const stranger = bearer(strangerNaming.json().api_key);
    expect((await inject("GET", "/api/auth/validate")).statusCode).toBe(401);
    expect((await inject("GET", "/api/auth/validate", stranger)).json().operatorId).toMatch(/^signup_/);
    expect((await inject("GET", "/api/auth/keys")).statusCode).toBe(401);
    const listed = await inject("GET", "/api/auth/keys", stranger);
    expect(listed.json().keys.map((k: { id: string }) => k.id)).toEqual([strangerNaming.json().key_id]);
    expect((await inject("DELETE", `/api/auth/keys/${ownerKeyId}`)).statusCode).toBe(401);
    expect((await inject("DELETE", `/api/auth/keys/${ownerKeyId}`, stranger)).statusCode).toBe(404);
    expect((await inject("POST", `/api/agents/${ownerKeyId}/verify`, {}, { message: "TEST", signature: "00" })).statusCode).toBe(401);
    expect((await inject("POST", `/api/agents/${ownerKeyId}/verify`, stranger, { message: "TEST", signature: "00" })).statusCode).toBe(404);
    expect(db.getRepos().apiKeys.findById(ownerKeyId)!.revokedAt).toBeNull();
  });

  it("api-key-auth.ts: key limits count per proven owner, whatever the capital letters", async () => {
    const wallet = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
    // Five keys that only name the wallet (made before) and five sign-ups naming it fill none of its places.
    for (let i = 0; i < 5; i++) namedKey(i % 2 ? wallet.toLowerCase() : wallet);
    for (let i = 0; i < 5; i++) {
      expect((await inject("POST", "/api/auth/provision", {}, { walletAddress: wallet })).statusCode).toBe(201);
    }
    await sessionKey(wallet);
    // Keys the wallet proved count, in any capital letters: four more fill five, the next is refused.
    for (let i = 0; i < 4; i++) {
      api.provisionApiKey({ operatorId: i % 2 ? wallet.toLowerCase() : wallet, metadata: { source: "landing-page", identityProof: api.PROVEN_AT_MINT } });
    }
    const refused = await inject("POST", "/api/auth/provision", session(wallet), { walletAddress: wallet.toLowerCase() });
    expect(refused.statusCode, refused.body).toBe(429);
    expect(refused.json().error).toBe("too_many_keys");
  });

  it("kernel-authority.ts: a key made before keeps running its machine and its stop; queueing an approval and resuming need the proven wallet", async () => {
    const legacy = namedKey(OWNER);
    const signup = await inject("POST", "/api/auth/provision", {}, { walletAddress: OWNER });
    const signupKey = bearer(signup.json().api_key);
    const stranger = await sessionKey(STRANGER);

    // The machine's own routes go on for the key made before.
    expect((await inject("GET", `/api/operator/jobs?kernelId=${KERNEL}`, legacy.headers)).statusCode).toBe(200);
    const beat = await inject("POST", "/api/operator/heartbeat", legacy.headers, { kernelId: KERNEL, status: "online" });
    expect(beat.statusCode, beat.body).toBe(200);
    // A new sign-up naming the owner, a stranger, nobody: refused on the same routes.
    for (const headers of [signupKey, stranger.headers]) {
      expect((await inject("GET", `/api/operator/jobs?kernelId=${KERNEL}`, headers)).statusCode).toBe(403);
      expect((await inject("POST", "/api/operator/heartbeat", headers, { kernelId: KERNEL, status: "offline" })).statusCode).toBe(403);
    }
    expect((await inject("GET", `/api/operator/jobs?kernelId=${KERNEL}`)).statusCode).toBe(401);

    // Stopping: open to the key that may run the machine, refused to the others. Queueing an approval and
    // resuming: refused to every key that only names the owner.
    for (const headers of [legacy.headers, signupKey, stranger.headers]) {
      const stop = await inject("POST", "/api/operator/emergency-stop", headers, { kernelId: KERNEL, reason: "TEST" });
      expect(stop.statusCode, stop.body).toBe(headers === legacy.headers ? 200 : 403);
      if (headers === legacy.headers) {
        expect((await inject("POST", "/api/operator/emergency-resume", headers, { kernelId: KERNEL })).statusCode).toBe(403);
      }
      const approval = await inject("POST", "/api/operator/approvals", headers, { kernelId: KERNEL, agentId: "TEST_agent", action: "TEST", jobSummary: {} });
      expect(approval.statusCode, approval.body).toBe(403);
    }
    expect((await inject("POST", "/api/operator/emergency-stop", {}, { kernelId: KERNEL, reason: "TEST" })).statusCode).toBe(401);
    const owner = await sessionKey(OWNER);
    const stopped = await inject("POST", "/api/operator/emergency-stop", owner.headers, { kernelId: KERNEL, reason: "TEST" });
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect((await inject("POST", "/api/operator/emergency-resume", owner.headers, { kernelId: KERNEL })).statusCode).toBe(200);
  });

  it("kernel-authority.ts: a kernel registered by a sign-up handle is stopped and resumed by that handle's key", async () => {
    const signup = await inject("POST", "/api/auth/provision", {}, { email: "TEST_handle-owner@example.invalid" });
    expect(signup.statusCode, signup.body).toBe(201);
    const handle = signup.json().operator_id as string;
    const mine = bearer(signup.json().api_key);
    const kernelId = `TEST_kernel-handle-${randomUUID()}`;
    const { getKernelFacade } = await import("../facades/index.js");
    expect((await getKernelFacade().register({
      id: kernelId, name: "TEST kernel", operatorAddress: handle, location: { lat: 1, lng: 1 },
      physicalAddress: "TEST address", maxAssuranceTier: 1,
    } as never, handle)).success).toBe(true);
    const other = bearer((await inject("POST", "/api/auth/provision", {}, { email: "TEST_handle-owner@example.invalid" })).json().api_key);
    for (const headers of [other, (await sessionKey(STRANGER)).headers]) {
      const stop = await inject("POST", "/api/operator/emergency-stop", headers, { kernelId, reason: "TEST" });
      expect(stop.statusCode, stop.body).toBe(403);
    }
    expect((await inject("POST", "/api/operator/emergency-stop", {}, { kernelId, reason: "TEST" })).statusCode).toBe(401);
    const stopped = await inject("POST", "/api/operator/emergency-stop", mine, { kernelId, reason: "TEST" });
    expect(stopped.statusCode, stopped.body).toBe(200);
    const queued = await inject("POST", "/api/operator/approvals", mine, { kernelId, agentId: "TEST_agent", action: "TEST", jobSummary: {} });
    expect(queued.statusCode, queued.body).toBeLessThan(300);
    const resumed = await inject("POST", "/api/operator/emergency-resume", mine, { kernelId });
    expect(resumed.statusCode, resumed.body).toBe(200);
  });

  it("tool-catalog.ts: entries belong to a proven identity; a stranger and nobody walk every route", async () => {
    const owner = await sessionKey(OWNER);
    const entry = {
      packageName: "@TEST/named-identity-adapter", name: "TEST adapter", description: "TEST",
      repoUrl: "https://example.invalid/TEST/named-identity-adapter", capabilityTypes: ["TEST-type"],
      maintainerDid: "did:pcc:TEST", license: "Apache-2.0", language: "typescript", status: "experimental",
    };
    const created = await inject("POST", "/api/tool-catalog/register", owner.headers, entry);
    expect(created.statusCode, created.body).toBe(201);
    const update = { ...entry, description: "TEST changed" };
    expect((await inject("POST", "/api/tool-catalog/register", {}, update)).statusCode).toBe(401);
    const legacy = await inject("POST", "/api/tool-catalog/register", namedKey(OWNER).headers, update);
    expect(legacy.statusCode).toBe(401);
    expect(legacy.json().error).toBe("missing_identity");
    const signup = await inject("POST", "/api/auth/provision", {}, { walletAddress: OWNER });
    for (const headers of [(await sessionKey(STRANGER)).headers, bearer(signup.json().api_key)]) {
      const res = await inject("POST", "/api/tool-catalog/register", headers, update);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe("not_entry_owner");
    }
    const reader = (await sessionKey(STRANGER)).headers;
    for (const url of ["/api/tool-catalog", "/api/tool-catalog/by-type/TEST-type", `/api/tool-catalog/${created.json().id}`]) {
      expect((await inject("GET", url)).statusCode).toBe(401);
      const res = await inject("GET", url, reader);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("TEST changed");
    }
    expect((await inject("POST", "/api/tool-catalog/bounty", {}, { capabilityType: "TEST-type" })).statusCode).toBeLessThan(500);
  });

  it("identities that differ only in capital letters are one owner; a key that only names a wallet lists nothing", async () => {
    const lowerKey = () => bearer(api.provisionApiKey({ operatorId: OWNER.toLowerCase(), metadata: { identityProof: api.PROVEN_AT_MINT } }).rawKey);
    // A tool entry registered by the checksummed wallet is updated by a key holding it in lower case.
    const entry = {
      packageName: `@TEST/case-${randomUUID()}`, name: "TEST adapter", description: "TEST",
      repoUrl: "https://example.invalid/TEST/case-adapter", capabilityTypes: ["TEST-type"],
      maintainerDid: "did:pcc:TEST", license: "Apache-2.0", language: "typescript", status: "experimental",
    };
    const created = await inject("POST", "/api/tool-catalog/register", (await sessionKey(OWNER)).headers, entry);
    expect(created.statusCode, created.body).toBe(201);
    const updated = await inject("POST", "/api/tool-catalog/register", lowerKey(), { ...entry, description: "TEST case" });
    expect(updated.statusCode, updated.body).toBe(200);
    // The wallet's sessions (stored checksummed) are listed for its lower-case key, never for a key that only names it.
    session(OWNER);
    const mine = await inject("GET", "/api/auth/sessions", lowerKey());
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json().count).toBeGreaterThan(0);
    const named = await inject("GET", "/api/auth/sessions", namedKey(OWNER).headers);
    expect(named.json().count, named.body).toBe(0);
  });

  it("tool-search.ts: the reload allowlist matches only a proven wallet", async () => {
    for (const headers of [namedKey(OWNER).headers, (await sessionKey(STRANGER)).headers]) {
      expect((await inject("POST", "/api/tools/reload", headers)).statusCode).toBe(403);
    }
    expect((await inject("POST", "/api/tools/reload")).statusCode).toBe(401);
    expect((await inject("POST", "/api/tools/reload", (await sessionKey(OWNER)).headers)).statusCode).toBe(200);
    expect((await inject("GET", "/api/tools/status")).statusCode).toBeLessThan(500);
  });

  it("aggregator: the admin list matches only a proven wallet on every admin route", async () => {
    const routes = ["/api/aggregator/ingest/mcp", "/api/aggregator/ingest/openapi", "/api/aggregator/ingest/agntcy", "/api/aggregator/publish/agntcy"];
    const legacy = namedKey(OWNER).headers;
    const stranger = (await sessionKey(STRANGER)).headers;
    const owner = (await sessionKey(OWNER)).headers;
    for (const url of routes) {
      for (const headers of [legacy, stranger]) expect((await inject("POST", url, headers, {})).statusCode, url).toBe(403);
      expect((await inject("POST", url, {}, {})).statusCode, url).toBe(401);
      // The proven owner passes the list and reaches the body check (no url or endpoint given), or,
      // for publishing, the check that the AGNTCY directory is configured.
      expect((await inject("POST", url, owner, {})).statusCode, url).toBe(url.includes("publish") ? 503 : 400);
    }
    expect((await inject("GET", "/api/aggregator/agntcy/status")).statusCode).toBe(401);
    for (const headers of [legacy, stranger]) {
      const status = await inject("GET", "/api/aggregator/agntcy/status", headers);
      expect(status.statusCode).toBe(403);
      expect(status.body).not.toContain("oidcClientId");
    }
    expect((await inject("GET", "/api/aggregator/agntcy/status", owner)).statusCode).toBe(200);
  });

  it("passkey.ts: a challenge binds only an identity the key holds by proof", async () => {
    const url = "/api/onboard/passkey/register-challenge";
    expect((await inject("POST", url, {}, { operatorId: OWNER })).statusCode).toBe(401);
    for (const headers of [namedKey(OWNER).headers, (await sessionKey(STRANGER)).headers]) {
      const res = await inject("POST", url, headers, { operatorId: OWNER });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe("operator_mismatch");
    }
    const owner = await sessionKey(OWNER);
    const mine = await inject("POST", url, owner.headers, { operatorId: OWNER });
    expect(mine.statusCode, mine.body).toBe(201);
    const verify = (headers: Headers) => inject("POST", "/api/onboard/passkey/verify-attestation", headers, { sessionId: "TEST_unknown", attestationResponse: {} });
    expect((await verify({})).statusCode).toBe(401);
    expect((await verify(owner.headers)).statusCode).toBe(404);
  });

  it("siwe-auth.ts: sessions are stored as a hash; a session stored before goes on until it ends", async () => {
    const now = Date.now();
    const old = `TEST_${randomUUID()}`;
    db.getRepos().sessions.insert({ id: randomUUID(), token: old, walletAddress: OWNER, createdAt: iso(now), lastActiveAt: iso(now), expiresAt: iso(now + HOUR) });
    expect((await inject("GET", "/api/auth/me", bearer(old))).json()).toEqual({ address: OWNER });
    const fresh = session(STRANGER);
    const freshToken = fresh.authorization.slice(7);
    expect(db.getRepos().sessions.findByToken(freshToken)).toBeUndefined();
    expect((await inject("GET", "/api/auth/me", fresh)).json()).toEqual({ address: STRANGER });
    // A copy of the table opens nothing: the stored value presented as a token is refused.
    expect((await inject("GET", "/api/auth/me", bearer(siwe.storedSessionToken(freshToken)))).statusCode).toBe(401);
    for (const url of ["/api/auth/me", "/api/auth/sessions"]) expect((await inject("GET", url)).statusCode).toBe(401);
    expect((await inject("POST", "/api/auth/session-key")).statusCode).toBe(401);
    expect((await inject("GET", "/api/auth/nonce")).statusCode).toBe(200);
    // A stranger's logout ends only its own session.
    expect((await inject("POST", "/api/auth/logout", fresh)).statusCode).toBe(200);
    expect(siwe.findSessionByToken(freshToken)).toBeUndefined();
    expect((await inject("GET", "/api/auth/me", bearer(old))).statusCode).toBe(200);
  });

  it("tenant-context.ts: a key that only names a wallet is a tenant of its own", async () => {
    const legacy = namedKey(OWNER);
    const owner = await sessionKey(OWNER);
    const { tenantContext } = await import("../middleware/tenant-context.js");
    const Fastify = (await import("fastify")).default;
    const probe = Fastify({ logger: false });
    probe.addHook("onRequest", async function STAND_IN_apiGate(req) {
      const key = api.resolveApiKey(req);
      if (key) { req.apiKeyId = key.id; req.operatorId = key.operatorId; }
    });
    await probe.register(tenantContext);
    probe.get("/api/probe", async (req) => ({ tenantId: req.tenantId }));
    expect((await probe.inject({ url: "/api/probe", headers: legacy.headers })).json().tenantId).toBe(`apikey:${legacy.id}`);
    expect((await probe.inject({ url: "/api/probe", headers: owner.headers })).json().tenantId).toBe(OWNER);
    expect((await probe.inject({ url: "/api/probe" })).json().tenantId).toBeNull();
    await probe.close();
  });

  it("scope-checker.ts: a rule means what it says, and a narrow key reaches only routes that name its scopes", async () => {
    const narrow = api.provisionApiKey({ operatorId: api.newSignupHandle(), scopes: ["contributor:read", "contributor:write", "schedule:read", "schedule:publish"] });
    const verifier = api.provisionApiKey({ operatorId: api.newSignupHandle(), scopes: ["verifier"] });
    const selfService = (await sessionKey(OWNER)).headers;
    // A route with no rule: a narrow key is refused, a self-service key and a session are not.
    const unruled = `/api/operator/jobs?kernelId=${KERNEL}`;
    const refused = await inject("GET", unruled, bearer(narrow.rawKey));
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: "insufficient_scope", reason: "no_scope_rule" });
    expect((await inject("GET", unruled, selfService)).statusCode).toBe(200);
    // Routes every key needs about itself stay open to a narrow key.
    expect((await inject("GET", "/api/auth/validate", bearer(narrow.rawKey))).statusCode).toBe(200);
    expect((await inject("GET", "/api/auth/keys", bearer(narrow.rawKey))).statusCode).toBe(200);
    // ":address" in a governance row matches one segment: contributor:read passes, a verifier key does not.
    const byAddress = `/api/contributors/${OWNER}`;
    expect((await inject("GET", byAddress, bearer(narrow.rawKey))).statusCode).toBe(200);
    const denied = await inject("GET", byAddress, bearer(verifier.rawKey));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().required_scopes).toContain("contributor:read");
    // ":role" matches one non-empty segment: an empty one is no rule's path, so the narrow key meets no rule.
    const empty = await inject("GET", "/api/contributors/by-role/", bearer(verifier.rawKey));
    expect(empty.json(), empty.body).toMatchObject({ reason: "no_scope_rule" });
    // The five read rows: the dashboard's session key, a wallet session without a key, and the
    // contributor key (the published tools' training-manifest read) reach the route, which answers 404.
    const schedule = `/api/contributors/schedules/0x${"ab".repeat(32)}`;
    const manifest = "/api/contributors/training-manifests/TEST_model";
    for (const headers of [selfService, session(OWNER), bearer(narrow.rawKey)]) {
      for (const url of [schedule, manifest]) {
        const res = await inject("GET", url, headers);
        expect(res.statusCode, `${url} ${res.body}`).toBe(404);
      }
    }
    expect((await inject("GET", manifest, bearer(verifier.rawKey))).statusCode).toBe(403);
    expect((await inject("GET", unruled)).statusCode).toBe(401);
  });

  it("storage DELETE: an uploader recorded as a wallet must be proven to delete; anyone else gets the answer for a missing file", async () => {
    vi.stubEnv("PCC_STORAGE_QUOTA_PER_CALLER_MB", "1");
    vi.stubEnv("PCC_STORAGE_QUOTA_TOTAL_MB", "10");
    const owner = await sessionKey(OWNER);
    const up = await app.inject({ method: "POST", url: "/api/storage", headers: { ...owner.headers, "content-type": "application/octet-stream" }, payload: Buffer.from(`TEST ${randomUUID()}`) });
    expect(up.statusCode, up.body).toBe(201);
    const cid = up.json().cid as string;
    for (const headers of [namedKey(OWNER).headers, (await sessionKey(STRANGER)).headers]) {
      expect((await inject("DELETE", `/api/storage/${cid}`, headers)).statusCode).toBe(404);
    }
    expect((await inject("DELETE", `/api/storage/${cid}`)).statusCode).toBe(401);
    expect((await inject("DELETE", `/api/storage/${cid}`, owner.headers)).statusCode).toBe(200);
    vi.unstubAllEnvs();
  });
});
