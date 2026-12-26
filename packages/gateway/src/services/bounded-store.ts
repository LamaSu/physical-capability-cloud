/**
 * A keyed in-memory store with three bounds: how many entries, how many bytes
 * (the JSON length of each value), and how long an entry lives. When a new entry
 * would pass a bound after the expired ones are dropped, `set` throws
 * `StoreFullError` and the store is unchanged: a full store refuses the new
 * entry and never drops somebody's live one to make room. Replacing an existing
 * key is measured with the new value in place of the old.
 *
 * A store that all callers share can also hold an own share for each owner
 * (`ownerShare`): an entry set with an owner counts toward that owner's entries and
 * bytes, and a set that would pass the owner's share throws `OwnerShareFullError`,
 * so one caller cannot fill the store that all use. `OWNER_SHARE_OF` gives the share
 * the photo store has used: a quarter of the store.
 *
 * An entry may stand for bytes held elsewhere (a line in a file): `set` with `bytes`
 * counts those toward the store and its owner in place of the value's JSON length.
 *
 * The API follows Map's where it overlaps, so a Map can be swapped for it.
 */

export class StoreFullError extends Error {
  readonly code = "store_full";
  constructor(readonly store: string) {
    super(`${store} is full; try again later.`);
    this.name = "StoreFullError";
  }
}

/** A set that would pass its owner's own share of a store; the store is unchanged. */
export class OwnerShareFullError extends StoreFullError {
  constructor(store: string) {
    super(store);
    this.message = `${store} holds as much as it keeps for one caller. Wait until your earlier entries expire or are removed, then try again.`;
    this.name = "OwnerShareFullError";
  }
}

/** Each owner's share of a store: a quarter of its entries and of its bytes. */
export function OWNER_SHARE_OF(bounds: { maxEntries: number; maxBytes: number }): { maxEntries: number; maxBytes: number } {
  return { maxEntries: Math.max(1, Math.floor(bounds.maxEntries / 4)), maxBytes: Math.max(1, Math.floor(bounds.maxBytes / 4)) };
}

export interface StoreBounds {
  /** Most entries held at once. */
  maxEntries: number;
  /** Most bytes held at once, summed over the values' JSON length. */
  maxBytes: number;
  /** How long an entry lives after it was last set, in milliseconds (the most; `set` may give less). */
  ttlMs: number;
  /** Most entries and bytes one owner may hold, counted over the entries set with that owner. */
  ownerShare?: { maxEntries: number; maxBytes: number };
}

interface Slot<V> { value: V; bytes: number; expiresAt: number; owner?: string }

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

export class BoundedStore<K, V> {
  private readonly slots = new Map<K, Slot<V>>();
  private bytes = 0;
  /** Entries and bytes each owner holds, for the owner share. */
  private readonly owners = new Map<string, { entries: number; bytes: number }>();
  /** No entry expires before this time, so a prune before it has nothing to do. */
  private nextExpiry = Infinity;

  constructor(readonly name: string, readonly bounds: StoreBounds, private readonly now: () => number = () => Date.now()) {}

  get size(): number {
    this.prune();
    return this.slots.size;
  }

  /** Bytes currently held (the values' JSON length). */
  get heldBytes(): number {
    this.prune();
    return this.bytes;
  }

  get(key: K): V | undefined {
    const slot = this.slots.get(key);
    if (!slot) return undefined;
    if (slot.expiresAt <= this.now()) {
      this.remove(key, slot);
      return undefined;
    }
    return slot.value;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  /**
   * Stores the value, or throws StoreFullError (OwnerShareFullError when the owner's share
   * would be passed) and changes nothing. `ttlMs` may shorten this entry's life below the
   * store's bound, never lengthen it. With `owner`, the entry counts toward that owner's share.
   * With `bytes`, the entry counts that many bytes instead of its value's JSON length.
   */
  set(key: K, value: V, ttlOrOptions: number | { ttlMs?: number; owner?: string; bytes?: number } = this.bounds.ttlMs): this {
    const ttlMs = typeof ttlOrOptions === "number" ? ttlOrOptions : (ttlOrOptions.ttlMs ?? this.bounds.ttlMs);
    const owner = typeof ttlOrOptions === "number" ? undefined : ttlOrOptions.owner;
    const given = typeof ttlOrOptions === "number" ? undefined : ttlOrOptions.bytes;
    const bytes = given === undefined ? jsonBytes(value) : Math.max(0, given);
    const old = this.slots.get(key);
    const entries = this.slots.size + (old ? 0 : 1);
    const total = this.bytes - (old?.bytes ?? 0) + bytes;
    if (entries > this.bounds.maxEntries || total > this.bounds.maxBytes || this.passesOwnerShare(key, owner, bytes)) {
      this.prune();
      const live = this.slots.get(key);
      const entriesAfter = this.slots.size + (live ? 0 : 1);
      const totalAfter = this.bytes - (live?.bytes ?? 0) + bytes;
      if (entriesAfter > this.bounds.maxEntries || totalAfter > this.bounds.maxBytes) {
        throw new StoreFullError(this.name);
      }
      if (this.passesOwnerShare(key, owner, bytes)) throw new OwnerShareFullError(this.name);
    }
    const current = this.slots.get(key);
    if (current) this.remove(key, current);
    const expiresAt = this.now() + Math.min(Math.max(ttlMs, 0), this.bounds.ttlMs);
    this.slots.set(key, { value, bytes, expiresAt, ...(owner === undefined ? {} : { owner }) });
    this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
    this.bytes += bytes;
    if (owner !== undefined) {
      const use = this.owners.get(owner) ?? { entries: 0, bytes: 0 };
      this.owners.set(owner, { entries: use.entries + 1, bytes: use.bytes + bytes });
    }
    return this;
  }

  /** Entries and bytes one owner holds now. */
  heldBy(owner: string): { entries: number; bytes: number } {
    this.prune();
    return { ...(this.owners.get(owner) ?? { entries: 0, bytes: 0 }) };
  }

  /** Would setting `key` for `owner` with `bytes` pass that owner's share? */
  private passesOwnerShare(key: K, owner: string | undefined, bytes: number): boolean {
    const share = this.bounds.ownerShare;
    if (!share || owner === undefined) return false;
    const use = this.owners.get(owner) ?? { entries: 0, bytes: 0 };
    const old = this.slots.get(key);
    const mine = old !== undefined && old.owner === owner;
    const entries = use.entries + (mine ? 0 : 1);
    const held = use.bytes - (mine ? old.bytes : 0) + bytes;
    return entries > share.maxEntries || held > share.maxBytes;
  }

  delete(key: K): boolean {
    const slot = this.slots.get(key);
    if (!slot) return false;
    this.remove(key, slot);
    return true;
  }

  clear(): void {
    this.slots.clear();
    this.owners.clear();
    this.bytes = 0;
    this.nextExpiry = Infinity;
  }

  *entries(): IterableIterator<[K, V]> {
    this.prune();
    for (const [key, slot] of this.slots) yield [key, slot.value];
  }

  *values(): IterableIterator<V> {
    for (const [, value] of this.entries()) yield value;
  }

  *keys(): IterableIterator<K> {
    for (const [key] of this.entries()) yield key;
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries();
  }

  /**
   * Drops expired entries. Entries may have different lifetimes, so a prune looks
   * at every one, but only once the earliest of them is due.
   */
  private prune(): void {
    const now = this.now();
    if (now < this.nextExpiry) return;
    let next = Infinity;
    for (const [key, slot] of this.slots) {
      if (slot.expiresAt <= now) this.remove(key, slot);
      else next = Math.min(next, slot.expiresAt);
    }
    this.nextExpiry = next;
  }

  private remove(key: K, slot: Slot<V>): void {
    this.slots.delete(key);
    this.bytes -= slot.bytes;
    if (slot.owner !== undefined) {
      const use = this.owners.get(slot.owner);
      if (use) {
        const left = { entries: use.entries - 1, bytes: use.bytes - slot.bytes };
        if (left.entries <= 0) this.owners.delete(slot.owner);
        else this.owners.set(slot.owner, left);
      }
    }
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Counts, for each owner, the bytes it added to a file that all callers share, so the
 * file's own share for each owner (`OWNER_SHARE_OF` its size) can be held. An owner's
 * count lasts a day from its latest addition.
 */
export function fileShareStore(name: string, fileMaxBytes: number): BoundedStore<string, number> {
  // Each entry stands for at least one byte of the file, so the bytes bound is the one that holds.
  const bounds = { maxEntries: fileMaxBytes, maxBytes: fileMaxBytes };
  return new BoundedStore<string, number>(name, { ...bounds, ttlMs: DAY_MS, ownerShare: OWNER_SHARE_OF(bounds) });
}

/**
 * Counts `line`'s bytes toward `owner` before the line is added to the file, and returns
 * the step that takes the count back if the addition fails. Throws `OwnerShareFullError`
 * past the owner's share and `StoreFullError` past the file's size, changing nothing.
 */
export function takeFileShare(store: BoundedStore<string, number>, owner: string, line: string): () => void {
  const before = store.get(owner);
  const held = (before ?? 0) + Buffer.byteLength(line, "utf8");
  store.set(owner, held, { owner, bytes: held });
  return () => {
    if (before === undefined) store.delete(owner);
    else store.set(owner, before, { owner, bytes: before });
  };
}
