import { describe, expect, it } from "vitest";
import { DHTNode } from "../dht-node.js";
import { AnnouncementRegistry } from "../registry.js";
import { isWellFormedAnnouncement } from "../announcement.js";

const good = (kernelId: string, over: Record<string, unknown> = {}) => ({
  kernelDid: `did:pcc:${kernelId}`, kernelId, capabilities: [{ type: "fdm_print" }], endpoints: [],
  ttlSeconds: 300, timestamp: new Date().toISOString(), signature: "TEST_sig", ...over,
});

function node(opts: Record<string, unknown> = {}) {
  return new DHTNode({ identity: { did: "did:pcc:TEST_node", publicKey: "", endpoints: [] }, bootstrapNodes: [], ...opts });
}
const deliver = (n: DHTNode, peerId: string, announcement: unknown, ttl = 1) =>
  (n as unknown as { handleMessage(p: string, m: unknown): void }).handleMessage(peerId, { type: "announce", announcement, ttl });

describe("announcements of the wrong form, the TTL and the entry limits", () => {
  it("refuses an entry of the wrong form when it comes", () => {
    const n = node();
    for (const bad of [
      { ...good("TEST_a"), capabilities: [{ type: 1 }] },
      { ...good("TEST_b"), capabilities: "fdm_print" },
      { ...good("TEST_c"), ttlSeconds: "forever" },
      { ...good("TEST_d"), ttlSeconds: -5 },
      { kernelDid: "did:pcc:TEST_e" },
      null,
    ]) deliver(n, "TEST_peer", bad);
    expect(n.getRegistry().size).toBe(0);
    expect(isWellFormedAnnouncement(good("TEST_ok"))).toBe(true);
  });

  it("a malformed entry already in a registry never breaks a search", () => {
    const reg = new AnnouncementRegistry();
    reg.store({ ...good("TEST_bad"), capabilities: [{ type: 1 }] } as never);
    reg.store({ ...good("TEST_bad2"), capabilities: null } as never);
    reg.store(good("TEST_fine") as never);
    expect(reg.query({ type: "fdm_print", materials: ["PLA"], maxPrice: 1 })).toEqual([]);
    expect(reg.query({ type: "fdm_print" }).map((a) => a.kernelId)).toEqual(["TEST_fine"]);
  });

  it("keeps an entry no longer than the bound, whatever TTL it names", () => {
    const n = node({ maxTtlSeconds: 60 });
    deliver(n, "TEST_peer", good("TEST_long", { ttlSeconds: 1e12 }));
    const stored = n.getRegistry().get("did:pcc:TEST_long")!;
    expect(stored.expiresAt - stored.receivedAt).toBe(60_000);
    expect(stored.announcement.ttlSeconds).toBe(1e12);
  });

  it("bounds the entries per sender and in all, and a gossip hop count by the node's own", () => {
    const n = node({ maxEntriesPerSender: 2, maxEntries: 3, defaultTTL: 2 });
    for (const k of ["TEST_1", "TEST_2", "TEST_3"]) deliver(n, "TEST_peer_a", good(k));
    expect(n.getRegistry().countByOwner("TEST_peer_a")).toBe(2);
    deliver(n, "TEST_peer_a", good("TEST_1", { timestamp: "2026-01-01T00:00:00.000Z" }));
    expect(n.getRegistry().countByOwner("TEST_peer_a")).toBe(2);
    for (const k of ["TEST_4", "TEST_5"]) deliver(n, "TEST_peer_b", good(k), 1e9);
    expect(n.getRegistry().size).toBe(3);
    expect(n.getRegistry().get("did:pcc:TEST_4")!.hops).toBe(1);
  });

  it("an admission check decides, and one that throws refuses", () => {
    const refused = node({ admit: () => ({ ok: false, reason: "TEST" }) });
    deliver(refused, "TEST_peer", good("TEST_x"));
    expect(refused.getRegistry().size).toBe(0);
    const throwing = node({ admit: () => { throw new Error("TEST"); } });
    deliver(throwing, "TEST_peer", good("TEST_y"));
    expect(throwing.getRegistry().size).toBe(0);
  });

  it("an announcement whose time has run out is neither stored nor taken from a search answer", () => {
    const n = node({ maxTtlSeconds: 600, maxEntries: 3 });
    const old = new Date(Date.now() - 3_600_000).toISOString();
    deliver(n, "TEST_peer", good("TEST_old", { timestamp: old, ttlSeconds: 1e9 }));
    expect(n.getRegistry().size).toBe(0);
    const pending = { resolve: () => {}, results: [] as unknown[], timer: undefined };
    (n as unknown as { pendingQueries: Map<string, unknown> }).pendingQueries.set("TEST_q", pending);
    const answer = (results: unknown[]) =>
      (n as unknown as { handleMessage(p: string, m: unknown): void }).handleMessage("TEST_peer", { type: "query_result", id: "TEST_q", results });
    answer([good("TEST_old", { timestamp: old }), good("TEST_fresh")]);
    expect(pending.results.map((a) => (a as { kernelId: string }).kernelId)).toEqual(["TEST_fresh"]);
    // One answer holds no more entries than the node keeps in all.
    answer(["TEST_1", "TEST_2", "TEST_3", "TEST_4", "TEST_5"].map((k) => good(k)));
    expect(pending.results).toHaveLength(3);
  });
});
