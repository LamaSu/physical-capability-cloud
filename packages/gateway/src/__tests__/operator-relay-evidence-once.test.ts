import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import nacl from "tweetnacl";
import { canonicalize, computeLogEntryHash, GENESIS_HASH, hashBundle, hashEvent, sha256, type EvidenceEvent } from "@pcc/spec";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { closeStore, getRepos, initStore } from "../db.js";
import { apiGate } from "../middleware/api-gate.js";
import { jobRoutes } from "../routes/jobs.js";
import { kernelRoutes } from "../routes/kernels.js";
import { operatorRelayRoutes } from "../routes/operator-relay.js";

const keyA = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
const keyC = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(11));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function signature(bundleHash: string, key = keyA) {
  return {
    signer: `0x${hex(key.publicKey)}`,
    algorithm: "ed25519",
    value: hex(nacl.sign.detached(new TextEncoder().encode(bundleHash), key.secretKey)),
  };
}

function recordCanonicalFor(reading: number) {
  return canonicalize({ state: "completed", result: { wavelengthNm: 450, readings: { A1: reading } } });
}

// A complete pcc-node.job-evidence/1 package. pcc-node's job port signs the UTF-8 digest of the
// canonical document, without bundleHash or kernelSignature. Its first log entry commits the
// record text exactly as sent. Fixed keys keep redelivery fixtures identical.
async function signedDocument(jobId: string, kernelId: string, reading = 0.412, key = keyA) {
  const claim = "ab".repeat(32);
  const operation = "plate_read";
  const runId = "run-000003";
  const recordCanonical = recordCanonicalFor(reading);
  const recordEntry = '{"claim":' + JSON.stringify(claim) + ',"jobId":' + JSON.stringify(jobId) +
    ',"kernelId":' + JSON.stringify(kernelId) + ',"operation":' + JSON.stringify(operation) +
    ',"record":' + recordCanonical + ',"runId":' + JSON.stringify(runId) + '}';
  const logChain = [];
  let previousHash = GENESIS_HASH;
  for (const [index, [rawContent, source, capturedAt]] of [
    [recordEntry, "device:run", "2026-10-04T01:25:00Z"],
    ["read complete", "device:stdout", "2026-10-04T01:25:01Z"],
  ].entries()) {
    const entryHash = await computeLogEntryHash(rawContent, source, capturedAt);
    logChain.push({
      type: "log_hash_chain_entry",
      timestamp: capturedAt,
      payload: {
        rawContent,
        source,
        capturedAt,
        entryId: `${runId}:${index === 0 ? "record" : "log"}`,
        previousHash,
        entryHash,
        kernelSignature: signature(entryHash, key),
      },
    });
    previousHash = entryHash;
  }
  const document = {
    schema: "pcc-node.job-evidence/1",
    jobId,
    kernelId,
    claim,
    operation,
    runId,
    recordCanonical,
    logChain,
    signerPublicKey: `0x${hex(key.publicKey)}`,
  };
  const bundleHash = await sha256(canonicalize(document));
  return { ...document, bundleHash, kernelSignature: signature(bundleHash, key) };
}

async function eventBundle(jobId: string, kernelId: string) {
  const raw = [
    {
      type: "execution_completed",
      timestamp: "2026-10-04T01:25:00.000Z",
      source: { deviceId: "printer-1", deviceType: "fdm", kernelId },
      payload: { ok: true, jobId },
    },
    {
      type: "cv_inspection_result",
      timestamp: "2026-10-04T01:25:01.000Z",
      source: { deviceId: "printer-1", deviceType: "fdm", kernelId },
      payload: { passed: true, jobId },
    },
  ];
  const events = await Promise.all(raw.map(async (event) => ({
    ...event,
    hash: await hashEvent(event as Omit<EvidenceEvent, "hash" | "id">),
  })));
  const bundleHash = await hashBundle(events as unknown as EvidenceEvent[]);
  return { jobId, assuranceTier: 2, events, bundleHash, kernelSignature: signature(bundleHash) };
}

function seededJob() {
  const jobs = getRepos().jobs.findAll().filter((job) => job.kernelId);
  expect(jobs.length, "the seed must hold a job with a kernel").toBeGreaterThan(0);
  const job = jobs.find((candidate) => getRepos().evidence.findByJob(candidate.id).length === 0);
  expect(job, "the seed must hold a job with a kernel and no evidence").toBeTruthy();
  return job!;
}

async function buildApp() {
  initStore({ seed: true });
  const job = seededJob();
  const kernel = getRepos().kernels.findById(job.kernelId!);
  expect(kernel, "the seeded job's kernel must exist").toBeTruthy();
  const operator = kernel!.operatorAddress;
  const { rawKey } = provisionApiKey({ operatorId: operator, name: "operator-evidence-once-test", scopes: ["*"] });
  const app = Fastify({ logger: false });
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
  return { app, job, operator };
}

describe("POST /api/operator/evidence keeps one node-signed package per job and key", () => {
  let app: FastifyInstance;
  let job: ReturnType<typeof seededJob>;
  let operator: string;

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", ":memory:");
    vi.stubEnv("PCC_DB_PATH", ":memory:");
    ({ app, job, operator } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
    closeStore();
    vi.unstubAllEnvs();
  });

  const rows = () => getRepos().evidence.findByJob(job.id);
  const post = (evidence: Record<string, unknown>) => app.inject({
    method: "POST",
    url: "/api/operator/evidence",
    headers: { "x-test-proven-wallet": operator },
    payload: { jobId: job.id, kernelId: job.kernelId, evidence },
  });

  function expectReceipt(
    body: Record<string, unknown>,
    contentHash: string,
    hashModel: string,
    eventsStored: number,
    deviceSigned = true,
  ) {
    expect(body).toEqual({
      stored: true,
      jobId: job.id,
      bundleId: expect.stringMatching(/^ev-/),
      contentHash,
      hashModel,
      eventsStored,
      deviceSigned,
      signatureVerified: false,
      timestamp: expect.any(String),
    });
    expect(body.timestamp).toBe(getRepos().evidence.findById(body.bundleId as string)!.createdAt);
  }

  it("returns A's original receipt after a restart, refuses B from the same key, and still accepts A", async () => {
    const a = await signedDocument(job.id, job.kernelId!);
    const first = await post({ bundle: a });
    expect(first.statusCode).toBe(200);
    const receipt = first.json();
    expectReceipt(receipt, a.bundleHash, "device_signed_document", 0);
    expect(rows()).toHaveLength(1);
    const storedA = rows()[0];
    expect(storedA).toMatchObject({ bundleHash: a.bundleHash, kernelSignature: a.kernelSignature });

    const redelivered = await post({ bundle: a });
    expect(redelivered.statusCode).toBe(200);
    expect(redelivered.json()).toEqual({ ...receipt, alreadyStored: true });
    expect(rows()).toEqual([storedA]);

    const b = await signedDocument(job.id, job.kernelId!, 0.999);
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.kernelSignature.signer).toBe(a.kernelSignature.signer);
    const substituted = await post({ bundle: b });
    expect(substituted.statusCode).toBe(409);
    expect(substituted.json()).toEqual({ error: "evidence_substituted", stored: false, jobId: job.id });
    expect(rows()).toEqual([storedA]);
    expect(rows()[0]).toMatchObject({ bundleHash: a.bundleHash, kernelSignature: a.kernelSignature });

    const retried = await post({ bundle: a });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual({ ...receipt, alreadyStored: true });
    expect(rows()).toEqual([storedA]);
  });

  it("stores package C from another key and finds either original receipt among the job's rows", async () => {
    const a = await signedDocument(job.id, job.kernelId!);
    const first = await post({ bundle: a });
    expect(first.statusCode).toBe(200);
    const aReceipt = first.json();
    const c = await signedDocument(job.id, job.kernelId!, 0.777, keyC);
    expect(c.kernelSignature.signer).not.toBe(a.kernelSignature.signer);
    const added = await post({ bundle: c });
    expect(added.statusCode).toBe(200);
    const cReceipt = added.json();
    expectReceipt(cReceipt, c.bundleHash, "device_signed_document", 0);
    expect(cReceipt.bundleId).not.toBe(aReceipt.bundleId);
    expect(rows()).toHaveLength(2);
    expect(getRepos().evidence.findById(cReceipt.bundleId)!.kernelSignature).toEqual(c.kernelSignature);

    for (const [bundle, receipt] of [[a, aReceipt], [c, cReceipt]] as const) {
      const repeated = await post({ bundle });
      expect(repeated.statusCode).toBe(200);
      expect(repeated.json()).toEqual({ ...receipt, alreadyStored: true });
      expect(rows()).toHaveLength(2);
    }
  });

  it("redelivers a signed event bundle's original receipt without adding rows or events", async () => {
    const bundle = await eventBundle(job.id, job.kernelId!);
    const first = await post(bundle);
    expect(first.statusCode).toBe(200);
    const receipt = first.json();
    expectReceipt(receipt, bundle.bundleHash, "event_bundle_hash", bundle.events.length);
    expect(rows()).toHaveLength(1);
    const storedEvents = getRepos().evidence.findEventsByBundle(receipt.bundleId);
    expect(storedEvents).toHaveLength(bundle.events.length);

    const redelivered = await post(bundle);
    expect(redelivered.statusCode).toBe(200);
    expect(redelivered.json()).toEqual({ ...receipt, alreadyStored: true });
    expect(rows()).toHaveLength(1);
    expect(getRepos().evidence.findEventsByBundle(receipt.bundleId)).toEqual(storedEvents);
    expect(rows().flatMap((row) => getRepos().evidence.findEventsByBundle(row.id))).toHaveLength(bundle.events.length);
  });

  it.each(["unsigned", "placeholder"] as const)("continues storing an identical %s event body twice", async (kind) => {
    const { kernelSignature: _deviceSignature, ...unsigned } = await eventBundle(job.id, job.kernelId!);
    const evidence = kind === "unsigned" ? unsigned : {
      ...unsigned,
      kernelSignature: { signer: job.kernelId, algorithm: "sha256", value: "operator-relay-auto" },
    };
    const first = await post(evidence);
    const second = await post(evidence);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expectReceipt(first.json(), unsigned.bundleHash, "event_bundle_hash", unsigned.events.length, false);
    expectReceipt(second.json(), unsigned.bundleHash, "event_bundle_hash", unsigned.events.length, false);
    expect(second.json().bundleId).not.toBe(first.json().bundleId);
    expect(rows()).toHaveLength(2);
    expect(rows().flatMap((row) => getRepos().evidence.findEventsByBundle(row.id))).toHaveLength(unsigned.events.length * 2);
  });

  it("stores exactly one row for two concurrent identical posts and returns the same bundleId", async () => {
    const a = await signedDocument(job.id, job.kernelId!);
    const answers = await Promise.all([post({ bundle: a }), post({ bundle: a })]);
    for (const answer of answers) expect(answer.statusCode).toBe(200);
    const receipts = answers.map((answer) => answer.json());
    expect(rows()).toHaveLength(1);
    expect(receipts[0].bundleId).toBe(receipts[1].bundleId);
    expect(receipts.filter((receipt) => receipt.alreadyStored === true)).toHaveLength(1);
    const original = receipts.find((receipt) => receipt.alreadyStored === undefined)!;
    expectReceipt(original, a.bundleHash, "device_signed_document", 0);
    expect(receipts.find((receipt) => receipt.alreadyStored === true)).toEqual({ ...original, alreadyStored: true });
  });

  it("refuses a package naming another job before storing or applying the once rule", async () => {
    const a = await signedDocument(job.id, job.kernelId!);
    const wrongJob = await signedDocument(`${job.id}-another-job`, job.kernelId!);
    for (const stored of [false, true]) {
      if (stored) {
        expect((await post({ bundle: a })).statusCode).toBe(200);
        expect(rows()).toHaveLength(1);
      }
      const before = rows();
      const refused = await post({ bundle: wrongJob });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: "job_mismatch", stored: false, jobId: job.id });
      expect(rows()).toEqual(before);
    }
  });

  it("refuses a schemaless signed document as schema_unknown without storing it, and still accepts a valid package", async () => {
    const { schema: _schema, bundleHash: _hash, kernelSignature: _signature, ...document } = await signedDocument(job.id, job.kernelId!);
    const bundleHash = await sha256(canonicalize(document));
    const schemaless = { ...document, bundleHash, kernelSignature: signature(bundleHash) };
    const refused = await post({ bundle: schemaless });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({ error: "evidence_incomplete", reason: "schema_unknown", stored: false, jobId: job.id });
    expect(rows()).toEqual([]);

    const a = await signedDocument(job.id, job.kernelId!);
    const accepted = await post({ bundle: a });
    expect(accepted.statusCode).toBe(200);
    expectReceipt(accepted.json(), a.bundleHash, "device_signed_document", 0);
    expect(rows()).toHaveLength(1);
  });

  it("refuses an edited A before storing or returning a receipt for its existing hash", async () => {
    const a = await signedDocument(job.id, job.kernelId!);
    const edited = { ...a, recordCanonical: recordCanonicalFor(0.999) };
    for (const stored of [false, true]) {
      if (stored) {
        expect((await post({ bundle: a })).statusCode).toBe(200);
        expect(rows()).toHaveLength(1);
      }
      const before = rows();
      const refused = await post({ bundle: edited });
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toEqual({ error: "bundle_hash_mismatch", stored: false, jobId: job.id });
      expect(rows()).toEqual(before);
    }
  });
});
