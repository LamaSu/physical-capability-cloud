import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeKitDigest,
  normalizeKitManifest,
  type CapabilityKitManifestV1,
} from "@pcc/spec";
import { contextFile } from "../index.js";
import type { CheckKitProvenanceInput } from "../kit-provenance.js";

function readKit(file = "kit-passes.json"): CapabilityKitManifestV1 {
  return normalizeKitManifest(JSON.parse(contextFile(`context/native-files/${file}`).text));
}

function kit(changes: Partial<CapabilityKitManifestV1> = {}): CapabilityKitManifestV1 {
  return normalizeKitManifest({ ...readKit(), ...changes });
}

async function chain(length: number) {
  const kits: CapabilityKitManifestV1[] = [];
  const digests: string[] = [];
  const known: Record<string, unknown> = {};
  for (let index = 0; index < length; index++) {
    const manifest = kit({ version: `1.0.${index}`, parentKitDigest: kits.length ? digests[index - 1] : null });
    const digest = await computeKitDigest(manifest);
    kits.push(manifest);
    digests.push(digest);
    known[digest] = manifest;
  }
  return { root: kits[length - 1]!, kits, digests, known };
}

async function checkProvenance(input: CheckKitProvenanceInput) {
  const { checkKitProvenance } = await import("../kit-provenance.js");
  const report = await checkKitProvenance(input);
  expect(JSON.parse(JSON.stringify(report))).toStrictEqual(report);
  for (const gap of report.gaps) {
    expect(gap.detail.trim().length).toBeGreaterThan(0);
    expect(gap.nextAction.trim().length).toBeGreaterThan(0);
    expect(typeof gap.blocking).toBe("boolean");
  }
  return report;
}

// Block named and default function exports, including network constructors.
function offlineModule(original: Record<string, unknown>, attempt: () => never) {
  const blockedAgent = new Proxy({}, { get: () => attempt });
  const blocked = Object.fromEntries(Object.entries(original)
    .filter(([name]) => name !== "default")
    .map(([name, value]) => [name,
      typeof value === "function" ? attempt : name === "globalAgent" ? blockedAgent : value,
    ]));
  return { ...blocked, default: blocked };
}

describe("checkKitProvenance offline acceptance", () => {
  const networkAttempt = () => { throw new Error("Offline kit checks attempted network access"); };
  const network = {
    fetch: vi.fn(networkAttempt),
    http: vi.fn(networkAttempt),
    https: vi.fn(networkAttempt),
    net: vi.fn(networkAttempt),
  };

  beforeEach(() => {
    vi.resetModules();
    for (const attempt of Object.values(network)) attempt.mockClear();
    // Also catch direct Socket.prototype.connect calls.
    network.net.prototype.connect = network.net;
    vi.stubGlobal("fetch", network.fetch);
    vi.doMock("node:http", async importOriginal => offlineModule(
      await importOriginal<typeof import("node:http")>(), network.http,
    ));
    vi.doMock("node:https", async importOriginal => offlineModule(
      await importOriginal<typeof import("node:https")>(), network.https,
    ));
    vi.doMock("node:net", async importOriginal => offlineModule(
      await importOriginal<typeof import("node:net")>(), network.net,
    ));
  });

  afterEach(() => {
    try {
      for (const attempt of Object.values(network)) expect(attempt).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock("node:http");
      vi.doUnmock("node:https");
      vi.doUnmock("node:net");
      vi.resetModules();
    }
  });

  it("accepts a complete native-file kit alongside a clean loopback listing", async () => {
    const { checkListing } = await import("../listing-checks.js");
    const listing = checkListing({
      kernel: {
        id: "kernel_test_001",
        name: "Test Workshop",
        location: { lat: 37.77, lng: -122.41 },
        config: {
          devices: [{ deviceType: "controller" }],
          adapters: [{ deviceType: "power_monitor" }],
        },
      },
      capabilities: [{
        kernelId: "kernel_test_001",
        type: "fdm",
        name: "Test Printer",
        assuranceTiers: [0],
        pricing: { currency: "USDC", baseCost: 5, minimum: 0 },
      }],
      gatewayUrl: "http://localhost:3200",
    });
    const root = readKit();
    const digest = await computeKitDigest(root);
    const report = await checkProvenance({ roots: [root], known: {} });

    expect(listing.valid).toBe(true);
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([]);
    expect(JSON.parse(JSON.stringify(listing))).toStrictEqual(listing);
    expect(report.ok).toBe(true);
    expect(report.kits).toEqual([{
      digest, name: root.name, version: root.version, parentKitDigest: null,
    }]);
    expect(report.gaps.map(gap => gap.code)).toEqual(["unknown-author"]);
    expect(report.gaps[0]).toMatchObject({ digest, blocking: false });
    expect(report.truncated).toBe(false);
  });

  it("blocks an absent parent and names its digest in the next action", async () => {
    const input = await chain(2);
    const parentDigest = input.digests[0]!;
    const report = await checkProvenance({ roots: [input.root], known: {} });
    const unresolved = report.gaps.filter(gap => gap.code === "unresolved-parent");

    expect(report.ok).toBe(false);
    expect(report.kits).toHaveLength(1);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toMatchObject({ digest: parentDigest, blocking: true });
    expect(unresolved[0]!.nextAction).toContain(parentDigest);
    expect(report.gaps.filter(gap => gap.blocking)).toEqual(unresolved);
    expect(report.truncated).toBe(false);
  });

  it("blocks each same-name root whose chain ends at a different base", async () => {
    const first = readKit();
    const second = kit({ version: "0.0.2" });
    const digests = await Promise.all([computeKitDigest(first), computeKitDigest(second)]);
    const report = await checkProvenance({ roots: [first, second], known: {} });
    const conflicts = report.gaps.filter(gap => gap.code === "conflicting-base");

    expect(report.ok).toBe(false);
    expect(report.kits).toHaveLength(2);
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map(gap => gap.digest)).toEqual(digests);
    expect(conflicts.every(gap => gap.blocking)).toBe(true);
    expect(report.truncated).toBe(false);
  });

  it("stops a two-kit parent cycle without reaching a walk limit", async () => {
    // Stub identity to exercise the defensive cycle branch independently of hashing.
    const aDigest = `sha256:${"a".repeat(64)}`;
    const bDigest = `sha256:${"b".repeat(64)}`;
    const a = kit({ version: "1.0.0", parentKitDigest: bDigest });
    const b = kit({ version: "1.0.1", parentKitDigest: aDigest });
    const digestsByVersion: Record<string, string> = { [a.version]: aDigest, [b.version]: bDigest };
    vi.resetModules();
    vi.doMock("@pcc/spec", async importOriginal => ({
      ...await importOriginal<typeof import("@pcc/spec")>(),
      computeKitDigest: async (manifest: CapabilityKitManifestV1) => digestsByVersion[manifest.version]!,
    }));
    try {
      const report = await checkProvenance({
        roots: [a], known: { [aDigest]: a, [bDigest]: b },
      });
      const cycles = report.gaps.filter(gap => gap.code === "parent-cycle");

      expect(report.ok).toBe(false);
      expect(report.kits.map(entry => entry.digest)).toEqual([aDigest, bDigest]);
      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toMatchObject({ digest: aDigest, blocking: true });
      expect(report.gaps.some(gap => gap.code === "walk-limit")).toBe(false);
      expect(report.gaps.some(gap => gap.code === "unresolved-parent")).toBe(false);
      expect(report.truncated).toBe(false);
    } finally {
      vi.doUnmock("@pcc/spec");
      vi.resetModules();
    }
  });

  it("blocks a root with no license expression or economics", async () => {
    const root = kit({ economics: undefined });
    const digest = await computeKitDigest(root);
    const report = await checkProvenance({ roots: [root], known: {} });
    const missing = report.gaps.filter(gap => gap.code === "missing-license");

    expect(report.ok).toBe(false);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ digest, blocking: true });
    expect(report.gaps.filter(gap => gap.blocking)).toEqual(missing);
  });

  it("blocks a licensed root when its held parent has no license", async () => {
    const parent = kit({ economics: undefined });
    const parentDigest = await computeKitDigest(parent);
    const root = kit({ version: "0.0.2", parentKitDigest: parentDigest });
    const rootDigest = await computeKitDigest(root);
    const report = await checkProvenance({ roots: [root], known: { [parentDigest]: parent } });
    const missing = report.gaps.filter(gap => gap.code === "missing-license");

    expect(report.ok).toBe(false);
    expect(report.kits.map(entry => entry.digest)).toEqual([rootDigest, parentDigest]);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ digest: parentDigest, blocking: true });
    expect(report.gaps.filter(gap => gap.blocking)).toEqual(missing);
    expect(report.truncated).toBe(false);
  });

  it("reports the shipped failing kit's blocking evidence and advisory role gaps", async () => {
    const report = await checkProvenance({ roots: [readKit("kit-fails.json")], known: {} });
    const incomplete = report.gaps.filter(gap => gap.code === "kit-incomplete");

    expect(report.ok).toBe(false);
    expect(report.kits).toHaveLength(1);
    expect(report.gaps.map(gap => gap.code)).toEqual([
      "kit-incomplete", "kit-incomplete", "missing-evidence-recipe", "unknown-author",
    ]);
    expect(report.gaps).toContainEqual(expect.objectContaining({
      code: "missing-evidence-recipe", blocking: true,
    }));
    expect(incomplete).toHaveLength(2);
    expect(incomplete.every(gap => !gap.blocking)).toBe(true);
    expect(incomplete.map(gap => gap.detail).join(" ")).toContain("role:tests");
    expect(incomplete.map(gap => gap.detail).join(" ")).toContain("role:install-recipe");
  });
});
