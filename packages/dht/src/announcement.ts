/**
 * Announcement helpers — create, sign, and verify capability announcements.
 *
 * Wraps the crypto functions from @pcc/a2a to produce signed
 * CapabilityAnnouncement objects that can be gossiped across the DHT.
 */

import type {
  CapabilityAnnouncement,
  CapabilitySummary,
  PeerEndpoint,
} from "@pcc/spec";
import { signAnnouncement, verifyAnnouncement } from "@pcc/a2a";

export interface CreateAnnouncementOpts {
  kernelDid: string;
  kernelId: string;
  capabilities: CapabilitySummary[];
  endpoints: PeerEndpoint[];
  /** TTL in seconds (default 300 = 5 minutes) */
  ttlSeconds?: number;
  /** Ed25519 secret key (hex) for signing */
  secretKey: string;
}

/**
 * Create a signed capability announcement ready for broadcast.
 */
export function createAnnouncement(
  opts: CreateAnnouncementOpts,
): CapabilityAnnouncement {
  const unsigned: Omit<CapabilityAnnouncement, "signature"> = {
    kernelDid: opts.kernelDid,
    kernelId: opts.kernelId,
    capabilities: opts.capabilities,
    endpoints: opts.endpoints,
    ttlSeconds: opts.ttlSeconds ?? 300,
    timestamp: new Date().toISOString(),
  };

  const signature = signAnnouncement(unsigned, opts.secretKey);

  return { ...unsigned, signature };
}

/**
 * Verify a capability announcement's signature.
 *
 * @param announcement - The announcement to verify
 * @param publicKey - The Ed25519 public key (hex) of the signing kernel
 * @returns true if the signature is valid
 */
export function verifyAnnouncementSignature(
  announcement: CapabilityAnnouncement,
  publicKey: string,
): boolean {
  return verifyAnnouncement(announcement, publicKey);
}

/** Upper bounds on one announcement's parts; a larger one is refused when it arrives. */
export const ANNOUNCEMENT_BOUNDS = {
  maxCapabilities: 64,
  maxEndpoints: 16,
  maxMaterials: 64,
  maxText: 512,
} as const;

const isText = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= ANNOUNCEMENT_BOUNDS.maxText;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * True when `x` has the form of a CapabilityAnnouncement: every field present with its
 * type, a positive finite TTL, and bounded lists. Anything else is refused before it is
 * stored, forwarded or returned from a search.
 */
export function isWellFormedAnnouncement(x: unknown): x is CapabilityAnnouncement {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const a = x as Record<string, unknown>;
  if (!isText(a.kernelDid) || !isText(a.kernelId) || !isText(a.timestamp) || typeof a.signature !== "string") return false;
  if (a.signature.length > ANNOUNCEMENT_BOUNDS.maxText) return false;
  if (!isNum(a.ttlSeconds) || a.ttlSeconds <= 0) return false;
  if (!Array.isArray(a.capabilities) || a.capabilities.length > ANNOUNCEMENT_BOUNDS.maxCapabilities) return false;
  for (const c of a.capabilities as unknown[]) {
    if (!c || typeof c !== "object" || Array.isArray(c)) return false;
    const cap = c as Record<string, unknown>;
    if (!isText(cap.type)) return false;
    if (cap.materials !== undefined) {
      if (!Array.isArray(cap.materials) || cap.materials.length > ANNOUNCEMENT_BOUNDS.maxMaterials) return false;
      if (!cap.materials.every(isText)) return false;
    }
    if (cap.priceRange !== undefined) {
      const p = cap.priceRange as Record<string, unknown> | null;
      if (!p || typeof p !== "object" || !isNum(p.min) || !isNum(p.max) || !isText(p.currency)) return false;
    }
    if (cap.queueDepth !== undefined && !isNum(cap.queueDepth)) return false;
  }
  if (!Array.isArray(a.endpoints) || a.endpoints.length > ANNOUNCEMENT_BOUNDS.maxEndpoints) return false;
  for (const e of a.endpoints as unknown[]) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return false;
    const ep = e as Record<string, unknown>;
    if (!isText(ep.transport) || !isText(ep.url) || !isNum(ep.priority)) return false;
  }
  return true;
}
