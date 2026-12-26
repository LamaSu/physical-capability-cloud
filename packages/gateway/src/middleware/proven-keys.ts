/**
 * The keys the server has proven a short while ago, so the request limiter can count a proven
 * key for itself instead of for its address (rate-limiter.ts).
 *
 * It holds only the hash of a key (hashApiKey, the hash the key table stores) with the time of
 * its last proof and the key's id, never the key itself. A key is forgotten 5 minutes after its
 * last proof (every proven call renews it), at once when the gate refuses it (revoked, expired,
 * unknown) or when it is revoked, and the oldest goes first when the memory is full.
 */
import type { FastifyRequest } from "fastify";
import { hashApiKey } from "../auth/api-key-auth.js";
import { MAX_COUNTED_ADDRESSES, setCounted } from "./address-key.js";

/** How long a proof is remembered after the key's last proven call. */
export const PROVEN_KEY_TTL_MS = 5 * 60_000;

const provenKeys = new Map<string, { provenAt: number; keyId: string }>();
/** What the limiter gives back to the address when the gate proves the key of this call. */
const giveBacks = new WeakMap<FastifyRequest, () => void>();
/** Keys remembered at once; the oldest goes first when full. Lowered only by tests. */
let provenCap = MAX_COUNTED_ADDRESSES;

/** The hash of the key this call presents as `Authorization: Bearer pcc_…` (the guard of resolveApiKey), or null. */
export function presentedKeyHash(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  return typeof auth === "string" && auth.startsWith("Bearer pcc_") ? hashApiKey(auth.slice(7)) : null;
}

/** Whether the key with this hash was proven within the last 5 minutes; an older proof is forgotten here. */
export function isKeyProven(keyHash: string, now: number = Date.now()): boolean {
  const entry = provenKeys.get(keyHash);
  if (!entry) return false;
  if (now - entry.provenAt > PROVEN_KEY_TTL_MS) {
    provenKeys.delete(keyHash);
    return false;
  }
  return true;
}

/** The limiter counted this call on its address: when the gate proves its key, `giveBack` runs once. */
export function onKeyProven(req: FastifyRequest, giveBack: () => void): void {
  giveBacks.set(req, giveBack);
}

/**
 * The server has just proven the key with this stored hash (its record's keyHash). With the call
 * that presented it, the limiter's count of that call is given back to the address.
 */
export function markKeyProven(key: { id: string; keyHash?: string | null }, req?: FastifyRequest): void {
  if (typeof key.keyHash === "string" && key.keyHash !== "") {
    setCounted(provenKeys, key.keyHash, { provenAt: Date.now(), keyId: key.id }, provenCap);
  }
  if (!req) return;
  const giveBack = giveBacks.get(req);
  giveBacks.delete(req);
  giveBack?.();
}

/** The gate refused the key this call presents: it counts for its address again from now on. */
export function forgetPresentedKey(req: FastifyRequest): void {
  const keyHash = presentedKeyHash(req);
  if (keyHash !== null) provenKeys.delete(keyHash);
}

/** A key was revoked: it counts for its address again from its next call. */
export function forgetProvenKeyId(keyId: string): void {
  for (const [keyHash, entry] of provenKeys) {
    if (entry.keyId === keyId) provenKeys.delete(keyHash);
  }
}

/** Removes every proof older than 5 minutes (the limiter's cleanup timer). */
export function sweepProvenKeys(now: number = Date.now()): void {
  for (const [keyHash, entry] of provenKeys) {
    if (now - entry.provenAt > PROVEN_KEY_TTL_MS) provenKeys.delete(keyHash);
  }
}

/** Test-only state reset. */
export function __resetProvenKeys(): void {
  provenKeys.clear();
  provenCap = MAX_COUNTED_ADDRESSES;
}

/** Test-only: a small upper size, so the oldest key going first can be seen. */
export function __setProvenKeysCapForTest(cap: number): void {
  provenCap = cap;
}
