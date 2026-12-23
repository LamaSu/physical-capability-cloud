import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { canonicalize, computeLogEntryHash, sha256 } from "@pcc/spec";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { jobRoutes } from "../routes/jobs.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRelayRoutes } from "../routes/operator-relay.js";
import { extractNodeSignedBundle } from "../services/device-evidence-settlement.js";
import { commitRelayEvidence } from "../services/relay-evidence-commitment.js";

// Use the persisted package emitted by pcc-node, including its original signatures.
const fixture = JSON.parse(readFileSync(new URL(
  "../../../pcc-node/tests/fixtures/job-evidence-package-v1.json",
  import.meta.url,
), "utf8"));
const job = { jobId: fixture.jobId, kernelId: fixture.kernelId };
const cloneBundle = () => structuredClone(fixture.bundle);

async function rehash(bundle: ReturnType<typeof cloneBundle>) {
  const document = { ...bundle };
  delete document.bundleHash;
  delete document.kernelSignature;
  bundle.bundleHash = await sha256(canonicalize(document));
  return bundle;
}

function commitBundle(bundle: ReturnType<typeof cloneBundle>) {
  const evidence = { bundle };
  const captured = extractNodeSignedBundle(evidence);
  expect(captured).not.toBeNull();
  return commitRelayEvidence(evidence, captured, job);
}

describe("commitRelayEvidence checks the node's versioned job-evidence package", () => {
  it("accepts the unmodified persisted fixture with its original document hash", async () => {
    const evidence = { bundle: cloneBundle() };
    await expect(commitRelayEvidence(evidence, extractNodeSignedBundle(evidence), job)).resolves.toEqual({
      ok: true,
      commitment: {
        bundleHash: fixture.bundle.bundleHash,
        hashModel: "device_signed_document",
        events: [],
      },
    });
  });

  const mutations: Array<{
    name: string;
    reason: string;
    edit: (bundle: ReturnType<typeof cloneBundle>) => void | Promise<void>;
  }> = [
    { name: "an empty chain", reason: "chain_empty", edit: (b) => { b.logChain = []; } },
    { name: "only the log entry", reason: "chain_broken", edit: (b) => { b.logChain = [b.logChain[1]]; } },
    { name: "swapped entries", reason: "chain_broken", edit: (b) => { b.logChain.reverse(); } },
    { name: "three entries", reason: "document_malformed", edit: (b) => { b.logChain.push(structuredClone(b.logChain[1])); } },
    { name: "a broken second link", reason: "chain_broken", edit: (b) => { b.logChain[1].payload.previousHash = `sha256:${"a".repeat(64)}`; } },
    {
      name: "a rehashed record entry that no longer commits the record",
      reason: "record_not_committed",
      edit: async (b) => {
        const payload = b.logChain[0].payload;
        payload.rawContent = `${payload.rawContent} changed`;
        payload.entryHash = await computeLogEntryHash(payload.rawContent, payload.source, payload.capturedAt);
      },
    },
    { name: "edited log content with an unchanged entry hash", reason: "entry_hash_mismatch", edit: (b) => { b.logChain[1].payload.rawContent += " changed"; } },
    { name: "the log entry id at position zero", reason: "chain_broken", edit: (b) => { b.logChain[0].payload.entryId = `${b.runId}:log`; } },
    { name: "a timestamp different from capturedAt", reason: "document_malformed", edit: (b) => { b.logChain[0].timestamp = "2026-12-23T00:00:02Z"; } },
    {
      name: "a different canonical record without changing the record entry",
      reason: "record_not_committed",
      edit: (b) => { b.recordCanonical = canonicalize({ ...JSON.parse(b.recordCanonical), passed: false }); },
    },
    { name: "non-canonical record JSON", reason: "document_malformed", edit: (b) => { b.recordCanonical = ` ${b.recordCanonical}\n`; } },
    { name: "an extra document key", reason: "document_malformed", edit: (b) => { b.extra = true; } },
    { name: "a missing canonical record", reason: "document_malformed", edit: (b) => { delete b.recordCanonical; } },
    { name: "a document signer different from signerPublicKey", reason: "signer_mismatch", edit: (b) => { b.signerPublicKey = `0x${"a".repeat(64)}`; } },
    { name: "an entry signer different from signerPublicKey", reason: "signer_mismatch", edit: (b) => { b.logChain[0].payload.kernelSignature.signer = `0x${"a".repeat(64)}`; } },
    { name: "an entry with another signature algorithm", reason: "signer_mismatch", edit: (b) => { b.logChain[1].payload.kernelSignature.algorithm = "sha256"; } },
    { name: "invalid record JSON", reason: "document_malformed", edit: (b) => { b.recordCanonical = "{"; } },
    { name: "a null record", reason: "document_malformed", edit: (b) => { b.recordCanonical = "null"; } },
    { name: "a non-string canonical record", reason: "document_malformed", edit: (b) => { b.recordCanonical = 1; } },
    { name: "an uppercase claim", reason: "document_malformed", edit: (b) => { b.claim = b.claim.toUpperCase(); } },
    { name: "an empty operation", reason: "document_malformed", edit: (b) => { b.operation = ""; } },
    { name: "an empty run id", reason: "document_malformed", edit: (b) => { b.runId = ""; } },
    { name: "a run id longer than 256 characters", reason: "document_malformed", edit: (b) => { b.runId = "r".repeat(257); } },
    { name: "a non-array chain", reason: "document_malformed", edit: (b) => { b.logChain = null; } },
    { name: "a null entry", reason: "document_malformed", edit: (b) => { b.logChain[0] = null; } },
    { name: "an extra entry key", reason: "document_malformed", edit: (b) => { b.logChain[0].extra = true; } },
    { name: "an incorrect entry type", reason: "document_malformed", edit: (b) => { b.logChain[0].type = "execution_completed"; } },
    { name: "a null payload", reason: "document_malformed", edit: (b) => { b.logChain[0].payload = null; } },
    { name: "an extra payload key", reason: "document_malformed", edit: (b) => { b.logChain[0].payload.extra = true; } },
    { name: "non-string raw content", reason: "document_malformed", edit: (b) => { b.logChain[0].payload.rawContent = null; } },
  ];

  it.each(mutations)("refuses $name after the document hash is recomputed", async ({ edit, reason }) => {
    const bundle = cloneBundle();
    await edit(bundle);
    await rehash(bundle);
    await expect(commitBundle(bundle)).resolves.toEqual({
      ok: false,
      refusal: { error: "evidence_incomplete", reason },
    });
  });

  it("accepts a package containing only the record entry", async () => {
    const bundle = cloneBundle();
    bundle.logChain = [bundle.logChain[0]];
    await rehash(bundle);
    await expect(commitBundle(bundle)).resolves.toMatchObject({
      ok: true,
      commitment: { bundleHash: bundle.bundleHash, hashModel: "device_signed_document" },
    });
  });

  it("preserves the existing result for a document without a schema key", async () => {
    const bundle = cloneBundle();
    delete bundle.schema;
    await rehash(bundle);
    await expect(commitBundle(bundle)).resolves.toMatchObject({ ok: true });
  });

  it.each([null, "pcc-node.job-evidence/2", "PCC-NODE.JOB-EVIDENCE/1"])(
    "does not apply completeness checks to schema %s",
    async (schema) => {
      const bundle = cloneBundle();
      bundle.schema = schema;
      bundle.logChain = [];
      await rehash(bundle);
      await expect(commitBundle(bundle)).resolves.toMatchObject({ ok: true });
    },
  );

  it("keeps job, kernel, and document hash refusals ahead of completeness checks", async () => {
    const bundle = cloneBundle();
    bundle.logChain = [];
    const evidence = { bundle };
    const captured = extractNodeSignedBundle(evidence);
    await expect(commitRelayEvidence(evidence, captured, { ...job, jobId: "another-job" })).resolves.toEqual({
      ok: false, refusal: { error: "job_mismatch" },
    });
    await expect(commitRelayEvidence(evidence, captured, { ...job, kernelId: "another-kernel" })).resolves.toEqual({
      ok: false, refusal: { error: "kernel_mismatch" },
    });
    await expect(commitRelayEvidence(evidence, captured, job)).resolves.toEqual({
      ok: false, refusal: { error: "bundle_hash_mismatch" },
    });
  });

  it("refuses unsupported document signature metadata even when capture is supplied", async () => {
    const bundle = cloneBundle();
    const captured = extractNodeSignedBundle({ bundle });
    bundle.kernelSignature.algorithm = "sha256";
    await rehash(bundle);
    await expect(commitRelayEvidence({ bundle }, captured, job)).resolves.toEqual({
      ok: false, refusal: { error: "evidence_incomplete", reason: "signer_mismatch" },
    });
  });
});

describe("operator relay refuses an incomplete node package before storage", () => {
  let app: FastifyInstance;
  let operator: string;

  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: true });
    const repos = getRepos();
    const seededKernel = repos.kernels.findById("kernel-nyc")!;
    operator = seededKernel.operatorAddress;
    repos.kernels.insert({ ...seededKernel, id: fixture.kernelId });
    repos.jobs.insert({
      ...repos.jobs.findAll()[0]!,
      id: fixture.jobId,
      kernelId: fixture.kernelId,
      evidenceBundleId: null,
    });

    app = Fastify({ logger: false });
    const { rawKey } = provisionApiKey({
      operatorId: operator,
      name: "relay-node-package-completeness-test",
      scopes: ["*"],
    });
    app.addHook("onRequest", async (req) => {
      req.headers.authorization ??= `Bearer ${rawKey}`;
      const proven = req.headers["x-test-proven-wallet"];
      if (typeof proven === "string") {
        (req as unknown as { provenWallet: string }).provenWallet = proven;
        req.provenWalletCarrier = "key";
      }
    });
    await app.register(apiGate);
    await app.register(kernelRoutes);
    await app.register(jobRoutes);
    await app.register(operatorRelayRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    closeStore();
  });

  it("refuses the empty chain, accepts the exact fixture, and checks restart redeliveries", async () => {
    const repos = getRepos();
    const statusBefore = repos.jobs.findById(fixture.jobId)!.status;
    const incomplete = cloneBundle();
    incomplete.logChain = [];
    await rehash(incomplete);
    const postBundle = (bundle: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/api/operator/evidence",
      headers: { "x-test-proven-wallet": operator },
      payload: { jobId: fixture.jobId, kernelId: fixture.kernelId, evidence: { bundle } },
    });

    expect(repos.evidence.findByJob(fixture.jobId)).toEqual([]);
    const refused = await postBundle(incomplete);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ stored: false, error: "evidence_incomplete", reason: "chain_empty" });
    expect(repos.evidence.findByJob(fixture.jobId)).toEqual([]);
    expect(repos.jobs.findById(fixture.jobId)!.status).toBe(statusBefore);

    const accepted = await postBundle(fixture.bundle);
    expect(accepted.statusCode).toBe(200);
    const receipt = accepted.json();
    expect(receipt).toMatchObject({
      stored: true,
      jobId: fixture.jobId,
      contentHash: fixture.bundle.bundleHash,
      hashModel: "device_signed_document",
      signatureVerified: false,
    });
    const rows = repos.evidence.findByJob(fixture.jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0].bundleHash).toBe(fixture.bundle.bundleHash);
    expect(repos.jobs.findById(fixture.jobId)!.status).toBe(statusBefore);

    const refusedAfterStorage = await postBundle(incomplete);
    expect(refusedAfterStorage.statusCode).toBe(422);
    expect(refusedAfterStorage.json()).toMatchObject({ stored: false, error: "evidence_incomplete" });
    expect(repos.evidence.findByJob(fixture.jobId)).toEqual(rows);

    const redelivered = await postBundle(fixture.bundle);
    expect(redelivered.statusCode).toBe(200);
    expect(redelivered.json()).toMatchObject({ ...receipt, alreadyStored: true, signatureVerified: false });
    expect(repos.evidence.findByJob(fixture.jobId)).toEqual(rows);
    expect(repos.jobs.findById(fixture.jobId)!.status).toBe(statusBefore);
  });
});
