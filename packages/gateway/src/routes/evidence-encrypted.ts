import type { FastifyInstance } from "fastify";
import type { Address } from "@pcc/spec";
import { encryptionService, litEncryptionService, getEvidenceStorage } from "../services.js";
import { auditService } from "../services/audit-service.js";
import { pipelineTelemetry } from "../telemetry.js";
import { trackServerEvent } from "../services/posthog-service.js";
import type { LitAuthSig } from "@pcc/kernel";
import { kernelKeyStore, generateDecryptAction, executeDecryptAction, isRealLitEnabled } from "@pcc/kernel";
import { getRepos } from "../db.js";
import { refuseCookieCredentialWrite } from "../auth/explicit-session.js";
import { gateJobRecordRead, refuseJobRead, type JobReadGate } from "../readmodels/job-read-gate.js";
import { refuseJobMachineAction } from "../auth/job-machine-gate.js";
import { authorityOf, provenCallerWallet } from "../auth/kernel-authority.js";
import { getStore } from "../db.js";
import { schema, eq, or } from "@pcc/store";
import type { FastifyRequest } from "fastify";
import { spendPaidCall } from "../services/paid-call-budget.js";

const NOT_FOUND = { error: "not_found" };

/**
 * The read gate for an encrypted bundle: a party to the job of the evidence bundle it encrypts
 * (its kernel's operator or its buyer, as a proven wallet), or the admin. Anyone else, and a
 * bundle id that is not stored, get the same not-found answer.
 */
function gateEncryptedBundle(req: FastifyRequest, bundleId: string): JobReadGate {
  return gateJobRecordRead(req, () => {
    const repos = getRepos();
    if (!repos.encryption.findEncryptedByBundleId(bundleId)) return null;
    return repos.evidence.findById(bundleId) ?? null;
  });
}

/**
 * Helper: fetch an encrypted bundle row from DB and attach its capsules,
 * returning the composite shape that matches EncryptedEvidenceBundle.
 */
function fetchBundleWithCapsules(bundleId: string) {
  const repos = getRepos();
  const encBundle = repos.encryption.findEncryptedByBundleId(bundleId);
  if (!encBundle) return undefined;

  const capsules = repos.encryption.findCapsulesForBundle(encBundle.id);
  return { ...encBundle, capsules };
}

export async function evidenceEncryptedRoutes(app: FastifyInstance) {
  // Log Lit service availability at route registration time
  const litStatus = litEncryptionService.getStatus();
  console.log(
    `[LIT] evidence-encrypted routes registered — litConnected=${litStatus.connected} litMode=${litStatus.mode} litNetwork=${litStatus.network}`,
  );

  // Get encrypted evidence bundle
  app.get<{ Params: { bundleId: string } }>("/api/evidence/encrypted/:bundleId", async (req, reply) => {
    const gate = gateEncryptedBundle(req, req.params.bundleId);
    if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
    const bundle = fetchBundleWithCapsules(req.params.bundleId);
    if (!bundle) return reply.code(404).send(NOT_FOUND);
    return { bundle };
  });

  // Get key capsule for authenticated user
  app.get<{ Params: { bundleId: string }; Querystring: { address?: string } }>(
    "/api/evidence/encrypted/:bundleId/capsule",
    async (req, reply) => {
      const gate = gateEncryptedBundle(req, req.params.bundleId);
      if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
      const bundle = fetchBundleWithCapsules(req.params.bundleId);
      if (!bundle) return reply.code(404).send(NOT_FOUND);

      // A party reads the capsule made for its own proven wallet; only the admin names another.
      const address = gate.as === "admin" ? (req.query.address as Address | undefined) : provenCallerWallet(req);
      if (!address) return { error: "address_required" };

      const capsule = bundle.capsules.find((c) => c.recipientAddress.toLowerCase() === address.toLowerCase());
      if (!capsule) return { error: "no_access" };

      return { capsule };
    },
  );

  // Grant access to new recipient
  app.post<{ Params: { bundleId: string }; Body: { recipientAddress: string; accessLevel?: string } }>(
    "/api/evidence/encrypted/:bundleId/grant",
    async (req, reply) => {
      const refusal = refuseCookieCredentialWrite(req);
      if (refusal) return reply.code(401).send(refusal);
      // Only a party to the evidence's job, or the admin, may pass it on.
      const gate = gateEncryptedBundle(req, req.params.bundleId);
      if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
      const repos = getRepos();
      const encBundle = repos.encryption.findEncryptedByBundleId(req.params.bundleId);
      if (!encBundle) return reply.code(404).send(NOT_FOUND);

      const body = req.body as { recipientAddress: Address; accessLevel?: "full" | "selective" | "summary_only"; recipientPublicKey?: string };

      // Retrieve the real AES key from key store; fall back to zero bytes if not present
      const storedKey = kernelKeyStore.retrieve(req.params.bundleId) ?? new Uint8Array(32);

      const grant = await encryptionService.grantAccess(
        req.params.bundleId,
        storedKey,
        body.recipientAddress,
        body.accessLevel ?? "full",
        body.recipientPublicKey,
      );

      // Persist the grant to the database
      repos.encryption.insertGrant({
        id: grant.id,
        bundleId: grant.bundleId,
        grantedBy: grant.grantedBy,
        grantedTo: grant.grantedTo,
        capsuleId: grant.capsuleId,
        grantedAt: grant.grantedAt,
        expiresAt: grant.expiresAt ?? null,
        revoked: grant.revoked,
      });

      return { grant };
    },
  );

  // List all grants for an address
  // A caller lists the grants of its own proven wallet; the admin lists any address's. For
  // anyone else the answer is the same as for an address with no grants.
  app.get<{ Params: { address: string } }>("/api/evidence/grants/:address", async (req) => {
    const own = provenCallerWallet(req);
    if (!authorityOf(req).admin && (own === null || own !== req.params.address.toLowerCase())) return { grants: [] };
    const repos = getRepos();
    const filtered = repos.encryption.findGrantsByAddress(req.params.address);
    return { grants: filtered };
  });

  // Archive an evidence bundle to IPFS
  app.post<{ Body: { bundle: any } }>("/api/evidence/archive", async (req, reply) => {
    try {
      const { bundle: named } = (req.body ?? {}) as { bundle: any };
      if (!named) {
        return reply.code(400).send({ error: "bundle_required", message: "Request body must include a bundle object" });
      }
      // The archive is the server's stored copy of the named evidence bundle, and its job is the
      // stored one; the caller must operate that job's machine, or be the admin. Nothing the
      // body carries besides the bundle id is archived or recorded.
      const stored = typeof named.id === "string" ? getRepos().evidence.findById(named.id) : undefined;
      const evidenceNotFound = { error: "evidence_not_found", message: "No stored evidence bundle has this id." };
      if (!stored) return reply.code(404).send(evidenceNotFound);
      const refusal = refuseJobMachineAction(req, stored.jobId);
      if (refusal) return reply.code(refusal.status).send(refusal.status === 503 ? refusal.body : evidenceNotFound);
      const bundle = stored as any;
      const storage = await getEvidenceStorage();
      const result = await storage.archiveBundle(bundle);
      pipelineTelemetry.emit(bundle.jobId, "evidence_archive", "completed", { metadata: { cid: result.cid } });
      trackServerEvent("evidence_archived", { cid: result.cid, jobId: bundle.jobId }, (req as any).operatorId);
      auditService.log({
        eventType: "evidence.archived",
        actor: (req as any).operatorId ?? (req as any).apiKeyId,
        resourceType: "evidence",
        resourceId: bundle.id ?? bundle.jobId,
        action: "archive",
        metadata: { cid: result.cid, metadataCid: result.metadataCid },
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      return { archived: true, cid: result.cid, metadataCid: result.metadataCid };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Archive failed";
      return reply.code(500).send({ error: "archive_failed", message });
    }
  });

  // Archive an encrypted evidence bundle to IPFS and store CIDs
  app.post<{ Params: { bundleId: string } }>("/api/evidence/:bundleId/archive", async (req, reply) => {
    const repos = getRepos();
    const encBundle = repos.encryption.findEncryptedByBundleId(req.params.bundleId);
    if (!encBundle) return reply.code(404).send(NOT_FOUND);
    // The operator of the evidence's job machine, or the admin, archives it; anyone else is told
    // the same as for a bundle that is not stored.
    const evidence = repos.evidence.findById(req.params.bundleId);
    const refusal = evidence ? refuseJobMachineAction(req, evidence.jobId) : { status: 404 as const, body: NOT_FOUND };
    if (refusal) return reply.code(refusal.status).send(refusal.status === 503 ? refusal.body : NOT_FOUND);

    if (encBundle.ipfsCid) {
      return { archived: true, cid: encBundle.ipfsCid, metadataCid: encBundle.ipfsMetadataCid ?? null, alreadyArchived: true };
    }

    try {
      const capsules = repos.encryption.findCapsulesForBundle(encBundle.id);
      const bundle = { ...encBundle, capsules };
      const storage = await getEvidenceStorage();
      const result = await storage.archiveEncryptedBundle(bundle);
      // Persist CIDs back to the database
      repos.encryption.updateEncryptedBundle(encBundle.id, {
        ipfsCid: result.cid,
        ipfsMetadataCid: result.metadataCid,
      });
      trackServerEvent("evidence_archived", { cid: result.cid, bundleId: req.params.bundleId, encrypted: true }, (req as any).operatorId);
      auditService.log({
        eventType: "evidence.archived",
        actor: (req as any).operatorId ?? (req as any).apiKeyId,
        resourceType: "evidence",
        resourceId: req.params.bundleId,
        action: "archive",
        metadata: { cid: result.cid, metadataCid: result.metadataCid, encrypted: true },
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      return { archived: true, cid: result.cid, metadataCid: result.metadataCid };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Archive failed";
      return reply.code(500).send({ error: "archive_failed", message });
    }
  });

  // Retrieve data from IPFS by CID
  // A CID is fetched only for the admin, or when it is recorded on an encrypted bundle whose job
  // the caller may read. The server never fetches a CID it has no record of for anyone else.
  app.get<{ Params: { cid: string } }>("/api/evidence/ipfs/:cid", async (req, reply) => {
    if (!authorityOf(req).admin) {
      const t = schema.encryptedEvidenceBundles;
      const cid = req.params.cid;
      const gate = gateJobRecordRead(req, () => {
        const row = getStore().db.select({ bundleId: t.bundleId }).from(t).where(or(eq(t.ipfsCid, cid), eq(t.ipfsMetadataCid, cid))).get();
        return row ? getRepos().evidence.findById(row.bundleId) ?? null : null;
      });
      if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
    }
    try {
      const storage = await getEvidenceStorage();
      const data = await storage.retrieveBundle(req.params.cid);
      return { data };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Retrieval failed";
      return reply.code(404).send({ error: "not_found", message });
    }
  });

  // Get IPFS CIDs for a bundle
  app.get<{ Params: { bundleId: string } }>("/api/evidence/:bundleId/ipfs", async (req, reply) => {
    const gate = gateEncryptedBundle(req, req.params.bundleId);
    if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
    const repos = getRepos();
    const encBundle = repos.encryption.findEncryptedByBundleId(req.params.bundleId);
    if (!encBundle) return reply.code(404).send({ error: "not_found" });

    if (!encBundle.ipfsCid) {
      return reply.code(404).send({ error: "not_archived", message: "Bundle has not been archived to IPFS" });
    }

    return {
      bundleId: req.params.bundleId,
      cid: encBundle.ipfsCid,
      metadataCid: encBundle.ipfsMetadataCid ?? null,
      filecoinDealId: encBundle.filecoinDealId ?? null,
    };
  });

  // ── Lit Protocol endpoints ──────────────────────────────────────

  // Get Lit service status
  app.get("/api/evidence/lit-status", async () => {
    return {
      timestamp: new Date().toISOString(),
      lit: litEncryptionService.getStatus(),
    };
  });

  // Get Lit access conditions for a bundle
  app.get<{ Params: { bundleId: string } }>("/api/evidence/:bundleId/lit-conditions", async (req, reply) => {
    const gate = gateEncryptedBundle(req, req.params.bundleId);
    if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
    const bundle = fetchBundleWithCapsules(req.params.bundleId);
    if (!bundle) return reply.code(404).send({ error: "not_found" });

    const conditions = litEncryptionService.getAccessConditions(bundle as any);
    if (!conditions) {
      return reply.code(404).send({
        error: "not_lit_encrypted",
        message: "Bundle was not encrypted with Lit Protocol",
      });
    }

    return {
      bundleId: req.params.bundleId,
      accessConditions: conditions,
      network: bundle.litNetwork ?? null,
      dataToEncryptHash: bundle.litDataToEncryptHash ?? null,
    };
  });

  // Decrypt a Lit-encrypted bundle using an auth signature.
  // Path 1 (preferred): Lit Action via Chipotle REST API (when LIT_PROTOCOL_REAL=true)
  // Path 2 (fallback): Local litEncryptionService.decryptBundle()
  app.post<{ Params: { bundleId: string }; Body: { authSig: LitAuthSig } }>(
    "/api/evidence/:bundleId/lit-decrypt",
    async (req, reply) => {
      const gate = gateEncryptedBundle(req, req.params.bundleId);
      if (!gate.ok) return refuseJobRead(reply, gate, NOT_FOUND);
      const bundle = fetchBundleWithCapsules(req.params.bundleId);
      if (!bundle) return reply.code(404).send({ error: "not_found" });

      if (!bundle.litCiphertext || !bundle.litDataToEncryptHash) {
        return reply.code(400).send({
          error: "not_lit_encrypted",
          message: "Bundle was not encrypted with Lit Protocol",
        });
      }

      const body = req.body as { authSig?: LitAuthSig };
      if (!body.authSig) {
        return reply.code(400).send({
          error: "auth_sig_required",
          message: "Request body must include authSig with sig, derivedVia, signedMessage, and address",
        });
      }

      const litApiUrl = process.env.LIT_API_URL ?? "https://api.dev.litprotocol.com/core/v1";
      const litApiKey = process.env.LIT_USAGE_KEY ?? process.env.LIT_API_KEY ?? "";
      const useRealLit = isRealLitEnabled() && !!litApiKey;

      // Path 1: Try Lit Action decrypt via Chipotle REST API
      if (useRealLit) {
        // Only a call that goes to Lit is paid, so only it counts (429 with Retry-After when full).
        if (!spendPaidCall(req, reply, "lit_decrypt")) return reply;
        try {
          console.log(`[LIT] attempting Lit Action decrypt for bundleId=${req.params.bundleId}`);
          const storedKey = kernelKeyStore.retrieve(req.params.bundleId);
          const keyB64 = storedKey ? Buffer.from(storedKey).toString("base64") : "";

          const actionCode = generateDecryptAction({
            escrowAddress: (bundle as any).escrowAddress ?? "",
            jobId: (bundle as any).jobId ?? "",
            chain: (bundle as any).litNetwork === "chipotle" ? "baseSepolia" : "baseSepolia",
            encryptedKeyB64: keyB64,
            userAddress: body.authSig?.address ?? "",
            authProof: "buyer" as const,
          });

          const result = await executeDecryptAction({
            apiUrl: litApiUrl,
            apiKey: litApiKey,
            actionCode,
          });

          if (result.authorized && result.key) {
            console.log(`[LIT] Lit Action decrypt authorized (${result.role}) for bundleId=${req.params.bundleId}`);
            pipelineTelemetry.emit(req.params.bundleId, "evidence_encrypt", "completed", {
              metadata: { path: "lit_action", role: result.role, operation: "decrypt" },
            });
            trackServerEvent("evidence_encrypted", {
              bundleId: req.params.bundleId,
              operation: "decrypt",
              path: "lit_action",
              role: result.role,
            }, (req as any).operatorId);
            return { bundle: { decryptionKey: result.key, role: result.role, path: "lit_action" } };
          }

          if (!result.authorized) {
            console.log(`[LIT] Lit Action decrypt denied: ${result.reason}`);
            // Do NOT fall back to local — the on-chain check said no
            return reply.code(403).send({
              error: "access_denied",
              message: result.reason ?? "On-chain access conditions not met",
              path: "lit_action",
            });
          }
        } catch (litErr) {
          // Lit network failure — fall through to local decrypt
          const litMsg = litErr instanceof Error ? litErr.message : "Lit Action failed";
          console.log(`[LIT] Lit Action decrypt failed, falling back to local: ${litMsg}`);
        }
      }

      // Path 2: Local decrypt (mock Lit or real Lit unavailable)
      try {
        console.log(`[LIT] using local decrypt for bundleId=${req.params.bundleId}`);
        const decrypted = await litEncryptionService.decryptBundle(bundle as any, body.authSig);
        pipelineTelemetry.emit(req.params.bundleId, "evidence_encrypt", "completed", {
          metadata: { path: "local", operation: "decrypt" },
        });
        trackServerEvent("evidence_encrypted", {
          bundleId: req.params.bundleId,
          operation: "decrypt",
          path: "local",
        }, (req as any).operatorId);
        return { bundle: decrypted };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Decryption failed";
        return reply.code(403).send({ error: "decryption_failed", message });
      }
    },
  );
}
