/**
 * One walk per route file of this change, through createGateway: every route
 * with nobody signed in, and with a stranger's signed-in wallet. Public forms
 * answer; administrator routes refuse; somebody else's record answers exactly
 * as a record that does not exist.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { privateKeyToAccount } from "viem/accounts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Local chain 31337 public test accounts.
const OWNER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const STRANGER = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

let app: FastifyInstance;
let owner: Record<string, string>;
let stranger: Record<string, string>;
const nobody: Record<string, string> = {};
let ip = 0;
const dataDir = mkdtempSync(join(tmpdir(), "walk-"));

async function signIn(account: typeof OWNER): Promise<Record<string, string>> {
  // The sign-in host the server is configured for (its development default).
  const host = "localhost:3200";
  const nonce = await app.inject({ method: "GET", url: "/api/auth/nonce", headers: { host } });
  expect(nonce.statusCode, nonce.body).toBe(200);
  const message = [
    `${host} wants you to sign in with your Ethereum account:`, account.address,
    "", "Sign in to PCC.", "", `URI: http://${host}`, "Version: 1", "Chain ID: 8453",
    `Nonce: ${nonce.json().nonce}`, `Issued At: ${new Date().toISOString()}`,
  ].join("\n");
  const res = await app.inject({ method: "POST", url: "/api/auth/verify", headers: { host }, payload: { message, signature: await account.signMessage({ message }) } });
  expect(res.statusCode, res.body).toBe(200);
  return { authorization: `Bearer ${res.json().token}` };
}

function call(method: string, url: string, who: Record<string, string>, payload?: unknown): Promise<LightMyRequestResponse> {
  ip++;
  return app.inject({
    method: method as "GET", url, headers: { host: "localhost", ...who },
    remoteAddress: `198.51.${Math.floor(ip / 250) % 250}.${ip % 250}`,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

beforeAll(async () => {
  vi.stubEnv("PCC_SEED_DATA", "false");
  vi.stubEnv("PCC_DB_PATH", join(dataDir, "pcc.sqlite"));
  vi.stubEnv("NEAR_MOCK", "true");
  vi.stubEnv("PCC_ADMIN_KEY", "TEST_walk_admin_key");
  vi.stubEnv("WAITLIST_ADMIN_TOKEN", "TEST_walk_waitlist_token");
  const { createGateway } = await import("../server.js");
  app = (await createGateway(0)).app as unknown as FastifyInstance;
  await app.ready();
  owner = await signIn(OWNER);
  stranger = await signIn(STRANGER);
}, 180000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("walks with nobody signed in and with a stranger's wallet", () => {
  it("routes/waitlist.ts", async () => {
    for (const who of [nobody, stranger]) {
      expect((await call("GET", "/summit", who)).statusCode).toBe(200);
      expect((await call("POST", "/api/waitlist", who, { email: "TEST_walk@example.com" })).statusCode).toBe(200);
      expect((await call("GET", "/api/waitlist/count", who)).statusCode).toBe(200);
      expect((await call("POST", "/api/beta-apply", who, { email: "TEST_walk@example.com", name: "TEST walker", role: "buyer" })).statusCode).toBe(200);
      for (const [m, u] of [["GET", "/api/admin/waitlist"], ["GET", "/api/admin/beta-apply"], ["POST", "/api/admin/beta-apply/remove"]] as const) {
        const res = await call(m, u, who, m === "POST" ? { email: "TEST_walk@example.com" } : undefined);
        expect(res.statusCode, `${m} ${u}`).toBe(who === nobody ? 401 : 403);
      }
    }
  });

  it("routes/telemetry.ts", async () => {
    const { pipelineTelemetry } = await import("../telemetry.js");
    // More events than the per-job limit, so the job's own timeline is cut off.
    for (let i = 0; i < 501; i++) pipelineTelemetry.emit("TEST_walk_job", "discovery", "started");
    const reads = ["/api/telemetry/stats", "/api/telemetry/pipeline/TEST_walk_job", "/api/telemetry/active", "/api/telemetry/logs"];
    const emit = { jobId: "TEST_walk_job", phase: "discovery", status: "started" };
    for (const u of reads) expect((await call("GET", u, nobody)).statusCode, u).toBe(401);
    expect((await call("POST", "/api/telemetry/emit", nobody, emit)).statusCode).toBe(401);
    const stats = await call("GET", "/api/telemetry/stats", stranger);
    expect(stats.statusCode).toBe(200);
    expect(stats.json().stats).toMatchObject({ totalJobs: 0, totalEvents: 0, cutOffJobs: [] });
    const other = await call("GET", "/api/telemetry/pipeline/TEST_walk_job", stranger);
    const none = await call("GET", "/api/telemetry/pipeline/TEST_no_job", stranger);
    expect(other.statusCode).toBe(none.statusCode);
    expect({ ...other.json(), jobId: null }).toEqual({ ...none.json(), jobId: null });
    expect((await call("GET", "/api/telemetry/active", stranger)).json()).toEqual({ active: [], count: 0 });
    expect((await call("POST", "/api/telemetry/emit", stranger, emit)).statusCode).toBe(403);
  });

  it("routes/aggregator/agntcy.ts status and routes/kernel-agent-package.ts", async () => {
    for (const who of [nobody, stranger]) {
      const status = await call("GET", "/api/aggregator/agntcy/status", who);
      expect(status.statusCode).toBe(who === nobody ? 401 : 403);
      expect(status.body).not.toContain("oidcClientId");
      const configure = await call("PUT", "/api/kernels/TEST_no_kernel/agent-package/configure", who, { enabledTools: [] });
      expect(configure.statusCode).toBe(who === nobody ? 401 : 404);
      expect((await call("GET", "/api/kernels/TEST_no_kernel/agent-package", who)).statusCode).toBe(who === nobody ? 401 : 404);
    }
  });

  it("routes/lit-provision.ts with a signed-in wallet session", async () => {
    const { getStore } = await import("../db.js");
    const { schema } = await import("@pcc/store");
    const now = new Date().toISOString();
    getStore().db.insert(schema.shopKernels).values({
      id: "TEST_walk_lit_kernel", name: "TEST_walk_lit_kernel", operatorAddress: OWNER.address.toLowerCase(), location: { lat: 0, lng: 0 },
      physicalAddress: "TEST_address", maxAssuranceTier: 1, publicKey: "TEST_legacy", reputation: 0, totalJobsCompleted: 0,
      status: "online", registeredAt: now, lastHeartbeat: now, version: "1",
    } as never).run();
    const body = (kernelId: string) => ({ kernelId, operatorDid: "did:pcc:TEST_walk" });
    expect((await call("POST", "/api/lit/provision", nobody, body("TEST_walk_lit_kernel"))).statusCode).toBe(401);
    // A stranger's session gets the answer of a kernel that does not exist.
    const foreign = await call("POST", "/api/lit/provision", stranger, body("TEST_walk_lit_kernel"));
    const missing = await call("POST", "/api/lit/provision", stranger, body("TEST_walk_no_kernel"));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(missing.json());
    // The operator's own session passes the owner check and reaches the unset account key.
    const own = await call("POST", "/api/lit/provision", owner, body("TEST_walk_lit_kernel"));
    expect(own.statusCode).toBe(503);
    expect(own.json().error).toBe("lit_not_configured");
  });

  it("routes/feedback.ts", async () => {
    for (const [i, who] of [nobody, stranger].entries()) {
      expect((await call("POST", "/api/feedback", who, { summary: `TEST walk report ${i}` })).statusCode).toBe(201);
      expect((await call("GET", "/api/admin/feedback", who)).statusCode).toBe(403);
    }
  });

  it("mcp/http-mcp-server.ts", async () => {
    const mcpHeaders = { accept: "application/json, text/event-stream", "content-type": "application/json" };
    for (const who of [nobody, stranger]) {
      const init = await call("POST", "/mcp", { ...who, ...mcpHeaders }, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "TEST_walk", version: "1" } } });
      expect(init.statusCode).toBe(200);
      for (const m of ["GET", "DELETE"]) {
        expect((await call(m, "/mcp", { ...who, ...mcpHeaders, "mcp-session-id": "TEST_not_a_session" })).statusCode).toBe(400);
      }
      expect((await call("POST", "/mcp", { ...who, ...mcpHeaders, "mcp-session-id": "TEST_not_a_session" }, { jsonrpc: "2.0", id: 2, method: "tools/list" })).statusCode).toBe(404);
    }
  });

  it("routes/human-verification.ts", async () => {
    const submitted = await call("POST", "/api/verification/submit", owner, { bundleHash: "TEST_bundle", photoRef: "ipfs://TEST_p", referenceRef: "ipfs://TEST_r" });
    expect(submitted.statusCode).toBe(200);
    const id = submitted.json().requestId as string;
    expect((await call("GET", `/api/verification/${id}`, owner)).statusCode).toBe(200);
    const routes: Array<[string, string, unknown?]> = [
      ["GET", `/api/verification/${id}`],
      ["GET", "/api/verification/assignments?verifierId=verifier_1"],
      ["POST", `/api/verification/${id}/respond`, { verifierId: "verifier_1", verdict: "match", signature: "TEST_sig" }],
      ["POST", `/api/verification/${id}/dispute`, { disputerId: "verifier_1", reason: "TEST", evidenceCid: "TEST_cid" }],
    ];
    for (const [m, u, body] of routes) {
      expect((await call(m, u, nobody, body)).statusCode, `${m} ${u} nobody`).toBe(401);
      const asStranger = await call(m, u, stranger, body);
      // Assignments, answers and disputes are the administrator's: a stranger is
      // told so, for any request id, existing or not.
      const adminOnly = !u.includes(id) || /\/(respond|dispute)$/.test(u);
      expect(asStranger.statusCode, `${m} ${u} stranger`).toBe(adminOnly ? 403 : 404);
      if (adminOnly) expect(asStranger.json().error).toBe("admin_required");
      if (!u.includes(id)) continue;
      const missing = await call(m, u.replace(id, "hvreq_TEST_missing"), stranger, body);
      expect(asStranger.body).toBe(missing.body.replace("hvreq_TEST_missing", id));
    }
    expect((await call("POST", "/api/verification/submit", nobody, { bundleHash: "b", photoRef: "p", referenceRef: "r" })).statusCode).toBe(401);
  });

  it("routes/unbrowse.ts", async () => {
    expect((await call("POST", "/api/unbrowse/skills/share", owner, { skillId: "TEST_walk_skill", domain: "TEST.example", intent: "TEST" })).statusCode).toBe(201);
    for (const [m, u, body] of [["GET", "/api/unbrowse/skills"], ["POST", "/api/unbrowse/skills/share", { skillId: "TEST_walk_skill", domain: "x", intent: "y" }]] as Array<[string, string, unknown?]>) {
      expect((await call(m, u, nobody, body)).statusCode).toBe(401);
    }
    expect((await call("GET", "/api/unbrowse/skills", stranger)).statusCode).toBe(200);
    expect((await call("POST", "/api/unbrowse/skills/share", stranger, { skillId: "TEST_walk_skill", domain: "x", intent: "y" })).statusCode).toBe(409);
  });

  it("routes/wizard.ts", async () => {
    const created = await call("POST", "/api/wizard/sessions", owner, { track: "platform-setup" });
    expect(created.statusCode).toBe(201);
    const id = created.json().session.id as string;
    const routes: Array<[string, string, unknown?]> = [
      ["GET", `/api/wizard/sessions/${id}`],
      ["PUT", `/api/wizard/sessions/${id}/steps/0`, { data: { TEST: 1 } }],
      ["POST", `/api/wizard/sessions/${id}/complete`, {}],
      ["DELETE", `/api/wizard/sessions/${id}`],
    ];
    for (const [m, u, body] of routes) {
      expect((await call(m, u, nobody, body)).statusCode, `${m} ${u} nobody`).toBe(401);
      const asStranger = await call(m, u, stranger, body);
      const missing = await call(m, u.replace(id, "00000000-0000-4000-8000-000000000000"), stranger, body);
      expect(asStranger.statusCode, `${m} ${u} stranger`).toBe(404);
      expect(asStranger.body).toBe(missing.body);
    }
    expect((await call("GET", `/api/wizard/sessions/${id}`, owner)).statusCode).toBe(200);
  });

  it("routes/near.ts", async () => {
    const quote = await call("POST", "/api/near/quote", owner, { fromChain: "near", fromAsset: "USDC", toChain: "base", toAsset: "USDC", amount: "1000" });
    expect(quote.statusCode).toBe(200);
    const intent = await call("POST", "/api/near/intent", owner, { quoteId: quote.json().quote.quoteId, workflowId: "TEST_wf" });
    expect(intent.statusCode).toBe(200);
    const intentId = intent.json().intent.intentId as string;
    expect((await call("GET", `/api/near/intent/${intentId}`, owner)).statusCode).toBe(200);
    for (const [m, u, body] of [["GET", "/api/near/status"], ["POST", "/api/near/quote", {}], ["POST", "/api/near/intent", {}], ["GET", `/api/near/intent/${intentId}`]] as Array<[string, string, unknown?]>) {
      expect((await call(m, u, nobody, body)).statusCode, `${m} ${u} nobody`).toBe(401);
    }
    const asStranger = await call("GET", `/api/near/intent/${intentId}`, stranger);
    const missing = await call("GET", "/api/near/intent/intent-near-TEST-missing", stranger);
    expect(asStranger.statusCode).toBe(404);
    expect(asStranger.body).toBe(missing.body.replace("intent-near-TEST-missing", intentId));
  });

  it("routes/visualizer-events.ts", async () => {
    for (const u of ["/api/visualizer/events", "/api/visualizer/events.json"]) {
      expect((await call("GET", u, nobody)).statusCode).toBe(401);
      const res = await call("GET", u, stranger);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("admin_required");
    }
  });

  it("sse/topic-sse.ts and sse/notifications.ts refusals", async () => {
    expect((await call("GET", "/sse/stream/job/TEST_job_missing", nobody)).statusCode).toBe(401);
    expect((await call("GET", "/sse/stream/job/TEST_job_missing", stranger)).statusCode).toBe(404);
  });
});
