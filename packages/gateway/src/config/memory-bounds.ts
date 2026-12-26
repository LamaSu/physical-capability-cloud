/**
 * Bounds that keep in-memory stores from growing past the server's memory. Each has a default
 * and can be set by the operator. A setting that is present but not a whole number above zero
 * stops the start with an error that names it; it is never replaced by the default.
 */
import type { RelayBounds } from "@pcc/a2a";

export const MEMORY_BOUND_SETTINGS = {
  /** Megabytes all kept anomaly reports may hold together (their JSON length). Default 16. */
  anomalyStoreMb: { name: "PCC_ANOMALY_STORE_MB", fallback: 16 },
  /** Conversations the agent relay keeps; the oldest gives way to a new one. Default 10,000. */
  relayConversations: { name: "PCC_RELAY_MAX_CONVERSATIONS", fallback: 10_000 },
  /** Offline agents the agent relay queues messages for. Default 10,000. */
  relayQueuedAgents: { name: "PCC_RELAY_MAX_QUEUED_AGENTS", fallback: 10_000 },
  /** Megabytes all messages the agent relay keeps may hold together. Default 64. */
  relayHeldMb: { name: "PCC_RELAY_MAX_HELD_MB", fallback: 64 },
  /** Classic feedback reports from all callers together per window (routes/feedback.ts). Default 600. */
  feedbackGlobalRateMax: { name: "PCC_FEEDBACK_GLOBAL_RATE_MAX", fallback: 600 },
  /** Registry snapshot files kept (services/registry-snapshot-store.ts). No default: unset, no file is deleted. */
  registrySnapshotKeep: { name: "PCC_REGISTRY_SNAPSHOT_KEEP", fallback: null },
  /** Days the write audit keeps its rows (services/write-audit-hook.ts). No default: unset, no row is deleted. */
  writeAuditMaxAgeDays: { name: "PCC_WRITE_AUDIT_MAX_AGE_DAYS", fallback: null },
} as const;

type BoundKey = keyof typeof MEMORY_BOUND_SETTINGS;
type BoundValue<K extends BoundKey> = (typeof MEMORY_BOUND_SETTINGS)[K]["fallback"] extends null ? number | null : number;

export class MemoryBoundSettingInvalid extends Error {
  constructor(readonly setting: string) {
    super(`${setting} must be a whole number above zero, or not set (then its default applies).`);
    this.name = "MemoryBoundSettingInvalid";
  }
}

/** The value of one bound: its setting when present, its default when the setting is absent. */
export function memoryBound<K extends BoundKey>(key: K, env: NodeJS.ProcessEnv = process.env): BoundValue<K> {
  const { name, fallback } = MEMORY_BOUND_SETTINGS[key];
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback as BoundValue<K>;
  if (!/^\d+$/.test(raw.trim())) throw new MemoryBoundSettingInvalid(name);
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) throw new MemoryBoundSettingInvalid(name);
  return value;
}

/**
 * Reads every setting above once, at the start (server.ts): a value that is not a whole number above zero stops the
 * start with an error that names the setting, before any route answers.
 */
export function checkMemoryBoundSettings(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(MEMORY_BOUND_SETTINGS) as BoundKey[]) memoryBound(key, env);
}

/** The anomaly store's byte bound. */
export function anomalyStoreBytes(env: NodeJS.ProcessEnv = process.env): number {
  return memoryBound("anomalyStoreMb", env) * 1024 * 1024;
}

/** The agent relay's bounds. */
export function relayBoundsFromSettings(env: NodeJS.ProcessEnv = process.env): RelayBounds {
  return {
    maxConversations: memoryBound("relayConversations", env),
    maxQueuedAgents: memoryBound("relayQueuedAgents", env),
    maxHeldBytes: memoryBound("relayHeldMb", env) * 1024 * 1024,
  };
}
