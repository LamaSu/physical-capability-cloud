import { isFeatureEnabled, featurePaused } from "../services/feature-switches.js";
/**
 * Ephemeral Session Key Routes -- a STAND-IN for issuing, verifying and revoking session keys.
 *
 * POST /api/identity/session          — Issue a new session key
 * POST /api/identity/session/verify   — Verify a SessionSignedEvent
 * POST /api/identity/session/revoke   — Revoke a session key (only the caller that issued it)
 *
 * These routes are a stand-in, not an identity: the "principal" signing key is derived from the
 * principalAgentId the caller names, so a session key issued here proves nothing about who holds
 * it. Settlement does not read them; it checks a kernel's registered signer. Every answer says
 * so (standIn: true), and with NODE_ENV=production every route answers 501.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { offerCaller } from "../services/job-offer-event-rules.js";
import { AUTHENTICATION_REQUIRED } from "../auth/kernel-authority.js";
import nacl from "tweetnacl";
import { SessionKeyService } from "@pcc/verifier";
import { refuseCookieCredentialWrite } from "../auth/explicit-session.js";
import type {
  PrincipalKey,
  SessionAction,
  SessionSignedEvent,
} from "@pcc/spec";

// ── Hex encoding helpers ────────────────────────────────────────────────────

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

// ── Service singleton ───────────────────────────────────────────────────────

const sessionKeyService = new SessionKeyService();

// ── In-memory revocation set (production would use DB) ──────────────────────

const revokedSessionIds = new Set<string>();

/** Who issued each session id here: the caller's proven identity (offerCaller). */
const sessionOwners = new Map<string, string>();

const STAND_IN_NOTICE =
  "Stand-in: the principal key is derived from the principalAgentId you name, so this session key proves no identity. Not served in production.";

/** 501 in production; null elsewhere. */
function refuseInProduction(reply: FastifyReply): FastifyReply | null {
  if (process.env.NODE_ENV !== "production") return null;
  return reply.status(501).send({
    error: "not_available",
    message: "The session-key routes are a stand-in and are not served in production. Use a wallet sign-in session key: POST /api/auth/session-key.",
  });
}

/** The identity that owns sessions issued to this caller: a proven wallet, or the API key. */
function sessionOwnerOf(req: FastifyRequest): string | null {
  return offerCaller(req as unknown as { provenWallet?: unknown; provenWalletVia?: unknown; apiKeyId?: unknown })?.identity ?? null;
}

// ── Routes ──────────────────────────────────────────────────────────────────

export async function identitySessionRoutes(app: FastifyInstance) {
  /**
   * POST /api/identity/session
   *
   * Issue a new ephemeral session key for an authenticated principal.
   *
   * Body: {
   *   principalAgentId: string,
   *   scope?: { allowedActions?: string[], contractIds?: string[] },
   *   ttlSeconds?: number
   * }
   *
   * Returns: {
   *   sessionKey: { sessionId, parentAgentId, publicKey (hex), issuedAt, expiresAt, scope },
   *   sessionPrivateKey: hex (ONLY returned once!)
   * }
   *
   * The private key is returned exactly ONCE and never stored by the gateway.
   */
  app.post("/api/identity/session", async (req, reply) => {
    if (refuseInProduction(reply)) return reply;
    if (!isFeatureEnabled("key_minting")) return reply.code(409).send(featurePaused("key_minting"));
    const refusal = refuseCookieCredentialWrite(req);
    if (refusal) return reply.code(401).send(refusal);
    const owner = sessionOwnerOf(req);
    if (owner === null) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    const body = req.body as {
      principalAgentId: string;
      scope?: {
        allowedActions?: string[];
        contractIds?: string[];
      };
      ttlSeconds?: number;
    } | undefined;

    if (!body?.principalAgentId) {
      return reply.status(400).send({
        error: "principalAgentId is required",
      });
    }

    try {
      // Generate a mock principal keypair for the authenticated user.
      // In production, the principal's private key would come from the
      // agent's identity wallet. For now, we derive a deterministic
      // keypair from the principalAgentId so session keys are testable.
      const seed = new TextEncoder().encode(
        body.principalAgentId.padEnd(32, "\0").slice(0, 32),
      );
      const principalKeypair = nacl.sign.keyPair.fromSeed(seed);

      // Derive a deterministic mock wallet address from the principalAgentId
      const mockAddress = `0x${Buffer.from(body.principalAgentId.padEnd(20, "\0").slice(0, 20)).toString("hex")}` as `0x${string}`;
      const agentId = `eip155:84532:${mockAddress}` as const;

      const principal: PrincipalKey = {
        agentId,
        walletAddress: mockAddress,
        publicKey: principalKeypair.publicKey,
      };

      const { sessionKey, sessionPrivateKey } = sessionKeyService.issueSessionKey({
        principal,
        principalPrivateKey: principalKeypair.secretKey,
        scope: body.scope
          ? {
              allowedActions: (body.scope.allowedActions ?? [
                "evidence_submit",
                "workflow_step_complete",
              ]) as SessionAction[],
              contractIds: body.scope.contractIds ?? [],
              maxSignatures: 1000,
            }
          : undefined,
        ttlSeconds: body.ttlSeconds,
      });

      sessionOwners.set(sessionKey.sessionId, owner);
      return {
        standIn: true,
        notice: STAND_IN_NOTICE,
        sessionKey: {
          sessionId: sessionKey.sessionId,
          parentAgentId: sessionKey.parentAgentId,
          publicKey: toHex(sessionKey.publicKey),
          issuedAt: sessionKey.issuedAt,
          expiresAt: sessionKey.expiresAt,
          scope: sessionKey.scope,
          parentSignature: toHex(sessionKey.parentSignature),
        },
        sessionPrivateKey: toHex(sessionPrivateKey),
        warning: "Save the sessionPrivateKey now -- it will NOT be returned again.",
      };
    } catch (err) {
      return reply.status(500).send({
        error: "session_key_issuance_failed",
        message: err instanceof Error ? err.message : "Unknown error",
      });
    }
  });

  /**
   * POST /api/identity/session/verify
   *
   * Verify a SessionSignedEvent.
   *
   * Body: {
   *   event: {
   *     eventData: hex,
   *     sessionSignature: hex,
   *     proof: {
   *       sessionKey: { ... (with hex publicKey and parentSignature) },
   *       parentPublicKey: hex
   *     }
   *   },
   *   action: string
   * }
   *
   * Returns: { valid: boolean, failures: string[], principalAgentId?: string }
   */
  app.post("/api/identity/session/verify", async (req, reply) => {
    if (refuseInProduction(reply)) return reply;
    const body = req.body as {
      event: {
        eventData: string;
        sessionSignature: string;
        proof: {
          sessionKey: {
            sessionId: string;
            parentAgentId: string;
            publicKey: string;
            issuedAt: number;
            expiresAt: number;
            scope: {
              allowedActions: string[];
              contractIds: string[];
              maxSignatures: number;
            };
            parentSignature: string;
          };
          parentPublicKey: string;
          derivationPath?: string;
        };
      };
      action: string;
    } | undefined;

    if (!body?.event || !body?.action) {
      return reply.status(400).send({
        error: "event and action are required",
      });
    }

    try {
      // Reconstruct the SessionSignedEvent from hex-encoded fields
      const event: SessionSignedEvent = {
        eventData: fromHex(body.event.eventData),
        sessionSignature: fromHex(body.event.sessionSignature),
        proof: {
          sessionKey: {
            sessionId: body.event.proof.sessionKey.sessionId,
            parentAgentId: body.event.proof.sessionKey.parentAgentId as `eip155:${number}:0x${string}`,
            publicKey: fromHex(body.event.proof.sessionKey.publicKey),
            issuedAt: body.event.proof.sessionKey.issuedAt,
            expiresAt: body.event.proof.sessionKey.expiresAt,
            scope: body.event.proof.sessionKey.scope as any,
            parentSignature: fromHex(body.event.proof.sessionKey.parentSignature),
          },
          parentPublicKey: fromHex(body.event.proof.parentPublicKey),
          derivationPath: body.event.proof.derivationPath,
        },
      };

      const result = sessionKeyService.verifySessionSignedEvent({
        event,
        action: body.action,
        revokedSessionIds,
      });

      return { ...result, standIn: true, notice: STAND_IN_NOTICE };
    } catch (err) {
      return reply.status(500).send({
        error: "verification_failed",
        message: err instanceof Error ? err.message : "Unknown error",
      });
    }
  });

  /**
   * POST /api/identity/session/revoke
   *
   * Revoke a session key.
   *
   * Body: { sessionId: string, reason?: string }
   *
   * Returns: { revoked: true, sessionId: string }
   *
   * Only the caller that issued the session (the same proven wallet or API key) revokes it;
   * anybody else gets the answer of a session that was never issued here.
   */
  app.post("/api/identity/session/revoke", async (req, reply) => {
    if (refuseInProduction(reply)) return reply;
    const owner = sessionOwnerOf(req);
    if (owner === null) return reply.code(401).send(AUTHENTICATION_REQUIRED);
    const body = req.body as {
      sessionId: string;
      reason?: string;
    } | undefined;

    if (!body?.sessionId) {
      return reply.status(400).send({
        error: "sessionId is required",
      });
    }

    if (sessionOwners.get(body.sessionId) !== owner) {
      return reply.status(404).send({ error: "session_not_found", message: "No session with this id was issued to you here." });
    }
    revokedSessionIds.add(body.sessionId);

    return {
      standIn: true,
      revoked: true,
      sessionId: body.sessionId,
      reason: body.reason ?? "Revoked via gateway API",
      revokedAt: Math.floor(Date.now() / 1000),
    };
  });
}
