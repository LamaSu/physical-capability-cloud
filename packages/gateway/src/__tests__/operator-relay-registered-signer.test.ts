import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import nacl from "tweetnacl";
import { operatorRelayRoutes } from "../routes/operator-relay.js";
import { jobRoutes } from "../routes/jobs.js";
import { kernelRoutes } from "../routes/kernels.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";

// The package generated and persisted by the Python node test.
const fixture = JSON.parse(readFileSync(new URL(
  "../../../pcc-node/tests/fixtures/job-evidence-package-v1.json",
  import.meta.url,
), "utf8"));

const signerPublicKey: string = fixture.bundle.signerPublicKey;

interface SigningColumns {
  signingKeyAlgorithm?: string | null;
  signingKeyPublicKey?: string | null;
  signingAddress?: string | null;
}

/** The fixture package with one hex digit of its signature value changed. */
function withChangedSignature(): Record<string, unknown> {
  const bundle = structuredClone(fixture.bundle);
  const value: string = bundle.kernelSignature.value;
  bundle.kernelSignature.value = `${value[0] === "0" ? "1" : "0"}${value.slice(1)}`;
  return bundle;
}

describe("operator relay checks a node package against the kernel's registered signer", () => {
  let app: FastifyInstance;
  let operator: string;

  async function setUp(signing: SigningColumns): Promise<void> {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: true });

    const repos = getRepos();
    const seededKernel = repos.kernels.findById("kernel-nyc")!;
    operator = seededKernel.operatorAddress;
    repos.kernels.insert({
      ...seededKernel,
      id: fixture.kernelId,
      signingKeyAlgorithm: null,
      signingKeyPublicKey: null,
      signingAddress: null,
      ...signing,
    });
    repos.jobs.insert({
      ...repos.jobs.findAll()[0]!,
      id: fixture.jobId,
      kernelId: fixture.kernelId,
      evidenceBundleId: null,
    });

    app = Fastify({ logger: false });
    const { rawKey } = provisionApiKey({
      operatorId: operator,
      name: "operator-relay-registered-signer-test",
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
  }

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

  const rows = () => getRepos().evidence.findByJob(fixture.jobId);

  const refusal = (reason: string) => ({
    error: "evidence_signature_unverified",
    reason,
    stored: false,
    jobId: fixture.jobId,
  });

  beforeEach(() => {
    closeStore();
  });

  afterEach(async () => {
    await app?.close();
    closeStore();
  });

  it("refuses a package when the kernel's registered ed25519 key is another key", async () => {
    const otherKey = `0x${Buffer.from(nacl.sign.keyPair().publicKey).toString("hex")}`;
    await setUp({ signingKeyAlgorithm: "ed25519", signingKeyPublicKey: otherKey });

    const res = await postBundle(fixture.bundle);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(refusal("signer_not_registered"));
    expect(rows()).toHaveLength(0);
  });

  it("stores and verifies a package signed by the registered key, once", async () => {
    await setUp({ signingKeyAlgorithm: "ed25519", signingKeyPublicKey: signerPublicKey });

    const first = await postBundle(fixture.bundle);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      stored: true,
      jobId: fixture.jobId,
      contentHash: fixture.bundle.bundleHash,
      hashModel: "device_signed_document",
      deviceSigned: true,
      signatureVerified: true,
    });
    expect(rows()).toHaveLength(1);

    const again = await postBundle(fixture.bundle);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      stored: true,
      bundleId: first.json().bundleId,
      alreadyStored: true,
      signatureVerified: true,
    });
    expect(rows()).toHaveLength(1);
  });

  it("matches the registered key regardless of hex case", async () => {
    const upper = `0x${signerPublicKey.replace(/^0x/i, "").toUpperCase()}`;
    await setUp({ signingKeyAlgorithm: "ed25519", signingKeyPublicKey: upper });

    const res = await postBundle(fixture.bundle);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ stored: true, signatureVerified: true });
    expect(rows()).toHaveLength(1);
  });

  it("refuses a package from the registered signer whose signature value was changed", async () => {
    await setUp({ signingKeyAlgorithm: "ed25519", signingKeyPublicKey: signerPublicKey });

    const res = await postBundle(withChangedSignature());
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(refusal("signature_invalid"));
    expect(rows()).toHaveLength(0);
  });

  it("refuses a changed-signature replay of a stored package and leaves the stored row alone", async () => {
    await setUp({ signingKeyAlgorithm: "ed25519", signingKeyPublicKey: signerPublicKey });

    const accepted = await postBundle(fixture.bundle);
    expect(accepted.statusCode).toBe(200);
    const before = rows();
    expect(before).toHaveLength(1);

    const replay = await postBundle(withChangedSignature());
    expect(replay.statusCode).toBe(422);
    expect(replay.json()).toEqual(refusal("signature_invalid"));
    const after = rows();
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before[0]);
    expect(after[0].kernelSignature).toEqual(fixture.bundle.kernelSignature);
  });

  it("refuses an ed25519 package for a kernel registered only with a secp256k1 address", async () => {
    await setUp({ signingAddress: "0x1111111111111111111111111111111111111111" });

    const res = await postBundle(fixture.bundle);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(refusal("signer_not_registered"));
    expect(rows()).toHaveLength(0);
  });

  it("stores the package unverified when the kernel has no registered signer", async () => {
    await setUp({});

    const res = await postBundle(fixture.bundle);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      stored: true,
      deviceSigned: true,
      signatureVerified: false,
    });
    expect(rows()).toHaveLength(1);
  });
});
