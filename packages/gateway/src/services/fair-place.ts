/**
 * Which entry of a full, bounded store gives its place to a newcomer, so that a few networks can't take every
 * place and lock everybody else out. The place comes from the network that holds the most entries: its least
 * recently used one ends. When the newcomer's own network holds as many as any other, its own least recently used
 * one ends. An entry marked busy (a call in flight) is chosen only when no other entry of that network can be.
 *
 * `held` counts every place a network holds, entries that can't be ended included (places held for a start in
 * flight); `entries` are the ones that can be ended. A network that holds only places that can't be ended gives
 * none; null when no entry can be ended at all, and the caller keeps its refusal.
 *
 * Used by the sessions of /mcp (mcp/http-mcp-server.ts), the open sign-in nonces (auth/siwe-auth.ts) and the
 * wizard sessions and their step data (routes/wizard.ts). The wizard marks nothing busy: a session that is being
 * completed never gives its place, so it is no entry and counts in `extraHeld`.
 */
export interface PlaceHolder<K> {
  key: K;
  network: string;
  /** When the entry was last used (or made); the smallest ends first. */
  lastUsed: number;
  /** A call in flight: ended only when the network has no other entry. */
  busy?: boolean;
  /** How much of the store the entry holds (bytes, for a store bounded by size); 1 when not given. */
  size?: number;
}

/** The least recently used entry of `network`, an idle one before a busy one; null when it holds none. */
export function leastRecentlyUsedOf<K>(entries: Iterable<PlaceHolder<K>>, network: string): PlaceHolder<K> | null {
  let best: PlaceHolder<K> | null = null;
  for (const e of entries) {
    if (e.network !== network) continue;
    if (
      best === null
      || (best.busy === true && e.busy !== true)
      || (Boolean(best.busy) === Boolean(e.busy) && e.lastUsed < best.lastUsed)
    ) best = e;
  }
  return best;
}

/**
 * The entry to end so that a newcomer from `newcomer` gets a place in a full store, or null when nothing can be
 * ended. `extraHeld` adds places that count for a network but can't be ended (for example starts in flight).
 */
export function placeForNewcomer<K>(
  entries: Iterable<PlaceHolder<K>>,
  newcomer: string,
  extraHeld: ReadonlyMap<string, number> = new Map(),
): PlaceHolder<K> | null {
  const list = [...entries];
  const held = new Map<string, number>(extraHeld);
  const endable = new Set<string>();
  for (const e of list) {
    held.set(e.network, (held.get(e.network) ?? 0) + (e.size ?? 1));
    endable.add(e.network);
  }
  const own = held.get(newcomer) ?? 0;
  let most = 0;
  for (const n of held.values()) most = Math.max(most, n);
  if (own > 0 && own >= most && endable.has(newcomer)) return leastRecentlyUsedOf(list, newcomer);
  // The network that holds the most among those that can give a place; on a tie, the one whose least recently
  // used entry is the oldest.
  let chosen: PlaceHolder<K> | null = null;
  let chosenHeld = -1;
  for (const network of endable) {
    const n = held.get(network) ?? 0;
    if (n < chosenHeld) continue;
    const candidate = leastRecentlyUsedOf(list, network);
    if (candidate === null) continue;
    if (n > chosenHeld || candidate.lastUsed < (chosen?.lastUsed ?? Infinity)) {
      chosen = candidate;
      chosenHeld = n;
    }
  }
  return chosen;
}
