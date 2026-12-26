import { isFeatureEnabled, featurePaused } from "../services/feature-switches.js";
/**
 * SIWE (Sign-In with Ethereum) authentication plugin for Fastify.
 *
 * Flow:
 *   1. GET  /api/auth/nonce   -> returns a random nonce
 *   2. POST /api/auth/verify  -> validates EIP-4361 signature, creates session
 *   3. GET  /api/auth/me      -> returns current session (cookie or bearer)
 *   4. POST /api/auth/logout  -> destroys session
 *
 * Sessions are stored in SQLite via @pcc/store SessionRepository.
 * Nonces remain in-memory (short-lived, 5min TTL).
 * Supports both HTTP-only cookie and Authorization Bearer token auth.
 * Uses viem for signature verification — no `siwe` package needed.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { verifyEvmMessageSignature } from "./evm-signature.js";
import { MAX_AS_OF_SKEW_MS } from "@pcc/spec";
import { publicOrigin, type PublicOrigin } from "../services/public-origin.js";
import { eq, schema } from "@pcc/store";
import { getRepos, getStore } from "../db.js";
import { classifyProvisionError, provisionApiKey } from "./api-key-auth.js";
import { SELF_SERVICE_KEY_SCOPES } from "../middleware/scope-checker.js";
import { canSiweVerify } from "../middleware/security-hardening.js";
import { addressKeyOf } from "../middleware/address-key.js";
import { forgetProvenKeyId } from "../middleware/proven-keys.js";
import { placeForNewcomer } from "../services/fair-place.js";
import { auditService } from "../services/audit-service.js";

// ---------------------------------------------------------------------------
// In-memory nonce store (ephemeral, no DB persistence needed)
// ---------------------------------------------------------------------------

/** nonce -> its expiry and the network address that asked for it (for the place of a newcomer, services/fair-place.ts). */
const nonces = new Map<string, { expiry: number; network: string }>();

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// GET /api/auth/nonce is open to anybody, because a caller with no credential starts there. It has two
// limits: nonces per network address (req.ip, which honours PCC_TRUSTED_PROXY_HOPS) per minute, and
// nonces live at once across all callers. An honest sign-in takes one nonce. Per process, like the
// nonce store itself.
const NONCE_LIMIT_PER_ADDRESS = 60;
const NONCE_LIMIT_WINDOW_MS = 60_000;
const NONCE_LIVE_CAP = 10_000;
let nonceLimitPerAddress = NONCE_LIMIT_PER_ADDRESS;
let nonceLiveCap = NONCE_LIVE_CAP;
// Fixed windows per network address, the same shape as the gateway's other limiters
// (canSiweVerify in middleware/security-hardening.ts). Once as many windows as the live cap are kept,
// a new address sweeps out the expired ones, at most once a window.
const nonceWindows = new Map<string, { count: number; windowStart: number }>();
let lastWindowSweep = Number.NEGATIVE_INFINITY;
let windowSweeps = 0;

/** Counts one nonce for `address`; false when its window is already full. */
function takeNonceWindow(address: string, now: number): boolean {
  const entry = nonceWindows.get(address);
  // A time before the window's start (the clock was set back) begins a new window.
  if (entry && now >= entry.windowStart && now - entry.windowStart <= NONCE_LIMIT_WINDOW_MS) {
    if (entry.count >= nonceLimitPerAddress) return false;
    entry.count++;
    return true;
  }
  if (!entry && nonceWindows.size >= nonceLiveCap && (now < lastWindowSweep || now - lastWindowSweep > NONCE_LIMIT_WINDOW_MS)) {
    lastWindowSweep = now;
    windowSweeps++;
    for (const [key, window] of nonceWindows) {
      if (now < window.windowStart || now - window.windowStart > NONCE_LIMIT_WINDOW_MS) nonceWindows.delete(key);
    }
  }
  nonceWindows.set(address, { count: 1, windowStart: now });
  return true;
}

/** Test hook: clears the live nonces and the windows, and sets the two nonce limits (the defaults when omitted). */
export function __resetNonceLimitsForTests(limits?: { perAddress?: number; liveCap?: number }): void {
  nonces.clear();
  nonceWindows.clear();
  lastWindowSweep = Number.NEGATIVE_INFINITY;
  windowSweeps = 0;
  nonceLimitPerAddress = limits?.perAddress ?? NONCE_LIMIT_PER_ADDRESS;
  nonceLiveCap = limits?.liveCap ?? NONCE_LIVE_CAP;
}

/** Test hook: how many address windows are kept. */
export function __nonceWindowCountForTests(): number {
  return nonceWindows.size;
}

/** Test hook: how many times the full address windows were swept since the last reset. */
export function __nonceWindowSweepsForTests(): number {
  return windowSweeps;
}

/** Test hook: how many nonces are live. */
export function __liveNonceCountForTests(): number {
  return nonces.size;
}

/** Remove expired sessions (DB) and nonces (in-memory) */
function cleanExpired() {
  // Clean expired nonces from memory
  const now = Date.now();
  for (const [nonce, { expiry }] of nonces) {
    if (expiry < now) nonces.delete(nonce);
  }
  // Clean expired sessions from DB
  getRepos().sessions.deleteExpired(new Date().toISOString());
}

// ---------------------------------------------------------------------------
// Minimal SIWE message parser (EIP-4361)
// ---------------------------------------------------------------------------

interface ParsedSiweMessage {
  scheme?: string;
  domain: string;
  address: string;
  statement?: string;
  uri: string;
  version: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expirationTime?: string;
  notBefore?: string;
  requestId?: string;
  resources?: string[];
}

/**
 * Parse an EIP-4361 SIWE message positionally. Every field is read once, from its own line,
 * in the order the standard fixes; a repeated, misplaced or unknown line refuses the message.
 * A missing statement, and the single blank line some libraries write after it, are both read.
 *
 * EIP-4361 format:
 *   [${scheme}://]${domain} wants you to sign in with your Ethereum account:
 *   ${address}
 *
 *   [${statement}]
 *
 *   URI: ${uri}
 *   Version: 1
 *   Chain ID: ${chainId}
 *   Nonce: ${nonce}
 *   Issued At: ${issuedAt}
 *   [Expiration Time: ${expirationTime}]
 *   [Not Before: ${notBefore}]
 *   [Request ID: ${requestId}]
 *   [Resources:
 *   - ${resource1}
 *   - ${resource2}]
 */
export function parseSiweMessage(message: string): ParsedSiweMessage | null {
  const lines = message.split("\n");
  let at = 0;
  const header = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):\/\/)?([^\s/?#@]+) wants you to sign in with your Ethereum account:$/
    .exec(lines[at++] ?? "");
  if (!header) return null;
  const address = lines[at++];
  if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) return null;
  if (lines[at++] !== "") return null;

  let statement: string | undefined;
  const next = lines[at];
  if (next === "") {
    at++;
  } else if (next !== undefined && !next.startsWith("URI: ")) {
    statement = next;
    at++;
    if (lines[at] === "") at++;
  }

  const field = (label: string, required: boolean): string | undefined | null => {
    const line = lines[at];
    if (line === undefined || !line.startsWith(`${label}: `)) return required ? null : undefined;
    at++;
    const value = line.slice(label.length + 2);
    return value.length > 0 && value === value.trim() ? value : null;
  };

  const uri = field("URI", true);
  const version = field("Version", true);
  const chainIdText = field("Chain ID", true);
  const nonce = field("Nonce", true);
  const issuedAt = field("Issued At", true);
  if (!uri || !version || !chainIdText || !nonce || !issuedAt) return null;
  if (version !== "1" || !/^[1-9][0-9]{0,15}$/.test(chainIdText)) return null;
  const chainId = Number(chainIdText);
  if (!Number.isSafeInteger(chainId)) return null;

  const expirationTime = field("Expiration Time", false);
  const notBefore = field("Not Before", false);
  const requestId = field("Request ID", false);
  if (expirationTime === null || notBefore === null || requestId === null) return null;

  let resources: string[] | undefined;
  if (lines[at] === "Resources:") {
    at++;
    resources = [];
    while (at < lines.length && lines[at].startsWith("- ") && lines[at].length > 2) {
      resources.push(lines[at++].slice(2));
    }
  }
  // Anything left over is a second copy of a field, a misplaced field or an unknown line.
  if (at !== lines.length) return null;

  for (const time of [issuedAt, expirationTime, notBefore]) {
    if (time !== undefined && !Number.isFinite(new Date(time).getTime())) return null;
  }

  return {
    scheme: header[1]?.toLowerCase(),
    domain: header[2],
    address,
    statement,
    uri,
    version,
    chainId,
    nonce,
    issuedAt,
    expirationTime,
    notBefore,
    requestId,
    resources,
  };
}

// ---------------------------------------------------------------------------
// Session helpers (exported for use by require-auth and other modules)
// ---------------------------------------------------------------------------

/** Prefix of a stored session token: the SHA-256 of the token the client holds, never the token. */
const SESSION_HASH_PREFIX = "sha256:";

/** What the sessions table stores for a session token. */
export function storedSessionToken(token: string): string {
  return SESSION_HASH_PREFIX + createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * The session row for a token a client presents. Sessions are stored by the hash of their token;
 * a session stored before hashing holds the token itself and keeps working until it expires
 * (24 hours at most). A presented value shaped like a stored hash is never looked up as itself, so
 * a copy of the table opens no session issued since.
 */
export function findSessionByToken(token: string) {
  if (!token || token.startsWith(SESSION_HASH_PREFIX)) return undefined;
  const repo = getRepos().sessions;
  return repo.findByToken(storedSessionToken(token)) ?? repo.findByToken(token);
}

/** End a session and its own keys atomically, preserving keys from other sessions. */
function deleteSessionAndRevokeKeys(token: string) {
  const repos = getRepos();
  getStore().db.transaction(() => {
    const session = findSessionByToken(token);
    if (!session) return;

    // Minting preserves the stored session address, including its casing.
    for (const key of repos.apiKeys.findByOperator(session.walletAddress)) {
      if (key.revokedAt) continue;
      let metadata;
      try { metadata = JSON.parse(key.metadata ?? "{}"); } catch { continue; }
      if (metadata?.source === "siwe-session" && metadata.sessionId === session.id) {
        repos.apiKeys.revoke(key.id);
        forgetProvenKeyId(key.id);
      }
    }
    repos.sessions.deleteByToken(session.token);
  });
}

/**
 * Resolve a session from the request.
 * Checks both cookie (`pcc_session`) and Authorization Bearer header.
 * Returns the session address or null.
 */
export function resolveSession(
  req: FastifyRequest,
): { address: `0x${string}`; token: string } | null {
  const repo = getRepos().sessions;

  // 1. Try cookie — verify HMAC signature to detect tampering (red team #52)
  const rawCookie = req.cookies?.pcc_session;
  if (rawCookie) {
    let cookieToken: string | null = null;
    try {
      // unsignCookie returns { valid, value, renew } when the cookie was signed.
      // Falls back to raw token if cookies are unsigned (backward compat for
      // sessions issued before signing was wired).
      const unsigned = (req as any).unsignCookie?.(rawCookie);
      if (unsigned && typeof unsigned === "object") {
        if (unsigned.valid) {
          cookieToken = unsigned.value;
        } else {
          // Tampered cookie — log and reject
          // Also pass through if the value happens to match a known token
          // (covers the rollout window where old unsigned cookies still exist)
          cookieToken = null;
        }
      } else {
        cookieToken = rawCookie;
      }
    } catch {
      // If unsignCookie throws (malformed), reject rather than falling through
      // to the raw value (R5 NEW-07 cookie HMAC bypass fix)
      cookieToken = null;
    }

    if (cookieToken) {
      const session = findSessionByToken(cookieToken);
      if (session && new Date(session.expiresAt).getTime() > Date.now()) {
        return { address: session.walletAddress as `0x${string}`, token: cookieToken };
      }
      if (session) repo.deleteByToken(session.token);
    }
  }

  // 2. Try Bearer token
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const bearerToken = authHeader.slice(7);
    const session = findSessionByToken(bearerToken);
    if (session && new Date(session.expiresAt).getTime() > Date.now()) {
      return { address: session.walletAddress as `0x${string}`, token: bearerToken };
    }
    if (session) repo.deleteByToken(session.token);
  }

  return null;
}

/**
 * Get active session count (for debug endpoints).
 */
export function getSessionCount(): number {
  cleanExpired();
  return getRepos().sessions.countActive();
}

/**
 * List active sessions (for debug endpoints).
 */
export function listSessions(): Array<{
  address: string;
  createdAt: string;
  expiresAt: string;
}> {
  cleanExpired();
  const rows = getRepos().sessions.listActive(new Date().toISOString());
  return rows.map((s) => ({
    address: s.walletAddress,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
  }));
}

// ---------------------------------------------------------------------------
// Fastify Plugin
// ---------------------------------------------------------------------------

/** The sign-in's issue time is far from the server's clock: by how many minutes, and what to do about it. */
function clockOffMessage(offMs: number, direction: "ahead of" | "behind"): string {
  const minutes = Math.max(1, Math.round(offMs / 60_000));
  return `This device's clock seems to be about ${minutes} minute${minutes === 1 ? "" : "s"} ${direction} the server's. `
    + "Set the device to take its time automatically, then sign in again.";
}

/**
 * Why a sign-in is more than five minutes old. The server gave out the nonce NONCE_TTL_MS before its expiry:
 * a message not earlier than that moment by more than the clock allowance was only slow; one earlier than
 * that comes from a clock that runs behind. A nonce no longer known can't tell the two apart.
 */
function tooOldMessage(issuedMs: number, checkedAt: number, nonceExpiry: number | undefined): string {
  if (nonceExpiry === undefined) {
    return "This sign-in took longer than five minutes, or this device's clock is behind the server's. "
      + "Begin the sign-in again; if this comes back, set the device to take its time automatically.";
  }
  const nonceGivenAt = nonceExpiry - NONCE_TTL_MS;
  if (nonceGivenAt - issuedMs <= MAX_AS_OF_SKEW_MS) {
    return "This sign-in took longer than five minutes. Begin it again.";
  }
  return clockOffMessage(checkedAt - issuedMs, "behind");
}

export async function siweAuthPlugin(app: FastifyInstance) {
  // ----- GET /api/auth/nonce -----
  app.get("/api/auth/nonce", async (req, reply) => {
    // The per-address limit comes before any cleanup or write, so a refused call costs no database work.
    const network = addressKeyOf(req.ip);
    if (!takeNonceWindow(network, Date.now())) {
      return reply.header("Retry-After", "60").status(429).send({
        error: "nonce_rate_limited",
        message: "Too many sign-in nonces were requested from this network address in the last minute. Try again in a minute.",
      });
    }
    cleanExpired();
    // A full store gives the newcomer the place of the oldest nonce of the network that holds the most (its own,
    // when it holds as many as any other), the same rule as the sessions of /mcp; only a store with nothing to
    // give refuses.
    if (nonces.size >= nonceLiveCap) {
      const place = placeForNewcomer([...nonces].map(([key, n]) => ({ key, network: n.network, lastUsed: n.expiry })), network);
      if (place) nonces.delete(place.key);
    }
    if (nonces.size >= nonceLiveCap) {
      return reply.header("Retry-After", "5").status(503).send({
        error: "nonce_capacity",
        message: "Too many sign-ins are open at once. Try again in a few seconds.",
      });
    }
    const nonce = randomBytes(16).toString("hex");
    nonces.set(nonce, { expiry: Date.now() + NONCE_TTL_MS, network });
    return reply.send({ nonce });
  });

  // ----- POST /api/auth/verify -----
  app.post("/api/auth/verify", async (req, reply) => {
    if (!isFeatureEnabled("sign_in")) return reply.code(409).send(featurePaused("sign_in"));
    // Rate limit SIWE verify to prevent signature replay flooding (red team #27)
    if (!canSiweVerify(req.ip)) {
      return reply.status(429).send({
        error: "rate_limited",
        message: "Too many verification attempts. Try again in a minute.",
      });
    }

    const body = (req.body ?? {}) as {
      message?: string;
      signature?: string;
    };

    if (!body.message || !body.signature) {
      return reply
        .status(400)
        .send({ error: "Missing message or signature" });
    }

    // Parse the SIWE message
    const parsed = parseSiweMessage(body.message);
    if (!parsed) {
      return reply
        .status(400)
        .send({ error: "Invalid SIWE message format" });
    }

    // The message must name this installation's configured public origin, never a request header.
    let site: PublicOrigin;
    try {
      site = publicOrigin();
    } catch {
      return reply.status(503).send({ error: "public_origin_unconfigured" });
    }
    let uriOrigin: string | null = null;
    try { uriOrigin = new URL(parsed.uri).origin; } catch { /* refused below */ }
    const schemeOk = parsed.scheme === undefined || `${parsed.scheme}:` === new URL(site.origin).protocol;
    if (parsed.domain.toLowerCase() !== site.host || !schemeOk || uriOrigin !== site.origin) {
      return reply.status(401).send({
        error: "Domain mismatch",
        message: `SIWE message must name the domain '${site.host}' and a URI on '${site.origin}'`,
      });
    }

    // The Chain ID line is present and numeric (the parser refuses it otherwise). A plain wallet's
    // signature binds to no chain, so its number is not compared; a contract wallet's signature is
    // checked on the configured sign-in chain only, and verifyEvmMessageSignature refuses any other.

    // The issue time lies within the last five minutes; a client clock may run ahead of this one
    // by the allowance the project uses for other clocks. The one-time nonce still refuses repeats.
    const checkedAt = Date.now();
    const issuedMs = new Date(parsed.issuedAt).getTime();
    if (issuedMs > checkedAt + MAX_AS_OF_SKEW_MS) {
      return reply.status(401).send({ error: "SIWE message issued in the future", message: clockOffMessage(issuedMs - checkedAt, "ahead of") });
    }
    if (checkedAt - issuedMs > 5 * 60 * 1000) {
      return reply.status(401).send({ error: "SIWE message too old (>5 minutes)", message: tooOldMessage(issuedMs, checkedAt, nonces.get(parsed.nonce)?.expiry) });
    }
    if (parsed.notBefore && new Date(parsed.notBefore).getTime() > checkedAt) {
      return reply.status(401).send({ error: "SIWE message not yet valid" });
    }

    // Validate nonce
    const nonceExpiry = nonces.get(parsed.nonce)?.expiry;
    if (!nonceExpiry || nonceExpiry < Date.now()) {
      return reply.status(401).send({ error: "Nonce expired or invalid" });
    }
    // Claim synchronously before signature verification can yield to another request.
    nonces.delete(parsed.nonce);

    // Validate expiration time if present
    if (parsed.expirationTime && new Date(parsed.expirationTime).getTime() < Date.now()) {
      return reply.status(401).send({ error: "SIWE message expired" });
    }

    // Verify EOA, deployed smart-account and counterfactual smart-account signatures.
    try {
      const check = await verifyEvmMessageSignature({
        address: parsed.address,
        message: body.message,
        signature: body.signature,
        chainId: parsed.chainId,
      });

      if (!check.ok) {
        switch (check.reason) {
          case "malformed":
            return reply.status(400).send({ error: "Invalid signature format" });
          case "invalid":
            return reply.status(401).send({ error: "Invalid signature" });
          case "wrong_chain":
            return reply.status(401).send({ error: "wrong_chain" });
          case "unconfigured":
            return reply.status(503).send({ error: "smart_account_signin_unavailable" });
          case "unavailable":
            return reply.header("Retry-After", "5").status(503).send({ error: "signature_verifier_unavailable" });
          default: {
            const _exhaustiveReason: never = check.reason;
            break;
          }
        }
        return reply.status(401).send({ error: "Invalid signature" });
      }
    } catch {
      return reply
        .status(401)
        .send({ error: "Signature verification failed" });
    }

    // Create session
    const token = randomUUID();
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
    getRepos().sessions.insert({
      id: randomUUID(),
      walletAddress: parsed.address,
      token: storedSessionToken(token),
      createdAt,
      expiresAt,
      lastActiveAt: createdAt,
    });

    // Set HTTP-only HMAC-signed cookie (red team #52 fix — actually wired now)
    return reply
      .setCookie("pcc_session", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 24 * 60 * 60, // 24 hours in seconds
        signed: true,
      })
      .send({
        token,
        address: parsed.address,
        expiresAt,
      });
  });

  // Session keys hold self-service scopes, expire within twelve hours or at session expiry, and are revoked on logout.
  app.post("/api/auth/session-key", async (req, reply) => {
    if (!isFeatureEnabled("key_minting")) return reply.code(409).send(featurePaused("key_minting"));
    if (req.apiKeyId != null) {
      return reply.status(403).send({
        error: "session_required", message: "A SIWE session is required to mint a session key",
      });
    }

    try {
      const repos = getRepos();
      const session = resolveSession(req);
      const sessionRow = session ? findSessionByToken(session.token) : undefined;
      const now = new Date();
      const sessionExpiry = sessionRow ? new Date(sessionRow.expiresAt).getTime() : NaN;
      if (!session || !sessionRow || !(sessionExpiry > now.getTime())) {
        return reply.status(401).send({
          error: "session_required", message: "A valid SIWE session is required to mint a session key",
        });
      }
      // Credential creation needs the resolved session's explicit bearer proof.
      if (req.headers.authorization !== `Bearer ${session.token}`) {
        return reply.status(401).send({
          error: "session_required", message: "An explicitly carried SIWE session is required to mint a session key",
        });
      }

      const expiresAt = new Date(Math.min(sessionExpiry, now.getTime() + 12 * 60 * 60 * 1000)).toISOString();
      const { rawKey, record } = getStore().db.transaction((db) => {
        // Replace this session's key and exclude expired session keys from the active-key cap.
        for (const key of repos.apiKeys.findByOperator(session.address)) {
          if (key.revokedAt) continue;
          let metadata;
          try { metadata = JSON.parse(key.metadata ?? "{}"); } catch { continue; }
          if (metadata?.source === "siwe-session" && (
            metadata.sessionId === sessionRow.id || (key.expiresAt && new Date(key.expiresAt).getTime() <= now.getTime())
          )) {
            repos.apiKeys.revoke(key.id);
            forgetProvenKeyId(key.id);
          }
        }

        const { rawKey, record } = provisionApiKey({
          operatorId: session.address,
          scopes: [...SELF_SERVICE_KEY_SCOPES],
          expiresAt,
          metadata: { source: "siwe-session", sessionId: sessionRow.id, provisionedAt: now.toISOString() },
        });
        if (!record) throw new Error("Failed to provision key");

        // A session key has no custodial wallet and cannot enter the identity-write retry queue.
        db.update(schema.apiKeys).set({
          operatorWalletCustody: null,
          onchainStatus: "disabled",
          agentWalletOnchainStatus: null,
        }).where(eq(schema.apiKeys.id, record.id)).run();
        return { rawKey, record };
      });

      auditService.log({
        eventType: "auth.session_key_minted",
        actor: session.address,
        resourceType: "api_key",
        resourceId: record.id,
        action: "create",
        metadata: { expires_at: record.expiresAt },
      });
      return reply.status(201).send({
        api_key: rawKey,
        key_id: record.id,
        operator_id: session.address,
        scopes: JSON.parse(record.scopes),
        expires_at: record.expiresAt,
        created_at: record.createdAt,
      });
    } catch (err: unknown) {
      if (classifyProvisionError(err) === "too_many_keys") {
        return reply.status(429).send({
          error: "too_many_keys", message: "Maximum 5 active API keys per operator",
        });
      }
      return reply.status(500).send({ error: "provision_failed", message: "Failed to provision key" });
    }
  });

  // ----- GET /api/auth/me -----
  app.get("/api/auth/me", async (req, reply) => {
    const session = resolveSession(req);
    if (!session) {
      return reply.status(401).send({ error: "Not authenticated" });
    }
    return reply.send({ address: session.address });
  });

  // ----- POST /api/auth/logout -----
  app.post("/api/auth/logout", async (req, reply) => {
    // Clear cookie-based session — verify signature before deletion
    const rawCookie = req.cookies?.pcc_session;
    if (rawCookie) {
      let cookieToken: string | null = null;
      try {
        const unsigned = (req as any).unsignCookie?.(rawCookie);
        if (unsigned && typeof unsigned === "object") {
          cookieToken = unsigned.valid ? unsigned.value : null;
        } else {
          cookieToken = rawCookie;
        }
      } catch {
        cookieToken = null;
      }
      if (cookieToken) deleteSessionAndRevokeKeys(cookieToken);
    }

    // Clear bearer-based session
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      deleteSessionAndRevokeKeys(authHeader.slice(7));
    }

    return reply.clearCookie("pcc_session", { path: "/" }).send({ ok: true });
  });

  // ----- GET /api/auth/sessions (scoped to caller only) -----
  // Only returns the caller's own sessions, not all sessions globally.
  app.get("/api/auth/sessions", async (req, reply) => {
    const { ownIdentityOfKey, resolveApiKey } = await import("./api-key-auth.js");
    const keyRecord = resolveApiKey(req);
    const session = resolveSession(req);
    if (!keyRecord && !session) {
      return reply.status(401).send({ error: "Authentication required" });
    }

    // Only the caller's own sessions: its session's wallet, or the wallet its key holds by proof (a key
    // that only names a wallet lists none). Addresses that differ only in capital letters are one wallet.
    const callerAddress = (session?.address ?? ownIdentityOfKey(keyRecord ?? null))?.toLowerCase();
    if (callerAddress) {
      const allSessions = listSessions();
      const mySessions = allSessions.filter(
        (s: any) => String(s.walletAddress ?? s.address ?? "").toLowerCase() === callerAddress,
      );
      return { count: mySessions.length, sessions: mySessions };
    }

    return { count: 0, sessions: [] };
  });
}
