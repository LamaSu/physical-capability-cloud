/**
 * The name a connecting address is counted under, for every limit that counts per address.
 *
 * One network counts once: an IPv4 address is itself, an IPv4 address written in IPv6 form
 * (`::ffff:a.b.c.d`) is that IPv4 address, and an IPv6 address is counted by its first 64 bits,
 * the block one household or server usually holds, in one spelling. Whatever cannot be read as
 * an address counts together under UNREADABLE_ADDRESS_KEY, so a malformed value never opens a
 * fresh counter of its own.
 */
import { isIPv4, isIPv6 } from "node:net";

/** The one name every unreadable address is counted under. */
export const UNREADABLE_ADDRESS_KEY = "unreadable-address";

/**
 * Most addresses one counter map holds: far above the callers a single gateway serves in one
 * window, and small enough (about ten megabytes per map) that a caller who cycles addresses
 * cannot use up memory; past it the oldest entry goes first.
 */
export const MAX_COUNTED_ADDRESSES = 100_000;

export function addressKeyOf(ip: string | undefined | null): string {
  if (typeof ip !== "string") return UNREADABLE_ADDRESS_KEY;
  const lower = ip.trim().toLowerCase();
  if (isIPv4(lower)) return lower;
  const mapped = lower.startsWith("::ffff:") ? lower.slice(7) : null;
  if (mapped !== null && isIPv4(mapped)) return mapped;
  const bare = lower.split("%", 1)[0] ?? "";
  if (!isIPv6(bare)) return UNREADABLE_ADDRESS_KEY;
  // The URL parser writes every IPv6 address in one spelling (an embedded IPv4 tail as hex too).
  const normalized = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  const [head = "", tail = ""] = normalized.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = normalized.includes("::") ? [...front, ...new Array(8 - front.length - back.length).fill("0"), ...back] : front;
  if (groups.slice(0, 5).every((g) => parseInt(g, 16) === 0) && parseInt(groups[5] ?? "0", 16) === 0xffff) {
    // ::ffff:hhhh:hhhh is the mapped IPv4 address written in hex.
    const hi = parseInt(groups[6] ?? "0", 16);
    const lo = parseInt(groups[7] ?? "0", 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  }
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/**
 * Sets `key` in a counter map that holds at most `max` entries. A key set again moves to the
 * newest end; when a new key would pass `max`, the oldest entries are removed first.
 */
export function setCounted<V>(map: Map<string, V>, key: string, value: V, max: number = MAX_COUNTED_ADDRESSES): void {
  map.delete(key);
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}
