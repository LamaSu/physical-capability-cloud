import { beforeEach, describe, expect, it } from "vitest";
import { createResourceSchedule } from "../services/resource-schedule.js";

describe("resource schedule", () => {
  let now: number;
  let schedule: ReturnType<typeof createResourceSchedule>;

  beforeEach(() => {
    now = 0;
    schedule = createResourceSchedule({ now: () => now });
    schedule.registerResource("M", "machine");
    schedule.registerResource("W", "worker");
    schedule.registerResource("E", "external");
    schedule.bindListing("A", "M");
    schedule.bindListing("B", "M");
  });

  function request(operationId: string, listingId = "A", start = 0, end = 10, ttlMs = 1000) {
    return { operationId, listingId, start, end, ttlMs };
  }

  function reserve(operationId: string, listingId = "A", start = 0, end = 10, ttlMs = 1000) {
    const result = schedule.hold(request(operationId, listingId, start, end, ttlMs));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected a successful hold");
    return result;
  }

  function book(holdId: string) {
    const result = schedule.confirm(holdId, { commitmentRef: "private-commitment" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected a confirmed slot");
    return result;
  }

  it("shares machine capacity between listings with half-open windows", () => {
    reserve("a", "A", 0, 10);
    expect(schedule.hold(request("overlap", "B", 5, 15))).toEqual({ ok: false, reason: "unavailable" });
    expect(reserve("touching", "B", 10, 20).expiresAt).toBe(1000);
    expect(schedule.isAvailable("B", -10, 0)).toEqual({ available: true });
  });

  it("rejects equal, contained, enclosing and partially overlapping windows", () => {
    reserve("a", "A", 0, 10);
    for (const [start, end] of [[0, 10], [2, 8], [-1, 11], [-5, 5], [5, 15]]) {
      expect(schedule.hold(request(`overlap-${start}-${end}`, "B", start, end)))
        .toEqual({ ok: false, reason: "unavailable" });
    }
  });

  it("keeps confirmed slots across hold expiry and releases capacity on slot cancellation", () => {
    const held = reserve("a");
    const slot = book(held.holdId);
    now = held.expiresAt + 1;
    expect(schedule.hold(request("blocked", "B"))).toEqual({ ok: false, reason: "unavailable" });
    expect(schedule.cancel(slot.slotId)).toEqual({ ok: true });
    expect(reserve("released", "B").ok).toBe(true);
  });

  it("allows exactly one of two simultaneous async-wrapped hold attempts", async () => {
    const results = await Promise.all([
      (async () => schedule.hold(request("a", "A")))(),
      (async () => schedule.hold(request("b", "B")))(),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, reason: "unavailable" }]);
  });

  it("expires a hold exactly at expiresAt", () => {
    const held = reserve("a");
    expect(held.expiresAt).toBe(1000);
    now = held.expiresAt - 1;
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    expect(schedule.hold(request("before", "B"))).toEqual({ ok: false, reason: "unavailable" });
    now = held.expiresAt;
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
    expect(reserve("at-expiry", "B").expiresAt).toBe(2000);
  });

  it("refuses to confirm an expired hold without booking anything", () => {
    const held = reserve("a");
    now = held.expiresAt;
    expect(schedule.confirm(held.holdId, { commitmentRef: "late" })).toEqual({ ok: false, reason: "expired" });
    expect(schedule.isAvailable("A", 0, 10)).toEqual({ available: true });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("refuses unknown holds and repeat confirmations", () => {
    expect(schedule.confirm("made-up-id", { commitmentRef: "missing" }))
      .toEqual({ ok: false, reason: "unknown_hold" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
    const held = reserve("a");
    book(held.holdId);
    expect(schedule.confirm(held.holdId, { commitmentRef: "second" }))
      .toEqual({ ok: false, reason: "already_confirmed" });
  });

  it("replays the same hold and rejects every change to its content", () => {
    const input = request("a");
    const held = schedule.hold(input);
    expect(held.ok).toBe(true);
    expect(schedule.hold({ ...input })).toEqual(held);
    for (const change of [{ listingId: "B" }, { start: 1 }, { end: 20 }, { ttlMs: 2000 }]) {
      expect(schedule.hold({ ...input, ...change })).toEqual({ ok: false, reason: "operation_conflict" });
    }
    expect(schedule.isAvailable("B", 10, 20)).toEqual({ available: true });
  });

  it("exposes only availability and generic refusal fields", () => {
    const held = reserve("private-operation");
    const slot = book(held.holdId);
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    const refused = schedule.hold(request("b", "B"));
    expect(refused).toEqual({ ok: false, reason: "unavailable" });
    expect(Object.keys(refused)).toEqual(["ok", "reason"]);
    expect(JSON.stringify(refused)).not.toContain(slot.slotId);
  });

  it("shares outside worker commitments across every listing bound to that worker", () => {
    schedule.bindListing("worker-one", "W");
    schedule.bindListing("worker-two", "W");
    schedule.addExternalBusy("W", 0, 10, "private-calendar-ref");
    for (const listingId of ["worker-one", "worker-two"]) {
      expect(schedule.isAvailable(listingId, 0, 10)).toEqual({ available: false });
      expect(schedule.hold(request(listingId, listingId)))
        .toEqual({ ok: false, reason: "unavailable" });
    }
    expect(reserve("worker-touching", "worker-two", 10, 20).ok).toBe(true);
  });

  it("refuses moves during a live hold but allows them at expiry", () => {
    const held = reserve("a");
    expect(schedule.bindListing("A", "M")).toEqual({ ok: true });
    expect(schedule.bindListing("A", "E")).toEqual({ ok: false, reason: "listing_busy" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    now = held.expiresAt;
    expect(schedule.bindListing("A", "E")).toEqual({ ok: true });
    reserve("moved", "A");
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("refuses invalid windows without reserving capacity", () => {
    const windows = [
      [10, 10], [10, 0], [0.5, 10], [0, 10.5], [NaN, 10], [0, NaN],
      [-Infinity, 10], [0, Infinity], [Number.MIN_SAFE_INTEGER - 1, 10],
      [0, Number.MAX_SAFE_INTEGER + 1],
    ];
    for (const [index, [start, end]] of windows.entries()) {
      expect(schedule.hold(request(`invalid-window-${index}`, "A", start, end)))
        .toEqual({ ok: false, reason: "invalid_window" });
      expect(schedule.isAvailable("B", start, end)).toEqual({ available: false });
    }
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("refuses nonpositive, noninteger and unsafe TTLs", () => {
    for (const [index, ttlMs] of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].entries()) {
      expect(schedule.hold(request(`invalid-ttl-${index}`, "A", 0, 10, ttlMs)))
        .toEqual({ ok: false, reason: "invalid_ttl" });
    }
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("refuses a TTL whose expiry would exceed safe integer time", () => {
    now = Number.MAX_SAFE_INTEGER;
    expect(schedule.hold(request("overflow", "A", 0, 10, 1)))
      .toEqual({ ok: false, reason: "invalid_ttl" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("refuses unknown resource bindings without changing an existing binding", () => {
    expect(() => schedule.bindListing("A", "missing")).toThrow("unknown_resource");
    expect(() => schedule.bindListing("unbound", "missing")).toThrow("unknown_resource");
    reserve("a");
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    expect(schedule.isAvailable("unbound", 0, 10)).toEqual({ available: false });
  });

  it("refuses an unbound listing", () => {
    expect(schedule.hold(request("unbound", "missing"))).toEqual({ ok: false, reason: "unbound_listing" });
    expect(schedule.isAvailable("missing", 0, 10)).toEqual({ available: false });
  });

  it("cancels holds once and leaves capacity unchanged for unknown cancellations", () => {
    const held = reserve("a");
    expect(schedule.cancel("made-up-id")).toEqual({ ok: false, reason: "unknown" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    expect(schedule.cancel(held.holdId)).toEqual({ ok: true });
    const replacement = reserve("b", "B");
    expect(schedule.cancel(held.holdId)).toEqual({ ok: false, reason: "unknown" });
    expect(schedule.confirm(held.holdId, { commitmentRef: "cancelled" }))
      .toEqual({ ok: false, reason: "unknown_hold" });
    expect(schedule.isAvailable("A", 0, 10)).toEqual({ available: false });
    expect(schedule.cancel(replacement.holdId)).toEqual({ ok: true });
    expect(schedule.bindListing("A", "E")).toEqual({ ok: true });
  });

  it("keeps confirmation history after slot cancellation and cannot cancel a slot via its old hold id", () => {
    const held = reserve("a");
    const slot = book(held.holdId);
    expect(schedule.cancel(held.holdId)).toEqual({ ok: false, reason: "unknown" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    expect(schedule.cancel(slot.slotId)).toEqual({ ok: true });
    expect(schedule.cancel(slot.slotId)).toEqual({ ok: false, reason: "unknown" });
    expect(schedule.confirm(held.holdId, { commitmentRef: "again" }))
      .toEqual({ ok: false, reason: "already_confirmed" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("refuses moves while a confirmed slot exists, until it is cancelled", () => {
    const held = reserve("a");
    const slot = book(held.holdId);
    now = 10_000;
    expect(schedule.bindListing("A", "M")).toEqual({ ok: true });
    expect(schedule.bindListing("A", "E")).toEqual({ ok: false, reason: "listing_busy" });
    expect(schedule.cancel(slot.slotId)).toEqual({ ok: true });
    expect(schedule.bindListing("A", "E")).toEqual({ ok: true });
    reserve("moved", "A");
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });

  it("keeps different resources independent even when they share window times", () => {
    schedule.bindListing("worker", "W");
    schedule.bindListing("calendar", "E");
    reserve("machine");
    expect(reserve("worker", "worker").ok).toBe(true);
    expect(reserve("calendar", "calendar").ok).toBe(true);
  });

  it("preserves nonexpiring external calendar blocks and their half-open boundaries", () => {
    schedule.bindListing("calendar", "E");
    schedule.addExternalBusy("E", 0, 10, "private-calendar-ref");
    now = 1_000_000;
    expect(schedule.isAvailable("calendar", 0, 10)).toEqual({ available: false });
    expect(schedule.isAvailable("calendar", -10, 0)).toEqual({ available: true });
    expect(schedule.isAvailable("calendar", 10, 20)).toEqual({ available: true });
    expect(schedule.cancel("private-calendar-ref")).toEqual({ ok: false, reason: "unknown" });
    expect(schedule.isAvailable("calendar", 0, 10)).toEqual({ available: false });
  });

  it("validates outside blocks before changing capacity", () => {
    expect(() => schedule.addExternalBusy("missing", 0, 10, "ref")).toThrow("unknown_resource");
    for (const [start, end] of [[0, 0], [10, 0], [0.5, 10], [0, NaN], [0, Infinity]]) {
      expect(() => schedule.addExternalBusy("M", start, end, "ref")).toThrow("invalid_window");
    }
    expect(schedule.isAvailable("A", 0, 10)).toEqual({ available: true });
  });

  it.each(["hold", "slot", "external"])("refuses outside blocks that overlap an existing %s", (state) => {
    if (state === "external") {
      schedule.addExternalBusy("M", 0, 10, "first-ref");
    } else {
      const held = reserve("a");
      if (state === "slot") book(held.holdId);
    }
    expect(() => schedule.addExternalBusy("M", 5, 15, "conflicting-ref")).toThrow("unavailable");
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    expect(schedule.isAvailable("B", 10, 15)).toEqual({ available: true });
    if (state === "hold") {
      now = 1000;
      schedule.addExternalBusy("M", 5, 15, "after-expiry");
      expect(schedule.isAvailable("B", 5, 15)).toEqual({ available: false });
    }
  });

  it("does not reset capacity when a resource is registered again", () => {
    reserve("a");
    schedule.registerResource("M", "machine");
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
    expect(() => schedule.registerResource("M", "worker")).toThrow("resource_conflict");
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: false });
  });

  it.each(["expired", "cancelled", "confirmed"])("replays the original hold after it is %s", (state) => {
    const input = request("a");
    const held = reserve("a");
    if (state === "expired") now = held.expiresAt;
    if (state === "cancelled") expect(schedule.cancel(held.holdId)).toEqual({ ok: true });
    if (state === "confirmed") book(held.holdId);
    expect(schedule.hold(input)).toEqual(held);
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: state !== "confirmed" });
    if (state !== "confirmed") {
      schedule.bindListing("A", "E");
      expect(schedule.hold(input)).toEqual(held);
      expect(schedule.isAvailable("A", 0, 10)).toEqual({ available: true });
    }
  });

  it("replays an unavailable refusal after capacity is released", () => {
    const held = reserve("a");
    const input = request("b", "B");
    const refused = schedule.hold(input);
    expect(refused).toEqual({ ok: false, reason: "unavailable" });
    schedule.cancel(held.holdId);
    expect(schedule.hold(input)).toEqual(refused);
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
    expect(reserve("fresh", "B").ok).toBe(true);
  });

  it("replays an unbound refusal after the listing is bound", () => {
    const input = request("unbound", "new-listing");
    expect(schedule.hold(input)).toEqual({ ok: false, reason: "unbound_listing" });
    schedule.bindListing("new-listing", "M");
    expect(schedule.hold(input)).toEqual({ ok: false, reason: "unbound_listing" });
    expect(schedule.isAvailable("new-listing", 0, 10)).toEqual({ available: true });
  });

  it("snapshots operation input and protects cached results against caller mutation", () => {
    const input = request("a");
    const held = schedule.hold(input);
    expect(held.ok).toBe(true);
    if (!held.ok) throw new Error("Expected a successful hold");
    const replay = schedule.hold(input);
    input.end = 20;
    expect(schedule.hold(input)).toEqual({ ok: false, reason: "operation_conflict" });
    // Only returned objects are modified; neither mutation may affect the cache.
    held.holdId = "tampered";
    if (replay.ok) replay.expiresAt = 9999;
    const original = schedule.hold(request("a"));
    expect(original).toMatchObject({ ok: true, expiresAt: 1000 });
    if (!original.ok) throw new Error("Expected the original hold");
    expect(original.holdId).not.toBe("tampered");
    expect(schedule.isAvailable("B", 10, 20)).toEqual({ available: true });
  });

  it("distinguishes invalid operation content without NaN serialization collisions", () => {
    const input = request("invalid", "A", NaN, 10);
    expect(schedule.hold(input)).toEqual({ ok: false, reason: "invalid_window" });
    expect(schedule.hold({ ...input })).toEqual({ ok: false, reason: "invalid_window" });
    expect(schedule.hold({ ...input, start: Infinity })).toEqual({ ok: false, reason: "operation_conflict" });
    expect(schedule.hold({ ...input, start: 0 })).toEqual({ ok: false, reason: "operation_conflict" });
    expect(schedule.isAvailable("B", 0, 10)).toEqual({ available: true });
  });
});
