type ResourceKind = "machine" | "worker" | "external";
type Window = { start: number; end: number };
type HoldRequest = Window & {
  operationId: string;
  listingId: string;
  ttlMs: number;
};
type HoldResult =
  | { ok: true; holdId: string; expiresAt: number }
  | {
      ok: false;
      reason: "unbound_listing" | "invalid_window" | "invalid_ttl" | "unavailable" | "operation_conflict";
    };
type ConfirmResult =
  | { ok: true; slotId: string }
  | { ok: false; reason: "unknown_hold" | "expired" | "already_confirmed" };
type Hold = Window & {
  resourceId: string;
  listingId: string;
  expiresAt: number;
  confirmed: boolean;
};
type Slot = Window & { resourceId: string; listingId: string; commitmentRef: string };

function validWindow(start: number, end: number): boolean {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < end;
}

function overlaps(window: Window, start: number, end: number): boolean {
  return window.start < end && start < window.end;
}

/** In-memory capacity authority. Each operation completes without yielding. */
export function createResourceSchedule({ now = Date.now }: { now?: () => number } = {}) {
  const resources = new Map<string, { kind: ResourceKind; externalBusy: (Window & { ref: string })[] }>();
  const listings = new Map<string, string>();
  const holds = new Map<string, Hold>();
  const slots = new Map<string, Slot>();
  const operations = new Map<string, { request: HoldRequest; result: HoldResult }>();
  let nextHoldId = 1;
  let nextSlotId = 1;

  function requireResource(resourceId: string) {
    const resource = resources.get(resourceId);
    if (!resource) throw new Error("unknown_resource");
    return resource;
  }

  function blocked(resourceId: string, start: number, end: number, at: number): boolean {
    for (const hold of holds.values()) {
      if (hold.resourceId === resourceId && !hold.confirmed && hold.expiresAt > at && overlaps(hold, start, end)) {
        return true;
      }
    }
    for (const slot of slots.values()) {
      if (slot.resourceId === resourceId && overlaps(slot, start, end)) return true;
    }
    return requireResource(resourceId).externalBusy.some((busy) => overlaps(busy, start, end));
  }

  function registerResource(resourceId: string, kind: ResourceKind): void {
    const existing = resources.get(resourceId);
    if (existing) {
      if (existing.kind !== kind) throw new Error("resource_conflict");
      return;
    }
    resources.set(resourceId, { kind, externalBusy: [] });
  }

  function bindListing(
    listingId: string,
    resourceId: string,
  ): { ok: true } | { ok: false; reason: "listing_busy" } {
    requireResource(resourceId);
    if (listings.get(listingId) === resourceId) return { ok: true };
    const at = now();
    for (const hold of holds.values()) {
      if (hold.listingId === listingId && !hold.confirmed && hold.expiresAt > at) {
        return { ok: false, reason: "listing_busy" };
      }
    }
    for (const slot of slots.values()) {
      if (slot.listingId === listingId) return { ok: false, reason: "listing_busy" };
    }
    listings.set(listingId, resourceId);
    return { ok: true };
  }

  function addExternalBusy(resourceId: string, start: number, end: number, ref: string): void {
    const resource = requireResource(resourceId);
    if (!validWindow(start, end)) throw new Error("invalid_window");
    if (blocked(resourceId, start, end, now())) throw new Error("unavailable");
    resource.externalBusy.push({ start, end, ref });
  }

  function hold(input: HoldRequest): HoldResult {
    // Snapshot fields so caller mutation cannot change an operation's identity.
    const { operationId, listingId, start, end, ttlMs } = input;
    const request = { operationId, listingId, start, end, ttlMs };
    const previous = operations.get(operationId);
    if (previous) {
      const original = previous.request;
      if (original.listingId !== listingId || !Object.is(original.start, start)
        || !Object.is(original.end, end) || !Object.is(original.ttlMs, ttlMs)) {
        return { ok: false, reason: "operation_conflict" };
      }
      return { ...previous.result };
    }

    function remember(result: HoldResult): HoldResult {
      operations.set(operationId, { request, result });
      return { ...result };
    }

    if (!validWindow(start, end)) return remember({ ok: false, reason: "invalid_window" });
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) return remember({ ok: false, reason: "invalid_ttl" });
    const resourceId = listings.get(listingId);
    if (resourceId === undefined) return remember({ ok: false, reason: "unbound_listing" });
    const at = now();
    const expiresAt = at + ttlMs;
    if (!Number.isSafeInteger(expiresAt)) return remember({ ok: false, reason: "invalid_ttl" });
    if (blocked(resourceId, start, end, at)) return remember({ ok: false, reason: "unavailable" });

    const holdId = `hold_${nextHoldId++}`;
    holds.set(holdId, { resourceId, listingId, start, end, expiresAt, confirmed: false });
    return remember({ ok: true, holdId, expiresAt });
  }

  function confirm(holdId: string, { commitmentRef }: { commitmentRef: string }): ConfirmResult {
    const held = holds.get(holdId);
    if (!held) return { ok: false, reason: "unknown_hold" };
    if (held.confirmed) return { ok: false, reason: "already_confirmed" };
    if (held.expiresAt <= now()) return { ok: false, reason: "expired" };
    const slotId = `slot_${nextSlotId++}`;
    slots.set(slotId, {
      resourceId: held.resourceId,
      listingId: held.listingId,
      start: held.start,
      end: held.end,
      commitmentRef,
    });
    // Keep the hold as a tombstone so repeat confirmation cannot book again.
    held.confirmed = true;
    return { ok: true, slotId };
  }

  function cancel(id: string): { ok: true } | { ok: false; reason: "unknown" } {
    const held = holds.get(id);
    if (held && !held.confirmed) {
      holds.delete(id);
      return { ok: true };
    }
    if (slots.delete(id)) return { ok: true };
    return { ok: false, reason: "unknown" };
  }

  function isAvailable(listingId: string, start: number, end: number): { available: boolean } {
    const resourceId = listings.get(listingId);
    return {
      available: resourceId !== undefined && validWindow(start, end) && !blocked(resourceId, start, end, now()),
    };
  }

  return { registerResource, bindListing, addExternalBusy, hold, confirm, cancel, isAvailable };
}
