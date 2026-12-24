import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { canonicalize, computeLogEntryHash, GENESIS_HASH, sha256 } from "@pcc/spec";
import { operatorRelayRoutes } from "../routes/operator-relay.js";
import { jobRoutes } from "../routes/jobs.js";
import { kernelRoutes } from "../routes/kernels.js";
import { initStore, closeStore, getRepos } from "../db.js";
import { provisionApiKey } from "../auth/api-key-auth.js";
import { apiGate } from "../middleware/api-gate.js";
import { extractNodeSignedBundle } from "../services/device-evidence-settlement.js";
import { commitRelayEvidence } from "../services/relay-evidence-commitment.js";

interface Signature {
  signer: string;
  algorithm: string;
  value: string;
}

interface NodeLogEntry {
  type: string;
  timestamp: string;
  payload: {
    rawContent: string;
    source: string;
    capturedAt: string;
    entryId: string;
    previousHash: string;
    entryHash: string;
    kernelSignature: Signature;
  };
}

interface NodeBundle {
  schema?: string;
  jobId: string;
  kernelId: string;
  claim: string;
  operation: string;
  runId: string;
  recordCanonical: string;
  logChain: NodeLogEntry[];
  signerPublicKey: string;
  bundleHash: string;
  kernelSignature: Signature;
}

interface NodePackage {
  jobId: string;
  kernelId: string;
  bundle: NodeBundle;
}

// Both documents were emitted by the Python node, including their record text.
const fixtures = ["job-evidence-package-v1.json", "job-evidence-package-decimal-v1.json"].map((name) => ({
  name,
  package: JSON.parse(readFileSync(new URL(`../../../pcc-node/tests/fixtures/${name}`, import.meta.url), "utf8")) as NodePackage,
}));
const ordinary = fixtures[0]!.package;
const decimal = fixtures[1]!.package;

async function rehash(bundle: NodeBundle): Promise<NodeBundle> {
  const { bundleHash: _hash, kernelSignature: _signature, ...document } = bundle;
  bundle.bundleHash = await sha256(canonicalize(document));
  return bundle;
}

function commit(bundle: NodeBundle, job = { jobId: ordinary.jobId, kernelId: ordinary.kernelId }) {
  const evidence = { bundle };
  const captured = extractNodeSignedBundle(evidence);
  expect(captured).not.toBeNull();
  return commitRelayEvidence(evidence, captured, job);
}

// Deliberately splice the node's text without parsing or re-rendering its record.
function recordEntryText(bundle: NodeBundle): string {
  return '{"claim":' + JSON.stringify(bundle.claim)
    + ',"jobId":' + JSON.stringify(bundle.jobId)
    + ',"kernelId":' + JSON.stringify(bundle.kernelId)
    + ',"operation":' + JSON.stringify(bundle.operation)
    + ',"record":' + bundle.recordCanonical
    + ',"runId":' + JSON.stringify(bundle.runId) + '}';
}

async function rebuildChain(bundle: NodeBundle): Promise<NodeBundle> {
  for (const [index, entry] of bundle.logChain.entries()) {
    const payload = entry.payload;
    payload.entryId = `${bundle.runId}:${index === 0 ? "record" : "log"}`;
    payload.previousHash = index === 0 ? GENESIS_HASH : bundle.logChain[index - 1]!.payload.entryHash;
    if (index === 0) payload.rawContent = recordEntryText(bundle);
    payload.entryHash = await computeLogEntryHash(payload.rawContent, payload.source, payload.capturedAt);
  }
  // Signature values stay unchanged: the relay checks metadata, not signatures.
  return rehash(bundle);
}

type Mutation = (bundle: NodeBundle) => void;

describe("node job-evidence package completeness", () => {
  it.each(fixtures)("accepts the original node document and bundleHash from $name", async ({ package: fixture }) => {
    expect(await commit(fixture.bundle, { jobId: fixture.jobId, kernelId: fixture.kernelId })).toEqual({
      ok: true,
      commitment: {
        bundleHash: fixture.bundle.bundleHash,
        hashModel: "device_signed_document",
        events: [],
      },
    });
  });

  const refusalCases: Array<[string, string, Mutation]> = [
    ["empty chain", "chain_empty", (bundle) => { bundle.logChain = []; }],
    ["record entry missing", "chain_broken", (bundle) => { bundle.logChain.shift(); }],
    ["entries swapped", "chain_broken", (bundle) => { bundle.logChain.reverse(); }],
    ["three entries", "document_malformed", (bundle) => { bundle.logChain.push(structuredClone(bundle.logChain[1]!)); }],
    ["recordCanonical changed alone", "record_not_committed", (bundle) => { bundle.recordCanonical = '{"changed":true}'; }],
    ["recordCanonical whitespace changed alone", "record_not_committed", (bundle) => { bundle.recordCanonical = ` ${bundle.recordCanonical}`; }],
    ["rawContent changed with stale entry hash", "entry_hash_mismatch", (bundle) => { bundle.logChain[1]!.payload.rawContent += "!"; }],
    ["null recordCanonical JSON", "document_malformed", (bundle) => { bundle.recordCanonical = "null"; }],
    ["invalid recordCanonical JSON", "document_malformed", (bundle) => { bundle.recordCanonical = "{"; }],
    ["foreign document signer", "signer_mismatch", (bundle) => { bundle.kernelSignature.signer = `0x${"ab".repeat(32)}`; }],
    ["foreign record-entry signer", "signer_mismatch", (bundle) => { bundle.logChain[0]!.payload.kernelSignature.signer = `0x${"ab".repeat(32)}`; }],
    ["foreign log-entry signer", "signer_mismatch", (bundle) => { bundle.logChain[1]!.payload.kernelSignature.signer = `0x${"ab".repeat(32)}`; }],
    ["wrong entry signature algorithm", "signer_mismatch", (bundle) => { bundle.logChain[1]!.payload.kernelSignature.algorithm = "sha256"; }],
    ["missing entry signature", "signer_mismatch", (bundle) => { bundle.logChain[1]!.payload.kernelSignature = null as unknown as Signature; }],
    ["257-code-point runId", "document_malformed", (bundle) => { bundle.runId = "😀".repeat(257); }],
    ["non-genesis first link", "chain_broken", (bundle) => { bundle.logChain[0]!.payload.previousHash = `sha256:${"ab".repeat(32)}`; }],
    ["broken second link", "chain_broken", (bundle) => { bundle.logChain[1]!.payload.previousHash = GENESIS_HASH; }],
    ["wrong log entry id", "chain_broken", (bundle) => { bundle.logChain[1]!.payload.entryId = `${bundle.runId}:other`; }],
    ["missing document key", "document_malformed", (bundle) => { Reflect.deleteProperty(bundle, "operation"); }],
    ["extra document key", "document_malformed", (bundle) => { Object.assign(bundle, { extra: true }); }],
    ["uppercase claim", "document_malformed", (bundle) => { bundle.claim = bundle.claim.toUpperCase(); }],
    ["short claim", "document_malformed", (bundle) => { bundle.claim = bundle.claim.slice(1); }],
    ["claim with trailing newline", "document_malformed", (bundle) => { bundle.claim += "\n"; }],
    ["empty operation", "document_malformed", (bundle) => { bundle.operation = ""; }],
    ["non-string operation", "document_malformed", (bundle) => { bundle.operation = 1 as unknown as string; }],
    ["empty runId", "document_malformed", (bundle) => { bundle.runId = ""; }],
    ["non-string runId", "document_malformed", (bundle) => { bundle.runId = 1 as unknown as string; }],
    ["non-string recordCanonical", "document_malformed", (bundle) => { bundle.recordCanonical = {} as unknown as string; }],
    ["non-array chain", "document_malformed", (bundle) => { bundle.logChain = {} as unknown as NodeLogEntry[]; }],
    ["non-object entry", "document_malformed", (bundle) => { bundle.logChain[0] = null as unknown as NodeLogEntry; }],
    ["extra entry key", "document_malformed", (bundle) => { Object.assign(bundle.logChain[0]!, { extra: true }); }],
    ["wrong entry type", "document_malformed", (bundle) => { bundle.logChain[0]!.type = "other"; }],
    ["missing entry timestamp", "document_malformed", (bundle) => { Reflect.deleteProperty(bundle.logChain[0]!, "timestamp"); }],
    ["non-object payload", "document_malformed", (bundle) => { bundle.logChain[0]!.payload = null as unknown as NodeLogEntry["payload"]; }],
    ["extra payload key", "document_malformed", (bundle) => { Object.assign(bundle.logChain[0]!.payload, { extra: true }); }],
    ["missing payload key", "document_malformed", (bundle) => { Reflect.deleteProperty(bundle.logChain[0]!.payload, "source"); }],
    ["non-string rawContent", "document_malformed", (bundle) => { bundle.logChain[0]!.payload.rawContent = 1 as unknown as string; }],
    ["non-string source", "document_malformed", (bundle) => { bundle.logChain[0]!.payload.source = 1 as unknown as string; }],
    ["non-string capturedAt", "document_malformed", (bundle) => { bundle.logChain[0]!.payload.capturedAt = 1 as unknown as string; }],
    ["timestamp differs from capturedAt", "document_malformed", (bundle) => { bundle.logChain[0]!.timestamp += " "; }],
  ];

  it.each(refusalCases)("refuses %s as %s after recomputing the document hash", async (_name, reason, mutate) => {
    const bundle = structuredClone(ordinary.bundle);
    mutate(bundle);
    await rehash(bundle);
    expect(await commit(bundle)).toEqual({ ok: false, refusal: { error: "evidence_incomplete", reason } });
  });

  it("counts a runId's Unicode code points rather than its UTF-16 units", async () => {
    const bundle = structuredClone(decimal.bundle);
    bundle.runId = "😀".repeat(200);
    expect(bundle.runId.length).toBe(400);
    expect([...bundle.runId]).toHaveLength(200);
    await rebuildChain(bundle);
    expect(await commit(bundle)).toMatchObject({ ok: true, commitment: { hashModel: "device_signed_document" } });
  });

  it("accepts a chain containing only the committed record", async () => {
    const bundle = structuredClone(ordinary.bundle);
    bundle.logChain = bundle.logChain.slice(0, 1);
    await rehash(bundle);
    expect(await commit(bundle)).toMatchObject({ ok: true, commitment: { hashModel: "device_signed_document" } });
  });

  const unknownSchemas: unknown[] = [undefined, "pcc-node.job-evidence/2", "PCC-NODE.JOB-EVIDENCE/1", 1, null];
  const chains: Array<[string, (bundle: NodeBundle) => void]> = [
    ["the full log chain", () => {}],
    ["an empty chain", (bundle) => { bundle.logChain = []; }],
  ];
  it.each(unknownSchemas.flatMap((schema) => chains.map(([chain, setChain]) => [schema, chain, setChain] as const)))(
    "refuses a document whose schema is %s as schema_unknown, with %s", async (schema, _chain, setChain) => {
      const bundle = structuredClone(ordinary.bundle);
      if (schema === undefined) delete bundle.schema;
      else bundle.schema = schema as string;
      setChain(bundle);
      await rehash(bundle);
      expect(await commit(bundle)).toEqual({ ok: false, refusal: { error: "evidence_incomplete", reason: "schema_unknown" } });
    },
  );

  it("refuses a document whose schema is inherited only from its prototype", async () => {
    const { schema, ...fields } = structuredClone(ordinary.bundle);
    expect(schema).toBe("pcc-node.job-evidence/1");
    const bundle = Object.assign(Object.create({ schema }) as NodeBundle, fields);
    expect(Object.prototype.hasOwnProperty.call(bundle, "schema")).toBe(false);
    expect(bundle.schema).toBe("pcc-node.job-evidence/1");
    await rehash(bundle);
    expect(await commit(bundle)).toEqual({ ok: false, refusal: { error: "evidence_incomplete", reason: "schema_unknown" } });
  });

  it("keeps job, kernel and digest checks ahead of completeness", async () => {
    const wrongJob = structuredClone(ordinary.bundle);
    wrongJob.logChain = [];
    wrongJob.jobId = "other-job";
    await rehash(wrongJob);
    expect(await commit(wrongJob)).toEqual({ ok: false, refusal: { error: "job_mismatch" } });

    const wrongKernel = structuredClone(ordinary.bundle);
    wrongKernel.logChain = [];
    wrongKernel.kernelId = "other-kernel";
    await rehash(wrongKernel);
    expect(await commit(wrongKernel)).toEqual({ ok: false, refusal: { error: "kernel_mismatch" } });

    const malformedHash = structuredClone(ordinary.bundle);
    malformedHash.logChain = [];
    await rehash(malformedHash);
    malformedHash.bundleHash = "not-a-tagged-digest";
    expect(await commit(malformedHash)).toEqual({ ok: false, refusal: { error: "bundle_hash_malformed" } });

    // This deliberate stale document hash must win over the empty chain.
    const staleHash = structuredClone(ordinary.bundle);
    staleHash.logChain = [];
    expect(await commit(staleHash)).toEqual({ ok: false, refusal: { error: "bundle_hash_mismatch" } });
  });
});

describe("operator relay node package completeness", () => {
  let app: FastifyInstance;
  let operator: string;

  beforeAll(async () => {
    process.env.PCC_DB_PATH = ":memory:";
    initStore({ seed: true });
    const repos = getRepos();
    const seededKernel = repos.kernels.findById("kernel-nyc")!;
    operator = seededKernel.operatorAddress;
    repos.kernels.insert({ ...seededKernel, id: decimal.kernelId });
    repos.jobs.insert({
      ...repos.jobs.findAll()[0]!,
      id: decimal.jobId,
      kernelId: decimal.kernelId,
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
    await app.close();
    closeStore();
  });

  it("refuses an incomplete package before and after storing the decimal vector, and reuses its receipt", async () => {
    const repos = getRepos();
    const jobStatus = repos.jobs.findById(decimal.jobId)!.status;
    const incomplete = structuredClone(decimal.bundle);
    incomplete.logChain = [];
    await rehash(incomplete);
    const postBundle = (bundle: NodeBundle) => app.inject({
      method: "POST",
      url: "/api/operator/evidence",
      headers: { "x-test-proven-wallet": operator },
      payload: { jobId: decimal.jobId, kernelId: decimal.kernelId, evidence: { bundle } },
    });
    const expectRefused = async (expectedRows: number) => {
      const response = await postBundle(incomplete);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        error: "evidence_incomplete",
        reason: "chain_empty",
        stored: false,
        jobId: decimal.jobId,
      });
      expect(repos.evidence.findByJob(decimal.jobId)).toHaveLength(expectedRows);
      expect(repos.jobs.findById(decimal.jobId)!.status).toBe(jobStatus);
    };

    expect(repos.evidence.findByJob(decimal.jobId)).toEqual([]);
    await expectRefused(0);

    const accepted = await postBundle(decimal.bundle);
    expect(accepted.statusCode).toBe(200);
    const receipt = accepted.json();
    expect(receipt).toMatchObject({
      stored: true,
      jobId: decimal.jobId,
      contentHash: decimal.bundle.bundleHash,
      hashModel: "device_signed_document",
      eventsStored: 0,
      deviceSigned: true,
      signatureVerified: false,
    });
    expect(receipt.bundleId).toMatch(/^ev-/);
    const rows = repos.evidence.findByJob(decimal.jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: receipt.bundleId,
      bundleHash: decimal.bundle.bundleHash,
      kernelSignature: decimal.bundle.kernelSignature,
    });
    expect(repos.jobs.findById(decimal.jobId)!.status).toBe(jobStatus);

    const duplicate = await postBundle(decimal.bundle);
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toEqual({ ...receipt, alreadyStored: true });
    expect(repos.evidence.findByJob(decimal.jobId)).toHaveLength(1);
    await expectRefused(1);
    expect(repos.evidence.findByJob(decimal.jobId)).toEqual(rows);
  });
});
