/**
 * Kernel Populator — transforms raw ShopKernel DB rows into KernelDTOs and KernelHealthSnapshots.
 *
 * Handles enrichment: capabilityCount, capabilityTypes, isStale, activeJobCount, devices.
 * Encapsulates the 5-minute staleness detection logic so it never leaks into routes.
 * Applies reputation decay (exponential half-life) and cold-start tier gating at read time.
 */

import type { RegisteredSigner } from "@pcc/spec";
import type {
  KernelDTO,
  KernelHealthSnapshot,
  DeviceStatusDTO,
  JobDTO,
  PopulationContext,
} from "../types.js";
import { getReputationService } from "../../services/reputation-service.js";
import { isKernelStale } from "./staleness.js";
import { normalizeAssuranceTier } from "./job.populator.js";
import { locationVisibilityOf, publicLocation, publicPhysicalAddress } from "./public-location.js";

/**
 * The operator a kernel shows: its recorded operator when that is a wallet address, otherwise
 * null. A kernel registered with a key that names an e-mail address records the e-mail as its
 * operator; that address is never served.
 */
export function publicOperatorAddress(operatorAddress: unknown): string | null {
  return typeof operatorAddress === "string" && /^0x[0-9a-fA-F]{40}$/.test(operatorAddress.trim())
    ? operatorAddress.trim()
    : null;
}

/**
 * Raw kernel DB row — matches what KernelRepository.findById/findAll returns.
 * The spec's ShopKernel type has `capabilities: Capability[]` as a required field
 * that is only populated in-memory (never from the DB). We use this local type
 * to avoid casting issues throughout the populator layer.
 */
export interface RawKernel {
  id: string;
  name: string;
  operatorAddress: string;
  /**
   * The stored `location` JSON: the exact point, plus `visibility: "exact"` when the operator
   * opted in. Read only through public-location.ts, which projects it for every read (N68).
   */
  location: unknown;
  physicalAddress: string;
  maxAssuranceTier: number;
  publicKey: string;
  /** Proven secp256k1 signing address (checksummed 0x…); null when unproven. */
  signingAddress?: string | null;
  /** Option C — proven signing-key algorithm tag ("secp256k1" | "ed25519"); null when unproven. */
  signingKeyAlgorithm?: string | null;
  /** Option C — proven Ed25519 signing public key ("0x"+64hex); null for secp256k1/unproven. */
  signingKeyPublicKey?: string | null;
  reputation: number;
  totalJobsCompleted: number;
  /** ISO timestamp of last reputation write; used for decay computation. Null for legacy rows. */
  reputationUpdatedAt?: string | null;
  status: string;
  registeredAt: string;
  lastHeartbeat: string;
  version: string;
  did?: string;
  [key: string]: unknown;
}

/** Raw capability row (subset we care about for populating kernels) */
interface RawCapability {
  id: string;
  type: string;
  kernelId: string;
  [key: string]: unknown;
}

/** Raw device row returned by KernelRepository.findDevicesByKernel */
interface RawDevice {
  id: string;
  type: string;
  model?: string | null;
  status?: string | null;
  healthStatus?: string | null;
  adapterType?: string | null;
  adapterConfig?: string | null;
  capabilities?: string[] | null;
  contributesToCapabilities?: string[] | null;
  lastHealthCheck?: number | null;
  [key: string]: unknown;
}

/** Raw job row (minimal subset for recent-jobs list) */
interface RawJob {
  id: string;
  capabilityId: string;
  kernelId: string;
  status: string;
  progress: number;
  startedAt: string | null;
  completedAt: string | null;
  /** Real assurance tier from the jobs row; null/undefined = legacy row (tier 0). */
  assuranceTier?: number | null;
}

/**
 * Populate a single ShopKernel into a KernelDTO.
 * Capability types and counts use the visible rows; allCapabilities, when
 * supplied, preserves the kernel's listing grace independently of visibility.
 */
export function populateKernelDTO(
  model: RawKernel,
  capabilities: RawCapability[],
  ctx: PopulationContext,
  activeJobCount?: number,
  allCapabilities: RawCapability[] = capabilities,
): KernelDTO {
  const capabilityTypes = capabilities.map((c) => c.type);
  const capabilityCount = capabilities.length;

  // A kernel with an active listing (≥1 capability) is open for business and
  // gets a keepalive grace, so low-traffic operators stay available without
  // periodic heartbeats. Kernels with no listing keep the bare 5-min threshold.
  const isStale = isKernelStale(model.status, model.lastHeartbeat, allCapabilities.length > 0);

  const reputationService = getReputationService();
  const totalJobsCompleted = model.totalJobsCompleted ?? 0;

  // Reputation: use pre-loaded cache (already decay-adjusted) when available,
  // otherwise compute decay on the fly from the raw model fields.
  const reputation = ctx.includeReputation
    ? (ctx.reputationCache?.get(model.id) ??
        reputationService.computeEffectiveReputation(
          model.reputation,
          model.reputationUpdatedAt ?? null,
          totalJobsCompleted,
        ))
    : model.reputation;

  // Cold-start tier gate: cap maxAssuranceTier to what the operator has earned.
  // Only applies when ctx.applyColdStartGate is true (opt-in per call site).
  const effectiveReputation = ctx.applyColdStartGate
    ? reputationService.computeEffectiveReputation(
        model.reputation,
        model.reputationUpdatedAt ?? null,
        totalJobsCompleted,
      )
    : reputation;

  const maxAssuranceTier: KernelDTO["maxAssuranceTier"] = ctx.applyColdStartGate
    ? (Math.min(
        model.maxAssuranceTier ?? 2,
        reputationService.getMaxAllowedTier(effectiveReputation, totalJobsCompleted),
      ) as KernelDTO["maxAssuranceTier"])
    : ((model.maxAssuranceTier ?? 2) as KernelDTO["maxAssuranceTier"]);

  // Option C — the algorithm-tagged registered signing key. ed25519 kernels
  // carry the raw pubkey; secp256k1 kernels (incl. legacy #230 rows that have
  // only signingAddress) carry the EVM address; unproven kernels serve null.
  // This is the field the oracle #52 verifier reads to authenticate each
  // machine-log entry's signature before releasing escrow.
  let signingKey: RegisteredSigner | null = null;
  if (model.signingKeyAlgorithm === "ed25519" && model.signingKeyPublicKey) {
    signingKey = { algorithm: "ed25519", publicKey: model.signingKeyPublicKey };
  } else if (model.signingAddress) {
    signingKey = { algorithm: "secp256k1", address: model.signingAddress };
  }

  // N68: coarse by default; exact coordinates and the street address only when the operator
  // opted in; {0,0} or an invalid point reads as no location.
  const visibility = locationVisibilityOf(model.location);
  const place = publicLocation(model.location, visibility);

  return {
    id: model.id,
    name: model.name,
    operatorAddress: publicOperatorAddress(model.operatorAddress),
    location: place.location,
    locationPrecision: place.locationPrecision,
    locationCell: place.locationCell,
    physicalAddress: publicPhysicalAddress(model.physicalAddress, visibility),
    maxAssuranceTier,
    status: model.status as KernelDTO["status"],
    lastHeartbeat: model.lastHeartbeat ?? new Date().toISOString(),
    version: model.version ?? "0.1.0",
    // Proven signing identity (null when the kernel registered without a valid
    // proof-of-possession). secp256k1 compat alias for the oracle's #230 reader;
    // null for ed25519 kernels. Flows to GET /api/kernels/:id and GET /api/kernels.
    signingAddress: (model.signingAddress as string | null | undefined) ?? null,
    // Option C — the algorithm-tagged signing key (ed25519 pubkey OR secp256k1
    // address OR null). What the oracle #52 verifier reads to authenticate
    // machine-log signatures for settlement.
    signingKey,
    // Enrichment
    capabilityCount,
    capabilityTypes,
    /** Backward-compat alias for capabilityTypes (dashboard + tests use kernel.capabilities) */
    capabilities: capabilityTypes,
    reputation,
    totalJobsCompleted,
    isStale,
    activeJobCount: activeJobCount ?? 0,
  };
}

/**
 * Populate a ShopKernel into a full KernelHealthSnapshot with devices and recent jobs.
 */
export function populateKernelHealthSnapshot(
  model: RawKernel,
  capabilities: RawCapability[],
  rawDevices: RawDevice[],
  recentJobs: RawJob[],
  ctx: PopulationContext,
  activeJobCount?: number,
  allCapabilities: RawCapability[] = capabilities,
): KernelHealthSnapshot {
  const base = populateKernelDTO(model, capabilities, ctx, activeJobCount, allCapabilities);
  const devices = rawDevices.map(populateDeviceStatusDTO);
  const jobDTOs = recentJobs.map((job) => populateJobDTO(job, model));

  return {
    ...base,
    devices,
    recentJobs: jobDTOs,
    uptimePercent: computeUptimePercent(model),
  };
}

/**
 * Batch-populate a list of kernels from pre-loaded capability map.
 * Prevents N+1: capability map is (kernelId → RawCapability[]).
 */
export function populateKernelList(
  models: RawKernel[],
  capabilityMap: Map<string, RawCapability[]>,
  ctx: PopulationContext,
  activeJobCountMap?: Map<string, number>,
  allCapabilityMap?: Map<string, RawCapability[]>,
): KernelDTO[] {
  return models.map((model) =>
    populateKernelDTO(
      model,
      capabilityMap.get(model.id) ?? [],
      ctx,
      activeJobCountMap?.get(model.id),
      allCapabilityMap?.get(model.id),
    ),
  );
}

/**
 * A stored device row as its registration answers it: its columns picked by name (an allow-list, so a
 * column added later is not answered until someone decides it should be), never the settings, and
 * whether settings are stored. The settings stay in the store for the machine's runner, not even
 * echoed to the caller who sent them.
 */
export function deviceRowWithoutSettings(row: Record<string, unknown>) {
  const pick = (k: string) => (row[k] === undefined ? null : row[k]);
  const settings = row.adapterConfig;
  return {
    id: row.id, kernelId: row.kernelId, type: row.type, model: row.model, firmware: pick("firmware"),
    status: pick("status"), healthStatus: pick("healthStatus"), adapterType: pick("adapterType"),
    capabilities: pick("capabilities"), contributesToCapabilities: pick("contributesToCapabilities"),
    lastUpdated: pick("lastUpdated"), lastHealthCheck: pick("lastHealthCheck"), emits: pick("emits"),
    adapterConfigStored: typeof settings === "string" ? settings.length > 0 : settings != null,
  };
}

/**
 * A device's error text (a health check's details) without its settings: credentials inside an
 * address become "***", and so does every stored settings value of four or more characters.
 */
export function withoutDeviceSettings(text: string | null | undefined, adapterConfig: unknown): string | null {
  if (text === null || text === undefined) return null;
  let out = String(text).replace(/:\/\/[^/@\s]+@/g, "://***@");
  const values: string[] = [];
  const collect = (v: unknown): void => {
    if (typeof v === "string") { if (v.length >= 4) values.push(v); }
    else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") Object.values(v).forEach(collect);
  };
  try { collect(typeof adapterConfig === "string" ? JSON.parse(adapterConfig) : adapterConfig); } catch { /* unreadable settings: only the address rule applies */ }
  for (const v of values.sort((a, b) => b.length - a.length)) out = out.split(v).join("***");
  return out;
}

// ── Private helpers ────────────────────────────────────────────────────────

/** A device as every reader sees it: never its settings (adapterConfig), which hold addresses and keys. */
export function populateDeviceStatusDTO(raw: RawDevice): DeviceStatusDTO {
  return {
    id: raw.id,
    type: raw.type,
    model: raw.model ?? undefined,
    status: ((raw.status ?? "offline") as DeviceStatusDTO["status"]),
    healthStatus: ((raw.healthStatus ?? "unknown") as DeviceStatusDTO["healthStatus"]),
    adapterType: raw.adapterType ?? undefined,
    capabilities: (raw.capabilities ?? raw.contributesToCapabilities ?? []) as string[],
  };
}

function populateJobDTO(job: RawJob, kernel: RawKernel): JobDTO {
  return {
    id: job.id,
    capabilityId: job.capabilityId,
    kernelId: kernel.id,
    status: job.status as JobDTO["status"],
    progress: job.progress ?? undefined,
    assuranceTier: normalizeAssuranceTier(job.assuranceTier),
    createdAt: job.startedAt ?? new Date().toISOString(),
    updatedAt: job.completedAt ?? undefined,
    kernelName: kernel.name,
    capabilityType: undefined,
    evidenceCount: 0,
    escrowStatus: undefined,
    estimatedCompletion: undefined,
  };
}

function computeUptimePercent(kernel: RawKernel): number | undefined {
  if (kernel.status === "online") return 100;
  if (kernel.status === "offline") return 0;
  if (kernel.status === "maintenance") return 50;
  return undefined;
}
