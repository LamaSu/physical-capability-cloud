/**
 * Every route of the capture, asset, encrypted-evidence, telemetry, trace, escrow, diagnostic,
 * marketplace and dashboard files, walked as a stranger's proven wallet and as nobody, next to
 * the owner of the records. A stranger gets the answer an absent record gets; nobody is refused.
 * Also: one anchor per verdict when two calls arrive together, and each operator's own places
 * for support logs.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import crypto from "node:crypto";

vi.mock("../auth/siwe-auth.js", () => ({ resolveSession: vi.fn(() => null) }));

import { initStore, closeStore, getStore } from "../db.js";
import { schema } from "@pcc/store";
import { CaptureClass } from "@pcc/spec";
import { captureRoutes, setCaptureChainClientForTests } from "../routes/capture.js";
import { capture3dRoutes } from "../routes/capture-3d.js";
import { captureSimRoutes } from "../routes/capture-sim.js";
import { assetOutboundRoutes, _clearAssetOutboundForTests, _seedBudgetForTests, _seedDemandForTests } from "../routes/asset-outbound.js";
import { evidenceEncryptedRoutes } from "../routes/evidence-encrypted.js";
import { telemetryRoutes } from "../routes/telemetry.js";
import { traceRoutes } from "../routes/traces.js";
import { escrowRoutes } from "../routes/escrow.js";
import { diagnosticLogRoutes, _clearDiagnosticUploadsForTests } from "../routes/diagnostic-logs.js";
import { marketplaceRoutes } from "../routes/marketplace.js";
import { artifactsRoutes } from "../routes/artifacts.js";
import { traceCollector } from "../trace-collector.js";
import { pipelineTelemetry } from "../telemetry.js";

// Public test accounts of the local chain (31337).
const OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const STRANGER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const KERNEL = "TEST_kernel_owned";
const JOB = "TEST_job_owned";
const CWM = "TEST_cwm_owned";
const BUNDLE = "TEST_bundle_owned";
const ESCROW = "TEST_escrow_owned";
const ASSET = "TEST_asset_owned";
const ADMIN = "TEST_walk_admin";

/** The caller the stand-in API gate reports: a proven wallet, or null for nobody. */
let STAND_IN_caller: string | null = OWNER;
let app: FastifyInstance;
let verdictId = "";
let anchorCalls = 0;
let releaseAnchor: (() => void) | null = null;

function as(caller: string | null) {
  STAND_IN_caller = caller;
}

async function call(method: "GET" | "POST" | "PUT", url: string, payload?: unknown) {
  return app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
}

beforeAll(async () => {
  process.env.DATABASE_URL = ":memory:";
  process.env.PCC_ADMIN_KEY = ADMIN;
  process.env.PCC_DIAGNOSTIC_BUNDLES_PER_OWNER = "2";
  process.env.PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS = "2";
  process.env.PCC_CAPTURE_RUNNER_TIMEOUT_MS = "30000";
  process.env.PCC_DEMO_ROUTES = "1";
  process.env.CAPTURE_REGISTRY_ADDRESS = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
  initStore({ seed: false });
  const { db, repos } = getStore();
  const now = new Date().toISOString();
  repos.kernels.insert({
    id: KERNEL, name: "TEST kernel", operatorAddress: OWNER, location: { lat: 0, lng: 0 }, physicalAddress: "TEST",
    maxAssuranceTier: 0, publicKey: "TEST_key", status: "online", registeredAt: now, lastHeartbeat: now, validUntil: now, version: "1.0.0",
  } as never);
  db.insert(schema.jobs).values({ id: JOB, stepId: "step-1", cwmId: CWM, capabilityId: "cap-1", kernelId: KERNEL, status: "running", assignedDevices: [], progress: 0 } as never).run();
  repos.evidence.insert({
    id: BUNDLE, jobId: JOB, stepId: "step-1", kernelId: KERNEL, assuranceTier: 0, bundleHash: "sha256:" + "0".repeat(64),
    kernelSignature: { signer: OWNER, algorithm: "secp256k1", value: "TEST_sig" }, createdAt: now,
  } as never);
  repos.encryption.insertEncryptedBundle({
    id: "TEST_enc_owned", bundleId: BUNDLE, bundleHash: "TEST_hash", ciphertext: "TEST_ct", iv: "TEST_iv", authTag: "TEST_tag", encryptedAt: now,
    ipfsCid: "bafkreiTESTcid",
  } as never);
  repos.escrows.insert({
    id: ESCROW, cwmId: CWM, contractAddress: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512", payer: OWNER, totalAmount: "10",
    currency: "USDC", status: "created", createdAt: now, deadline: now,
  } as never);
  verdictId = crypto.randomUUID();
  db.insert(schema.captureVerdicts).values({
    id: verdictId, jobId: JOB, operatorId: OWNER, captureHash: "0x" + "a".repeat(64), manifestHash: "0x" + "b".repeat(64),
    declaredClass: 0, verifiedClass: 0, verdict: "PASS", gatesPassed: [1], gatesFailed: [], warnings: [], anchorCandidate: 1,
    resultJson: {}, declaredClassStr: "CC0", verifiedClassStr: "CC0", createdAt: now,
  } as never).run();
  traceCollector.startSpan({ traceId: "TEST_trace_owned", spanId: "s1", operation: "job.lifecycle", service: "kernel", attributes: { "job.id": JOB } });
  pipelineTelemetry.emit(JOB, "evidence_capture", "completed", { metadata: {} });
  setCaptureChainClientForTests({
    getChainId: () => 31337,
    getLatestBlock: async () => ({ number: 1, hash: `0x${"1".repeat(64)}` as `0x${string}`, timestamp: 1 }),
    anchorCapture: async () => {
      anchorCalls += 1;
      await new Promise<void>((resolve) => { releaseAnchor = resolve; });
      return { txHash: `0x${"c".repeat(64)}` as `0x${string}`, blockNumber: 2, gasUsed: "1" };
    },
  } as never);

  app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
  app.decorateRequest("userId", null);
  app.decorateRequest("apiKeyId", null);
  app.decorateRequest("operatorId", null);
  // Stands in for the API gate: a SIWE session proves the wallet and carries it as a bearer session.
  app.addHook("onRequest", async (req) => {
    const r = req as unknown as Record<string, unknown>;
    r.provenWallet = STAND_IN_caller;
    r.provenWalletVia = STAND_IN_caller ? "siwe-session" : null;
    r.provenWalletCarrier = STAND_IN_caller ? "bearer-session" : null;
    r.userId = STAND_IN_caller;
    // As the API gate does for a key made long ago: the key's record and the identity it names.
    const key = req.headers["x-test-key"];
    const named = req.headers["x-test-named"];
    if (typeof key === "string" && typeof named === "string") {
      r.provenWallet = null;
      r.provenWalletVia = null;
      r.provenWalletCarrier = null;
      r.apiKeyId = key;
      r.operatorId = named;
      r.userId = named;
    }
  });
  for (const routes of [captureRoutes, capture3dRoutes, captureSimRoutes, assetOutboundRoutes, evidenceEncryptedRoutes, telemetryRoutes, traceRoutes, escrowRoutes, diagnosticLogRoutes, marketplaceRoutes, artifactsRoutes]) {
    await app.register(routes);
  }
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeStore();
  setCaptureChainClientForTests(null);
  for (const name of ["PCC_ADMIN_KEY", "PCC_DIAGNOSTIC_BUNDLES_PER_OWNER", "PCC_DIAGNOSTIC_DECRYPT_ATTEMPTS", "PCC_CAPTURE_RUNNER_TIMEOUT_MS", "PCC_DEMO_ROUTES", "CAPTURE_REGISTRY_ADDRESS"]) delete process.env[name];
});

beforeEach(() => as(OWNER));

describe("a stranger gets the stranger's answer on every route", () => {
  it("capture.ts: upload naming another's job, anchor, status and the verdict list", async () => {
    const upload = {
      manifest: { class: CaptureClass.CC0, declaredAt: "2026-01-01T00:00:00.000Z", deviceFingerprint: "TEST_fp", mediaHash: "sha256:" + crypto.createHash("sha256").update("TEST").digest("hex") },
      captureBytesBase64: Buffer.from("TEST").toString("base64"),
    };
    as(STRANGER);
    const named = await call("POST", "/api/capture/upload", { ...upload, jobId: JOB });
    const absent = await call("POST", "/api/capture/upload", { ...upload, jobId: "TEST_job_absent" });
    expect(named.statusCode).toBe(404);
    expect(named.json()).toEqual(absent.json());
    const anchor = await call("POST", "/api/capture/anchor", { verdictId });
    const anchorAbsent = await call("POST", "/api/capture/anchor", { verdictId: crypto.randomUUID() });
    expect(anchor.statusCode).toBe(404);
    expect(anchor.json().error).toBe(anchorAbsent.json().error);
    expect((await call("GET", `/api/capture/status/${verdictId}`)).statusCode).toBe(404);
    expect((await call("GET", "/api/capture/verdicts")).json().verdicts).toEqual([]);
    as(OWNER);
    expect((await call("GET", `/api/capture/status/${verdictId}`)).statusCode).toBe(200);
    expect((await call("GET", "/api/capture/verdicts")).json().verdicts.map((v: { id: string }) => v.id)).toEqual([verdictId]);
    as(null);
    for (const [method, url] of [["POST", "/api/capture/upload"], ["POST", "/api/capture/anchor"], ["GET", `/api/capture/status/${verdictId}`], ["GET", "/api/capture/verdicts"], ["POST", "/api/capture/challenge"]] as const) {
      expect((await call(method, url, method === "POST" ? {} : undefined)).statusCode).toBe(401);
    }
  });

  it("capture.ts: two anchors of one verdict that arrive together send one transaction", async () => {
    as(OWNER);
    const first = call("POST", "/api/capture/anchor", { verdictId });
    await vi.waitFor(() => expect(releaseAnchor).not.toBeNull());
    const second = await call("POST", "/api/capture/anchor", { verdictId });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("anchor_in_progress");
    releaseAnchor!();
    expect((await first).statusCode).toBe(200);
    const third = await call("POST", "/api/capture/anchor", { verdictId });
    expect(third.json().status).toBe("already_anchored");
    expect(anchorCalls).toBe(1);
  });

  it("capture-3d.ts and capture-sim.ts: another's job, a model path not listed, and nobody", async () => {
    for (const [url, field] of [["/api/capture/3d-stream", "videoBytesBase64"], ["/api/capture/sim", "rolloutBytesBase64"]] as const) {
      as(STRANGER);
      const named = await call("POST", url, { [field]: Buffer.from("TEST").toString("base64"), jobId: JOB });
      expect(named.statusCode).toBe(404);
      expect(named.json().error).toBe("job_not_found");
      const model = await call("POST", url, { [field]: Buffer.from("TEST").toString("base64"), modelPath: "/srv/TEST/any.pt" });
      expect(model.statusCode).toBe(400);
      expect(model.json().error).toBe("model_not_listed");
      as(null);
      expect((await call("POST", url, { [field]: "VEVTVA==" })).statusCode).toBe(401);
    }
  });

  it("asset-outbound.ts: budget, demands and approval", async () => {
    _clearAssetOutboundForTests();
    const ownerDid = `did:pkh:eip155:31337:${OWNER}`;
    const now = new Date().toISOString();
    _seedBudgetForTests({ assetId: ASSET, ownerDid, budgetCapUSD: 100, dailyCapUSD: 50, spentTodayUSD: 0, spentLifetimeUSD: 0, requiresOwnerApproval: true, lastResetAt: now, createdAt: now, updatedAt: now });
    _seedDemandForTests({
      demandId: "dmd_TEST", assetId: ASSET, status: "owner_approval_required",
      budgetSnapshot: { budgetCapUSD: 100, dailyCapUSD: 50, spentTodayUSD: 0, spentLifetimeUSD: 0 } as never,
      request: { requiredCapabilityType: "TEST_type", maxPriceUSD: 5 } as never,
      createdAt: now, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    } as never);
    as(STRANGER);
    const budget = { ownerDid: `did:pkh:eip155:31337:${STRANGER}`, budgetCapUSD: 1, dailyCapUSD: 1 };
    expect((await call("PUT", `/api/assets/${ASSET}/budget`, budget)).statusCode).toBe(404);
    expect((await call("GET", `/api/assets/${ASSET}/budget`)).statusCode).toBe(404);
    expect((await call("POST", `/api/assets/${ASSET}/outbound-demand`, { description: "TEST demand", requiredCapabilityType: "TEST_type", maxPriceUSD: 1, minAssuranceTier: 0 })).statusCode).toBe(404);
    expect((await call("POST", `/api/assets/${ASSET}/outbound-demand/dmd_TEST/approve`, { approved: true, approverDid: "TEST_approver" })).statusCode).toBe(404);
    expect((await call("GET", `/api/assets/${ASSET}/outbound-demand`)).json()).toEqual({ demands: [], count: 0 });
    expect((await call("GET", `/api/assets/${ASSET}/outbound-demand/dmd_TEST`)).statusCode).toBe(404);
    // A first budget naming someone else as owner needs that owner's proof.
    const first = await call("PUT", "/api/assets/TEST_asset_new/budget", { ownerDid, budgetCapUSD: 1, dailyCapUSD: 1 });
    expect(first.statusCode).toBe(403);
    expect(first.json().error).toBe("owner_proof_required");
    as(null);
    expect((await call("PUT", "/api/assets/TEST_asset_new2/budget", { ownerDid, budgetCapUSD: 1, dailyCapUSD: 1 })).statusCode).toBe(403);
    expect((await call("GET", `/api/assets/${ASSET}/budget`)).statusCode).toBe(404);
    as(OWNER);
    const approved = await call("POST", `/api/assets/${ASSET}/outbound-demand/dmd_TEST/approve`, { approved: true, approverDid: "TEST_approver" });
    expect(approved.statusCode).toBe(200);
    expect((await call("GET", `/api/assets/${ASSET}/budget`)).json().spentLifetimeUSD).toBeGreaterThan(0);
  });

  it("evidence-encrypted.ts: bundle, capsule, grant, grants, archives, CIDs and Lit reads", async () => {
    as(STRANGER);
    for (const url of [`/api/evidence/encrypted/${BUNDLE}`, `/api/evidence/encrypted/${BUNDLE}/capsule`, `/api/evidence/${BUNDLE}/ipfs`, `/api/evidence/${BUNDLE}/lit-conditions`, "/api/evidence/ipfs/bafkreiTESTcid"]) {
      const res = await call("GET", url);
      expect(res.statusCode, url).toBe(404);
    }
    expect((await call("POST", `/api/evidence/encrypted/${BUNDLE}/grant`, { recipientAddress: STRANGER })).statusCode).toBe(404);
    expect((await call("POST", `/api/evidence/${BUNDLE}/lit-decrypt`, { authSig: {} })).statusCode).toBe(404);
    expect((await call("POST", `/api/evidence/${BUNDLE}/archive`)).statusCode).toBe(404);
    const archive = await call("POST", "/api/evidence/archive", { bundle: { id: BUNDLE, jobId: JOB } });
    expect(archive.statusCode).toBe(404);
    expect(archive.json().error).toBe("evidence_not_found");
    expect((await call("GET", `/api/evidence/grants/${OWNER}`)).json()).toEqual({ grants: [] });
    as(OWNER);
    expect((await call("GET", `/api/evidence/encrypted/${BUNDLE}`)).statusCode).toBe(200);
    expect((await call("GET", `/api/evidence/${BUNDLE}/ipfs`)).statusCode).toBe(200);
    as(null);
    expect((await call("GET", `/api/evidence/encrypted/${BUNDLE}`)).statusCode).toBe(401);
    expect((await call("POST", `/api/evidence/encrypted/${BUNDLE}/grant`, { recipientAddress: STRANGER })).statusCode).toBe(401);
    expect((await call("GET", `/api/evidence/grants/${OWNER}`)).json()).toEqual({ grants: [] });
  });

  it("telemetry.ts: only the job's machine or a party of the job emits for it", async () => {
    const emit = (jobId: string, key: string, named: string) =>
      app.inject({ method: "POST", url: "/api/telemetry/emit", headers: { "x-test-key": key, "x-test-named": named }, payload: { jobId, phase: "execution", status: "started" } });
    // The machine's own key, made long ago under the kernel's operator identity, goes on.
    expect((await emit(JOB, "TEST_machine_key", OWNER)).statusCode).toBe(200);
    const stranger = await emit(JOB, "TEST_stranger_key", STRANGER);
    const absent = await emit("TEST_job_absent", "TEST_stranger_key", STRANGER);
    expect(stranger.statusCode).not.toBe(200);
    expect(stranger.statusCode).toBe(absent.statusCode);
    expect(stranger.json()).toEqual(absent.json());
    as(OWNER);
    expect((await call("POST", "/api/telemetry/emit", { jobId: JOB, phase: "execution", status: "started" })).statusCode).toBe(403);
  });

  it("telemetry.ts: the audit log is the admin's and the stats count only a caller's jobs", async () => {
    as(STRANGER);
    expect((await call("GET", "/api/telemetry/audit")).statusCode).toBe(403);
    expect((await call("GET", "/api/telemetry/stats")).json().stats.totalJobs).toBe(0);
    expect((await call("GET", `/api/telemetry/jobs/${JOB}`)).statusCode).toBe(404);
    as(OWNER);
    expect((await call("GET", "/api/telemetry/audit")).statusCode).toBe(403);
    expect((await call("GET", "/api/telemetry/stats")).json().stats.totalJobs).toBe(1);
    const admin = await app.inject({ method: "GET", url: "/api/telemetry/audit", headers: { "x-admin-key": ADMIN } });
    expect(admin.statusCode).toBe(200);
    as(null);
    expect((await call("GET", "/api/telemetry/audit")).statusCode).toBe(401);
    expect((await call("GET", "/api/telemetry/stats")).statusCode).toBe(401);
  });

  it("traces.ts: a trace naming a job is shown only to a party of that job", async () => {
    as(STRANGER);
    expect((await call("GET", "/api/traces")).json().traces).toEqual([]);
    expect((await call("GET", "/api/traces/TEST_trace_owned")).statusCode).toBe(404);
    as(OWNER);
    expect((await call("GET", "/api/traces")).json().traces.map((t: { traceId: string }) => t.traceId)).toContain("TEST_trace_owned");
    expect((await call("GET", "/api/traces/TEST_trace_owned")).statusCode).toBe(200);
    as(null);
    expect((await call("GET", "/api/traces")).json().traces).toEqual([]);
    expect((await call("GET", "/api/traces/TEST_trace_owned")).statusCode).toBe(404);
  });

  it("escrow.ts: the stored escrow list and record", async () => {
    as(STRANGER);
    expect((await call("GET", "/api/escrow")).json().escrows).toEqual([]);
    const own = await call("GET", `/api/escrow/${ESCROW}`);
    const absent = await call("GET", "/api/escrow/TEST_escrow_absent");
    expect(own.statusCode).toBe(absent.statusCode);
    expect(own.json().error).toBe(absent.json().error);
    as(OWNER);
    expect((await call("GET", "/api/escrow")).json().escrows).toHaveLength(1);
    expect((await call("GET", `/api/escrow/${ESCROW}`)).statusCode).toBe(200);
    as(null);
    expect((await call("GET", "/api/escrow")).statusCode).toBe(401);
    expect((await call("GET", `/api/escrow/${ESCROW}`)).statusCode).toBe(401);
  });

  it("escrow.ts: the gateway's chain writes are the admin's, for a stranger and for nobody", async () => {
    const address = "0x" + "1".repeat(40);
    const writes = ["fund", "release/0", "dispute/0", "deposit-bond/0", "evidence/0", "attestation/0"];
    for (const who of [STRANGER, null]) {
      as(who);
      for (const w of writes) {
        const res = await call("POST", `/api/escrow/chain/${address}/${w}`, { evidenceBundleHash: "0x" + "c".repeat(64) });
        expect(res.statusCode, w).toBe(403);
        expect(res.json().reason, w).toBe("admin_required");
      }
      expect((await call("POST", `/api/escrow/chain/${address}/approve`, {})).statusCode).toBe(410);
    }
  });

  it("diagnostic-logs.ts: own places, owner-only reads and limited code guesses", async () => {
    _clearDiagnosticUploadsForTests();
    const bundle = { kernelId: KERNEL, encrypted: { ciphertext_b64: "AAAA", iv_b64: "AAAA", salt_b64: "AAAA", tag_b64: "AAAAAAAAAAAAAAAAAAAAAA==" } };
    as(OWNER);
    const mine = (await call("POST", "/api/operator/diagnostics", bundle)).json().uploadId as string;
    as(STRANGER);
    const named = await call("POST", "/api/operator/diagnostics", bundle);
    expect(named.statusCode).toBe(403);
    expect(named.json().error).not.toBe("diagnostic_space_full");
    // A node whose kernel is not registered yet still sends its logs; they are filed as "unknown".
    const early = await call("POST", "/api/operator/diagnostics", { kernelId: "TEST_kernel_not_registered", encrypted: bundle.encrypted });
    expect(early.statusCode).toBe(200);
    expect((await call("GET", `/api/operator/diagnostics/${early.json().uploadId}`)).json().kernelId).toBe("unknown");
    const unnamed = { encrypted: bundle.encrypted };
    for (let i = 0; i < 4; i++) expect((await call("POST", "/api/operator/diagnostics", unnamed)).statusCode).toBe(200);
    expect((await call("GET", `/api/operator/diagnostics/${mine}`)).statusCode).toBe(404);
    expect((await call("POST", "/api/operator/diagnostics/decrypt", { uploadId: mine, retrievalCode: "TEST" })).statusCode).toBe(404);
    expect((await call("GET", "/api/operator/diagnostics")).json().total).toBe(2);
    as(OWNER);
    expect((await call("GET", `/api/operator/diagnostics/${mine}`)).statusCode).toBe(200);
    const list = (await call("GET", "/api/operator/diagnostics")).json();
    expect(list.uploads.map((u: { id: string }) => u.id)).toEqual([mine]);
    expect(list.uploads[0].ip).toBeUndefined();
    expect((await call("POST", "/api/operator/diagnostics/decrypt", { uploadId: mine, retrievalCode: "TEST_wrong" })).statusCode).toBe(403);
    expect((await call("POST", "/api/operator/diagnostics/decrypt", { uploadId: mine, retrievalCode: "TEST_wrong" })).statusCode).toBe(403);
    const third = await call("POST", "/api/operator/diagnostics/decrypt", { uploadId: mine, retrievalCode: "TEST_wrong" });
    expect(third.statusCode).toBe(429);
    as(null);
    expect((await call("POST", "/api/operator/diagnostics", bundle)).statusCode).toBe(401);
    expect((await call("GET", `/api/operator/diagnostics/${mine}`)).statusCode).toBe(404);
    expect((await call("GET", "/api/operator/diagnostics")).json().total).toBe(0);
  });

  it("diagnostic-logs.ts: guesses sent together still count against the limit", async () => {
    _clearDiagnosticUploadsForTests();
    const bundle = { kernelId: KERNEL, encrypted: { ciphertext_b64: "AAAA", iv_b64: "AAAA", salt_b64: "AAAA", tag_b64: "AAAAAAAAAAAAAAAAAAAAAA==" } };
    as(OWNER);
    const mine = (await call("POST", "/api/operator/diagnostics", bundle)).json().uploadId as string;
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => call("POST", "/api/operator/diagnostics/decrypt", { uploadId: mine, retrievalCode: "TEST_wrong" })),
    );
    const codes = answers.map((a) => a.statusCode);
    expect(codes.filter((c) => c === 403)).toHaveLength(2);
    expect(codes.filter((c) => c === 429)).toHaveLength(4);
  });

  it("diagnostic-logs.ts: a right code takes no attempt away", async () => {
    _clearDiagnosticUploadsForTests();
    const { pbkdf2Sync, randomBytes, createCipheriv } = await import("node:crypto");
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", pbkdf2Sync("TEST_code", salt, 100_000, 32, "sha256"), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ TEST_log: 1 })), cipher.final()]);
    const encrypted = { ciphertext_b64: ciphertext.toString("base64"), iv_b64: iv.toString("base64"), salt_b64: salt.toString("base64"), tag_b64: cipher.getAuthTag().toString("base64") };
    as(OWNER);
    const mine = (await call("POST", "/api/operator/diagnostics", { kernelId: KERNEL, encrypted })).json().uploadId as string;
    for (let i = 0; i < 3; i++) {
      const res = await call("POST", "/api/operator/diagnostics/decrypt", { uploadId: mine, retrievalCode: "TEST_code" });
      expect(res.json()).toEqual({ decrypted: true, bundle: { TEST_log: 1 } });
    }
  });

  it("marketplace.ts: orders are their buyer's", async () => {
    as(STRANGER);
    expect((await call("GET", "/api/marketplace/orders")).json().orders).toEqual([]);
    expect((await call("GET", "/api/marketplace/orders/ord-demo-001")).statusCode).toBe(404);
    as(null);
    expect((await call("GET", "/api/marketplace/orders")).json().orders).toEqual([]);
    expect((await call("GET", "/api/marketplace/orders/ord-demo-001")).statusCode).toBe(404);
    const admin = await app.inject({ method: "GET", url: "/api/marketplace/orders", headers: { "x-admin-key": ADMIN } });
    expect(admin.json().orders.length).toBeGreaterThan(0);
  });

  it("artifacts.ts: the public list and a public dashboard never show who owns it", async () => {
    as(OWNER);
    const created = await call("POST", "/api/artifacts", { name: "TEST board", visibility: "public", manifest: { csd: "pcc://artifacts/dashboard/v1", title: "TEST", sections: [] } });
    if (created.statusCode !== 201) throw new Error(`artifact create failed: ${created.body}`);
    as(STRANGER);
    const list = (await call("GET", "/api/artifacts")).json();
    expect(list.entries.length).toBeGreaterThan(0);
    for (const entry of list.entries) expect(entry).not.toHaveProperty("owner");
    expect((await call("GET", `/api/artifacts/${created.json().id}`)).json()).not.toHaveProperty("owner");
    as(null);
    expect((await call("GET", `/api/artifacts/${created.json().id}`)).json()).not.toHaveProperty("owner");
  });
});

