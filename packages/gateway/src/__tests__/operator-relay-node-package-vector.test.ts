import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import nacl from "tweetnacl";
import { canonicalize, sha256 } from "@pcc/spec";
import { operatorRelayRoutes } from "../routes/operator-relay.js";
import { jobRoutes } from "../routes/jobs.js";
import { kernelRoutes } from "../routes/kernels.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";

// This is the package generated and recovered by the Python node test, not a
// TypeScript reconstruction of the document or its signatures.
const fixture = JSON.parse(readFileSync(new URL(
  "../../../pcc-node/tests/fixtures/job-evidence-package-v1.json",
  import.meta.url,
), "utf8"));

describe("operator relay accepts the node's persisted job-evidence vector", () => {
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
      name: "operator-relay-node-package-vector-test",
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
    await app.close();
    closeStore();
  });

  it("verifies the node's package and both log-entry signatures with tweetnacl", () => {
    const { bundle } = fixture;
    const publicKey = Buffer.from(bundle.signerPublicKey.replace(/^0x/, ""), "hex");
    expect(bundle.kernelSignature).toMatchObject({
      signer: bundle.signerPublicKey,
      algorithm: "ed25519",
    });
    expect(nacl.sign.detached.verify(
      Buffer.from(bundle.bundleHash, "utf8"),
      Buffer.from(bundle.kernelSignature.value, "hex"),
      publicKey,
    )).toBe(true);

    expect(bundle.logChain).toHaveLength(2);
    for (const entry of bundle.logChain) {
      expect(entry.payload.kernelSignature).toMatchObject({
        signer: bundle.signerPublicKey,
        algorithm: "ed25519",
      });
      expect(nacl.sign.detached.verify(
        Buffer.from(entry.payload.entryHash, "utf8"),
        Buffer.from(entry.payload.kernelSignature.value, "hex"),
        publicKey,
      )).toBe(true);
    }
  });

  it("reproduces the node's document hash with the shared spec canonicalizer", async () => {
    const document = structuredClone(fixture.bundle);
    delete document.bundleHash;
    delete document.kernelSignature;
    expect(await sha256(canonicalize(document))).toBe(fixture.bundle.bundleHash);
  });

  it("rejects a changed log character, then stores the exact node package", async () => {
    const edited = structuredClone(fixture.bundle);
    const raw = edited.logChain[1].payload.rawContent;
    edited.logChain[1].payload.rawContent = `${raw[0] === "X" ? "Y" : "X"}${raw.slice(1)}`;

    const postBundle = (bundle: Record<string, unknown>) => app.inject({
      method: "POST",
      url: "/api/operator/evidence",
      headers: { "x-test-proven-wallet": operator },
      payload: {
        jobId: fixture.jobId,
        kernelId: fixture.kernelId,
        evidence: { bundle },
      },
    });

    expect(getRepos().evidence.findByJob(fixture.jobId)).toEqual([]);
    const refused = await postBundle(edited);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      stored: false,
      jobId: fixture.jobId,
      error: "bundle_hash_mismatch",
    });
    expect(getRepos().evidence.findByJob(fixture.jobId)).toEqual([]);

    // Submit the exact package once, including when the relay permits only one
    // accepted package per job.
    const accepted = await postBundle(fixture.bundle);
    expect(accepted.statusCode).toBe(200);
    const receipt = accepted.json();
    expect(receipt).toMatchObject({
      stored: true,
      jobId: fixture.jobId,
      contentHash: fixture.bundle.bundleHash,
      hashModel: "device_signed_document",
      eventsStored: 0,
      deviceSigned: true,
      signatureVerified: false,
    });
    expect(receipt.bundleId).toMatch(/^ev-/);
    const rows = getRepos().evidence.findByJob(fixture.jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(receipt.bundleId);
    expect(rows[0].bundleHash).toBe(fixture.bundle.bundleHash);
    expect(rows[0].kernelSignature).toEqual(fixture.bundle.kernelSignature);
  });
});
