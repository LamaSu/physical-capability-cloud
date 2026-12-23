/** Offline provenance diagnostics over manifests the caller already holds. */
import {
  computeKitDigest,
  normalizeKitManifest,
  validateKitCompleteness,
  type CapabilityKitManifestV1,
  type SHA256,
} from "@pcc/spec";

export interface KitProvenanceLimits {
  /** Kits per root chain, including the root. Defaults to 16. */
  maxDepth?: number;
  /** Unique kits across all chains. Defaults to 64. */
  maxKits?: number;
}

/** Local input envelope; manifests are validated by @pcc/spec. */
export interface CheckKitProvenanceInput {
  roots: unknown[];
  known: Record<string, unknown>;
  authors?: Record<string, string>;
  limits?: KitProvenanceLimits;
}

export type KitProvenanceCode =
  | "invalid-manifest"
  | "digest-mismatch"
  | "unresolved-parent"
  | "parent-cycle"
  | "conflicting-base"
  | "missing-license"
  | "missing-evidence-recipe"
  | "kit-incomplete"
  | "unknown-author"
  | "walk-limit";

export interface KitProvenanceKit {
  digest: SHA256;
  name: string;
  version: string;
  parentKitDigest: CapabilityKitManifestV1["parentKitDigest"];
}

export interface KitProvenanceGap {
  code: KitProvenanceCode;
  /** Null when an invalid root has no validated identity. */
  digest: string | null;
  blocking: boolean;
  /** Fixed diagnostic text, never an input value or an exception message. */
  detail: string;
  nextAction: string;
}

export interface KitProvenanceReport {
  ok: boolean;
  kits: KitProvenanceKit[];
  gaps: KitProvenanceGap[];
  truncated: boolean;
}

type OwnValue =
  | { status: "present"; value: unknown }
  | { status: "absent" }
  | { status: "unreadable" };

// Descriptors avoid invoking envelope, dictionary or array accessors. Proxy
// traps can still throw, so every inspection of an untrusted object is guarded.
function ownValue(value: unknown, key: string): OwnValue {
  try {
    if (value === null || typeof value !== "object") return { status: "absent" };
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return { status: "absent" };
    return "value" in descriptor
      ? { status: "present", value: descriptor.value }
      : { status: "unreadable" };
  } catch {
    return { status: "unreadable" };
  }
}

function isRecord(value: unknown): boolean {
  try {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

function field(value: unknown, key: string): unknown {
  const entry = ownValue(value, key);
  return entry.status === "present" ? entry.value : undefined;
}

function limit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.max(1, Math.min(256, value))
    : fallback;
}

interface ParsedKit {
  digest: SHA256;
  manifest: CapabilityKitManifestV1;
}

async function parseKit(value: unknown): Promise<ParsedKit | undefined> {
  try {
    const manifest = normalizeKitManifest(value);
    return { digest: await computeKitDigest(manifest), manifest };
  } catch {
    return undefined;
  }
}

function incompleteDetail(missing: string): string {
  switch (missing) {
    case "role:tests": return "The kit is incomplete: role:tests is missing.";
    case "role:install-recipe": return "The kit is incomplete: role:install-recipe is missing.";
    case "implementation": return "The kit is incomplete: an implementation is missing.";
    case "distinct-artifacts": return "The kit is incomplete: required roles share artifact bytes.";
    default: return "The kit has an additional structural completeness gap.";
  }
}

/**
 * Walk roots and their held parents without fetching, publishing or calling a
 * model. Completeness is structural; this does not verify artifact bytes or an
 * author's identity. Each unique admitted kit appears once, in visit order.
 */
export async function checkKitProvenance(input: CheckKitProvenanceInput): Promise<KitProvenanceReport> {
  const kits: KitProvenanceKit[] = [];
  const orderedGaps: Array<{ gap: KitProvenanceGap; order: number }> = [];
  const orders = new Map<string, number>();
  const gapKeys = new Set<string>();
  let nextOrder = 0;
  let truncated = false;

  function orderFor(digest: string | null): number {
    if (digest === null) return nextOrder++;
    let order = orders.get(digest);
    if (order === undefined) {
      order = nextOrder++;
      orders.set(digest, order);
    }
    return order;
  }

  function addGap(gap: KitProvenanceGap): void {
    // Shared missing ancestors and repeated roots produce one gap per cause.
    // Invalid roots lack an identity and must each retain their own gap.
    const key = JSON.stringify([gap.digest, gap.code, gap.detail]);
    if (gap.digest !== null && gapKeys.has(key)) return;
    gapKeys.add(key);
    orderedGaps.push({ gap, order: orderFor(gap.digest) });
  }

  function invalid(digest: string | null): void {
    addGap({ code: "invalid-manifest", digest, blocking: true,
      detail: "The kit manifest could not be validated.",
      nextAction: "Supply a manifest accepted by normalizeKitManifest." });
  }

  function walkLimit(digest: string): void {
    truncated = true;
    addGap({ code: "walk-limit", digest, blocking: true,
      detail: "The provenance walk reached a configured limit.",
      nextAction: "Increase the walk limits and check the held manifests again." });
  }

  const envelope = isRecord(input) ? input : undefined;
  const roots = field(envelope, "roots");
  const known = field(envelope, "known");
  const authors = field(envelope, "authors");
  const limits = field(envelope, "limits");
  const maxDepth = limit(field(limits, "maxDepth"), 16);
  const maxKits = limit(field(limits, "maxKits"), 64);
  const visited = new Map<string, ParsedKit>();
  const held = new Map<string, ParsedKit | undefined>();
  const checkedRoots: Array<{ digest: SHA256; name: string; base: SHA256 | undefined }> = [];

  async function parent(digest: string): Promise<ParsedKit | undefined> {
    if (held.has(digest)) return held.get(digest);
    const entry = isRecord(known) ? ownValue(known, digest) : { status: "absent" as const };
    let parsed: ParsedKit | undefined;
    if (entry.status === "absent") {
      addGap({ code: "unresolved-parent", digest, blocking: true,
        detail: "A parent manifest is absent from the held kits.",
        nextAction: `Supply the parent manifest in known under ${digest}.` });
    } else if (entry.status === "unreadable" || !(parsed = await parseKit(entry.value))) {
      invalid(digest);
    } else if (parsed.digest !== digest) {
      addGap({ code: "digest-mismatch", digest, blocking: true,
        detail: "The held manifest does not match its digest key.",
        nextAction: "Supply a manifest whose computed digest matches its key in known." });
      parsed = undefined;
    }
    held.set(digest, parsed);
    return parsed;
  }

  function visit(parsed: ParsedKit): void {
    const { digest, manifest } = parsed;
    if (visited.has(digest)) return;
    orderFor(digest);
    visited.set(digest, parsed);
    kits.push({ digest, name: manifest.name, version: manifest.version,
      parentKitDigest: manifest.parentKitDigest });
    for (const missing of validateKitCompleteness(manifest).missing) {
      if (missing === "license") {
        addGap({ code: "missing-license", digest, blocking: true,
          detail: "The kit has no allowed license expression or rights-terms hash.",
          nextAction: "Add an allowed SPDX expression or a rights-terms hash." });
      } else if (missing === "role:provenance-recipe") {
        addGap({ code: "missing-evidence-recipe", digest, blocking: true,
          detail: "The kit is missing its provenance-recipe artifact.",
          nextAction: "Add a provenance-recipe artifact describing the required evidence." });
      } else {
        addGap({ code: "kit-incomplete", digest, blocking: false,
          detail: incompleteDetail(missing),
          nextAction: "Supply the missing or distinct artifacts required for kit completeness." });
      }
    }
    const author = isRecord(authors) ? ownValue(authors, digest) : undefined;
    if (author?.status !== "present" || typeof author.value !== "string") {
      addGap({ code: "unknown-author", digest, blocking: false,
        detail: "No author entry was supplied for the kit.",
        nextAction: "Supply an author entry for this digest in authors." });
    }
  }

  // Inspect the array without trusting its iterator or invoking index getters.
  let rootCount: number | undefined;
  try {
    if (Array.isArray(roots)) {
      const length = field(roots, "length");
      if (typeof length === "number" && Number.isInteger(length) && length >= 0) rootCount = length;
    }
  } catch { /* A revoked proxy is an invalid roots array. */ }
  if (rootCount === undefined) invalid(null);
  for (let index = 0; index < (rootCount ?? 0); index++) {
    const entry = ownValue(roots, String(index));
    const root = entry.status === "present" ? await parseKit(entry.value) : undefined;
    if (!root) {
      invalid(null);
      continue;
    }
    const chain = new Set<string>();
    let current: ParsedKit | undefined = root;
    let base: SHA256 | undefined;
    let depth = 0;
    while (current) {
      const { digest, manifest } = current;
      if (!visited.has(digest) && visited.size >= maxKits) {
        walkLimit(digest);
        break;
      }
      visit(current);
      chain.add(digest);
      depth++;
      const parentDigest = manifest.parentKitDigest;
      if (parentDigest === null) {
        base = digest;
        break;
      }
      // Check the current chain before consulting the global visit cache or
      // known: a self-parent is a cycle even without a held parent manifest.
      if (chain.has(parentDigest)) {
        addGap({ code: "parent-cycle", digest: parentDigest, blocking: true,
          detail: "The parent chain repeats a kit digest.",
          nextAction: "Supply a corrected parent chain that ends at a null parent." });
        break;
      }
      if (depth >= maxDepth) {
        walkLimit(digest);
        break;
      }
      if (!visited.has(parentDigest) && visited.size >= maxKits) {
        walkLimit(digest);
        break;
      }
      current = await parent(parentDigest);
    }
    checkedRoots.push({ digest: root.digest, name: root.manifest.name, base });
  }

  const basesByName = new Map<string, Set<SHA256>>();
  for (const root of checkedRoots) {
    if (root.base === undefined) continue;
    let bases = basesByName.get(root.name);
    if (!bases) basesByName.set(root.name, bases = new Set());
    bases.add(root.base);
  }
  for (const root of checkedRoots) {
    if (root.base !== undefined && (basesByName.get(root.name)?.size ?? 0) > 1) {
      addGap({ code: "conflicting-base", digest: root.digest, blocking: true,
        detail: "Roots with the same name end at different base kit digests.",
        nextAction: "Choose roots with a shared base or give distinct kit families different names." });
    }
  }

  orderedGaps.sort((a, b) => a.order - b.order
    || (a.gap.code < b.gap.code ? -1 : a.gap.code > b.gap.code ? 1 : 0));
  const gaps = orderedGaps.map(({ gap }) => gap);
  return { ok: !gaps.some(gap => gap.blocking), kits, gaps, truncated };
}
