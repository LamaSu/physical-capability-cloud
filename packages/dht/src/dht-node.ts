/**
 * DHTNode — core distributed hash table node for capability discovery.
 *
 * Implements a gossip-based protocol over WebSocket:
 *
 *  1. **Announce**: node broadcasts a signed CapabilityAnnouncement to all
 *     connected peers. Peers store it locally and forward (with TTL decrement)
 *     to *their* peers, forming a flood-fill propagation wave.
 *
 *  2. **Query**: node checks its local AnnouncementRegistry first, then
 *     broadcasts the query to all peers. Responses flow back along the
 *     query path. A per-query timeout bounds the wait.
 *
 *  3. **Heartbeat**: announcements expire based on TTL. Nodes re-announce
 *     periodically to keep their entry alive.
 *
 * The DHT is intentionally simple — no Kademlia routing, no CRDTs, just
 * gossip. This keeps it lightweight enough to run on operator hardware.
 */

import type { CapabilityAnnouncement, PeerIdentity, PeerEndpoint } from "@pcc/spec";
import { AnnouncementRegistry, DEFAULT_MAX_TTL_SECONDS } from "./registry.js";
import { DHTTransport, type DHTMessage } from "./transport.js";
import type { CapabilityQuery } from "./query.js";
import { rankResults } from "./query.js";
import { loadBootstrapNodes } from "./bootstrap.js";
import { dhtTelemetry } from "./telemetry.js";
import { isWellFormedAnnouncement } from "./announcement.js";

/** The answer of an admission check: the principal the entry counts for, or a refusal. */
export type AnnouncementVerdict = { ok: true; owner: string } | { ok: false; reason: string };

/**
 * Decides whether an announcement that arrived from `peerId` may be stored and forwarded
 * (`via: "announce"`) or returned from a search (`via: "query_result"`). The host checks
 * the signature against the machine's registered key and who the peer is.
 */
export type AnnouncementAdmission = (
  peerId: string,
  announcement: CapabilityAnnouncement,
  via: "announce" | "query_result",
) => AnnouncementVerdict;

export interface DHTNodeOpts {
  identity: PeerIdentity;
  bootstrapNodes?: string[];
  /** Local WebSocket server port (0 = don't listen) */
  port?: number;
  /** Default gossip TTL (how many hops an announcement can travel) */
  defaultTTL?: number;
  /** Query timeout in ms (default 3000) */
  queryTimeoutMs?: number;
  /** Announcement TTL prune interval in ms */
  pruneIntervalMs?: number;
  /**
   * Admission check for announcements from peers. Without it every well-formed
   * announcement is stored, counted for the peer it came from.
   */
  admit?: AnnouncementAdmission;
  /** Longest time an announcement is kept, whatever TTL it names (default 3600 s). */
  maxTtlSeconds?: number;
  /** Most entries kept for one sender (default 100). */
  maxEntriesPerSender?: number;
  /** Most entries kept in all (default 10000). */
  maxEntries?: number;
}

export class DHTNode {
  readonly identity: PeerIdentity;
  private registry: AnnouncementRegistry;
  private transport: DHTTransport;
  private bootstrapNodes: string[];
  private port: number;
  private defaultTTL: number;
  private queryTimeoutMs: number;
  private pendingQueries = new Map<
    string,
    { resolve: (results: CapabilityAnnouncement[]) => void; results: CapabilityAnnouncement[]; timer: ReturnType<typeof setTimeout> }
  >();
  private started = false;
  /** Track which announcements we've already seen (prevent gossip loops) */
  private seenAnnouncements = new Set<string>();
  private admit: AnnouncementAdmission | undefined;
  private maxEntriesPerSender: number;
  private maxEntries: number;
  private maxTtlSeconds: number;

  constructor(opts: DHTNodeOpts) {
    this.identity = opts.identity;
    this.bootstrapNodes = opts.bootstrapNodes ?? loadBootstrapNodes();
    this.port = opts.port ?? 0;
    this.defaultTTL = opts.defaultTTL ?? 3;
    this.queryTimeoutMs = opts.queryTimeoutMs ?? 3000;
    this.admit = opts.admit;
    this.maxEntriesPerSender = opts.maxEntriesPerSender ?? 100;
    this.maxEntries = opts.maxEntries ?? 10_000;
    this.maxTtlSeconds = opts.maxTtlSeconds ?? DEFAULT_MAX_TTL_SECONDS;
    this.registry = new AnnouncementRegistry({
      pruneIntervalMs: opts.pruneIntervalMs,
      maxTtlSeconds: opts.maxTtlSeconds,
    });
    this.transport = new DHTTransport();

    // Wire transport events → internal handlers
    this.transport.onMessage((peerId, msg) => this.handleMessage(peerId, msg));
    this.transport.onPeerConnect((peerId) => this.handlePeerConnect(peerId));
  }

  /** Start the node: listen (if port > 0) and connect to bootstrap nodes */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.registry.startPruning();
    dhtTelemetry.nodeStarted();

    // Start local server
    if (this.port > 0) {
      await this.transport.listen(this.port);
    }

    // Connect to bootstrap nodes (best-effort, don't fail if unreachable)
    const connectPromises = this.bootstrapNodes.map((url) =>
      this.transport.connect(url).catch(() => {
        // Bootstrap node unreachable — not fatal
      }),
    );
    await Promise.allSettled(connectPromises);
  }

  /** Announce capabilities to the network */
  async announce(announcement: CapabilityAnnouncement): Promise<void> {
    if (!isWellFormedAnnouncement(announcement)) {
      throw new Error("announcement is not well formed");
    }
    // Store locally
    this.registry.store(announcement, 0);

    // Mark as seen (prevents re-gossip of our own announcement)
    const key = announcementKey(announcement);
    this.seenAnnouncements.add(key);

    // Broadcast to all peers
    this.transport.broadcast({
      type: "announce",
      announcement,
      ttl: this.defaultTTL,
    });
  }

  /**
   * Query the network for capabilities.
   *
   * Checks local registry first, then broadcasts to peers and collects
   * responses within the query timeout.
   */
  async query(filter: CapabilityQuery): Promise<CapabilityAnnouncement[]> {
    const queryStartMs = Date.now();
    const filterRecord = filter as Record<string, unknown>;
    dhtTelemetry.queryStarted(filterRecord);

    // Local results
    const localResults = this.registry.query(filter);

    // If we have no peers, just return local
    if (this.transport.peerCount === 0) {
      const ranked = rankResults(localResults, filter);
      dhtTelemetry.queryCompleted(ranked.length, Date.now() - queryStartMs);
      return ranked;
    }

    // Broadcast query and collect remote responses
    const queryId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let timedOut = false;
    const remoteResults = await new Promise<CapabilityAnnouncement[]>(
      (resolve) => {
        const timer = setTimeout(() => {
          const pending = this.pendingQueries.get(queryId);
          this.pendingQueries.delete(queryId);
          timedOut = true;
          resolve(pending?.results ?? []);
        }, this.queryTimeoutMs);

        // Unref so the timer doesn't block process exit
        if (timer && typeof timer === "object" && "unref" in timer) {
          timer.unref();
        }

        this.pendingQueries.set(queryId, { resolve, results: [], timer });

        this.transport.broadcast({ type: "query", id: queryId, filter });
      },
    );

    if (timedOut) {
      dhtTelemetry.queryTimeout(filterRecord);
    }

    // Merge local + remote, deduplicate by kernelDid
    const seen = new Set<string>();
    const merged: CapabilityAnnouncement[] = [];
    for (const a of [...localResults, ...remoteResults]) {
      if (!seen.has(a.kernelDid)) {
        seen.add(a.kernelDid);
        merged.push(a);
      }
    }

    const ranked = rankResults(merged, filter);
    if (!timedOut) {
      dhtTelemetry.queryCompleted(ranked.length, Date.now() - queryStartMs);
    }
    return ranked;
  }

  /** Get known peer identities (from connected transport peers) */
  getPeers(): PeerIdentity[] {
    // We don't have full PeerIdentity for transport-level peers, but we
    // can return a synthetic list based on connected peer IDs.
    return this.transport.getPeerIds().map((id) => ({
      did: `did:pcc:${id}`,
      publicKey: "",
      endpoints: [],
    }));
  }

  /** Get the internal announcement registry (for stats, gateway integration) */
  getRegistry(): AnnouncementRegistry {
    return this.registry;
  }

  /** Get the internal transport (for gateway integration) */
  getTransport(): DHTTransport {
    return this.transport;
  }

  /** Stop the node: disconnect peers, stop server, clear state */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    // Cancel pending queries
    for (const [, pending] of this.pendingQueries) {
      clearTimeout(pending.timer);
      pending.resolve(pending.results);
    }
    this.pendingQueries.clear();

    this.registry.stopPruning();
    await this.transport.close();
    this.seenAnnouncements.clear();
    dhtTelemetry.nodeStopped();
  }

  /**
   * Handle an externally provided WebSocket connection (e.g. from Fastify
   * websocket route). Used by the gateway to add incoming DHT peers.
   */
  handleConnection(ws: import("ws").WebSocket): string {
    return this.transport.addSocket(ws);
  }

  // ── Internal Protocol Handlers ──────────────────────────────────────

  private handleMessage(peerId: string, msg: DHTMessage): void {
    switch (msg.type) {
      case "announce":
        this.handleAnnounce(peerId, msg);
        break;
      case "query":
        this.handleQuery(peerId, msg);
        break;
      case "query_result":
        this.handleQueryResult({ ...msg, peerId });
        break;
      case "ping":
        this.transport.send(peerId, {
          type: "pong",
          nodeId: this.identity.did,
          capabilities: this.registry.size,
        });
        break;
      case "pong":
        // Could track peer liveness; currently no-op
        break;
      case "peer_list":
        // Could auto-connect to discovered peers; currently no-op
        break;
    }
  }

  private handleAnnounce(
    peerId: string,
    msg: Extract<DHTMessage, { type: "announce" }>,
  ): void {
    if (!isWellFormedAnnouncement(msg.announcement)) {
      dhtTelemetry.gossipDropped("malformed", "malformed");
      return;
    }
    if (!this.isLive(msg.announcement)) {
      dhtTelemetry.gossipDropped(msg.announcement.kernelDid, "expired");
      return;
    }
    const verdict: AnnouncementVerdict = this.admit
      ? safeAdmit(this.admit, peerId, msg.announcement, "announce")
      : { ok: true, owner: peerId };
    if (!verdict.ok) {
      dhtTelemetry.gossipDropped(msg.announcement.kernelDid, verdict.reason);
      return;
    }
    // Bounded store: entries per sender and in all; replacing one's own entry is always allowed.
    const existing = this.registry.get(msg.announcement.kernelDid);
    if (!existing || existing.owner !== verdict.owner) {
      if (this.registry.countByOwner(verdict.owner) >= this.maxEntriesPerSender) {
        dhtTelemetry.gossipDropped(msg.announcement.kernelDid, "sender_limit");
        return;
      }
      if (!existing && this.registry.size >= this.maxEntries) {
        this.registry.prune();
        if (this.registry.size >= this.maxEntries) {
          dhtTelemetry.gossipDropped(msg.announcement.kernelDid, "registry_full");
          return;
        }
      }
    }
    const hopTtl = Number.isInteger(msg.ttl) ? Math.max(1, Math.min(msg.ttl, this.defaultTTL)) : 1;
    const key = announcementKey(msg.announcement);

    // Dedup: skip if we've already seen this announcement
    if (this.seenAnnouncements.has(key)) {
      dhtTelemetry.gossipDropped(key, "already_seen");
      return;
    }
    this.seenAnnouncements.add(key);

    // Evict old seen keys to prevent unbounded growth
    if (this.seenAnnouncements.size > 10_000) {
      const it = this.seenAnnouncements.values();
      for (let i = 0; i < 5_000; i++) it.next();
      // Clear the oldest half (rough LRU)
      const keep = new Set<string>();
      for (const v of this.seenAnnouncements) {
        if (keep.size >= 5_000) break;
        keep.add(v);
      }
      // Actually, just drop the oldest half by keeping only last 5000
      this.seenAnnouncements.clear();
      for (const v of keep) this.seenAnnouncements.add(v);
    }

    // Store locally
    this.registry.store(msg.announcement, this.defaultTTL - hopTtl + 1, verdict.owner);

    // Forward to other peers if TTL > 1
    if (hopTtl > 1) {
      this.transport.broadcast(
        { type: "announce", announcement: msg.announcement, ttl: hopTtl - 1 },
        peerId, // exclude the sender
      );
      dhtTelemetry.gossipForwarded(key, hopTtl - 1);
    } else {
      dhtTelemetry.gossipDropped(key, "ttl_exhausted");
    }
  }

  private handleQuery(
    peerId: string,
    msg: Extract<DHTMessage, { type: "query" }>,
  ): void {
    const results = this.registry.query(msg.filter);
    this.transport.send(peerId, {
      type: "query_result",
      id: msg.id,
      results,
    });
  }

  private handleQueryResult(
    msg: Extract<DHTMessage, { type: "query_result" }> & { peerId?: string },
  ): void {
    const pending = this.pendingQueries.get(msg.id);
    if (!pending || !Array.isArray(msg.results)) return;
    for (const a of msg.results) {
      if (pending.results.length >= this.maxEntries) break;
      if (!isWellFormedAnnouncement(a) || !this.isLive(a)) continue;
      if (this.admit && !safeAdmit(this.admit, msg.peerId ?? "", a, "query_result").ok) continue;
      pending.results.push(a);
    }
  }

  /** True while the announcement's own time (its timestamp plus its bounded TTL) has not run out. */
  private isLive(a: CapabilityAnnouncement): boolean {
    const at = Date.parse(a.timestamp);
    const ttl = Math.min(Number(a.ttlSeconds), this.maxTtlSeconds);
    return Number.isFinite(at) && at + ttl * 1000 > Date.now();
  }

  private handlePeerConnect(peerId: string): void {
    // Share our announcement registry with the new peer
    const all = this.registry.getAll();
    for (const announcement of all) {
      this.transport.send(peerId, {
        type: "announce",
        announcement,
        ttl: 1, // don't re-gossip — just sync
      });
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────

/** An admission check that throws refuses. */
function safeAdmit(
  admit: AnnouncementAdmission,
  peerId: string,
  a: CapabilityAnnouncement,
  via: "announce" | "query_result",
): AnnouncementVerdict {
  try {
    return admit(peerId, a, via);
  } catch {
    return { ok: false, reason: "admission_failed" };
  }
}

/** Unique key for deduplication: kernelDid + timestamp */
function announcementKey(a: CapabilityAnnouncement): string {
  return `${a.kernelDid}:${a.timestamp}`;
}
