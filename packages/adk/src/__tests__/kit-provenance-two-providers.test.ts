import { describe, expect, it } from "vitest";
import {
  computeKitDigest,
  normalizeKitManifest,
  type CapabilityKitManifestV1,
} from "@pcc/spec";
import { contextFile } from "../index.js";
import { checkKitProvenance, type CheckKitProvenanceInput } from "../kit-provenance.js";

function readKit(file = "kit-passes.json"): CapabilityKitManifestV1 {
  return normalizeKitManifest(JSON.parse(contextFile(`context/native-files/${file}`).text));
}

function kit(changes: Partial<CapabilityKitManifestV1> = {}): CapabilityKitManifestV1 {
  return normalizeKitManifest({ ...readKit(), ...changes });
}

// Every report must survive a JSON round trip unchanged, as a buyer would store it.
async function checkProvenance(input: CheckKitProvenanceInput) {
  const report = await checkKitProvenance(input);
  expect(JSON.parse(JSON.stringify(report))).toStrictEqual(report);
  for (const gap of report.gaps) {
    expect(gap.detail.trim().length).toBeGreaterThan(0);
    expect(gap.nextAction.trim().length).toBeGreaterThan(0);
    expect(typeof gap.blocking).toBe("boolean");
  }
  return report;
}

/** Provider B's own artifacts: new bytes for the method and its tests. */
function providerBArtifacts(): CapabilityKitManifestV1["artifacts"] {
  return readKit().artifacts.map(artifact =>
    artifact.role === "method" ? { ...artifact, digest: `sha256:${"b1".repeat(32)}` }
      : artifact.role === "tests" ? { ...artifact, digest: `sha256:${"b2".repeat(32)}` }
        : artifact);
}

/** A held manifest as the registry serves it: digest from computeKitDigest. */
async function held(manifest: CapabilityKitManifestV1) {
  return { manifest, digest: await computeKitDigest(manifest) };
}

/** Provider B's v2 built on the given parent digest. */
function providerBV2(parentKitDigest: string): CapabilityKitManifestV1 {
  return kit({ version: "2.0.0", parentKitDigest, artifacts: providerBArtifacts() });
}

async function twoProviders() {
  const v1 = await held(kit({ version: "1.0.0", parentKitDigest: null }));
  const v2 = await held(providerBV2(v1.digest));
  const v3 = await held(kit({ version: "3.0.0", parentKitDigest: v2.digest }));
  const authors: Record<string, string> = { [v1.digest]: "provider-a", [v2.digest]: "provider-b" };
  const known: Record<string, unknown> = {
    [v1.digest]: v1.manifest, [v2.digest]: v2.manifest, [v3.digest]: v3.manifest,
  };
  return { v1, v2, v3, authors, known };
}

describe("checkKitProvenance across two providers' kit versions", () => {
  it("walks a pinned v2 to provider A's v1 and stops, without walking v3", async () => {
    const { v1, v2, v3, authors, known } = await twoProviders();
    const report = await checkProvenance({ roots: [known[v2.digest]], known, authors });

    expect(report.ok).toBe(true);
    expect(report.gaps).toEqual([]);
    expect(report.truncated).toBe(false);
    expect(report.kits).toEqual([
      { digest: v2.digest, name: v2.manifest.name, version: "2.0.0", parentKitDigest: v1.digest },
      { digest: v1.digest, name: v1.manifest.name, version: "1.0.0", parentKitDigest: null },
    ]);
    expect(report.kits.map(entry => entry.digest)).not.toContain(v3.digest);
  });

  it("names each kit's author and reads Apache-2.0 from both held manifests", async () => {
    const { v1, v2, v3, authors, known } = await twoProviders();
    const report = await checkProvenance({ roots: [known[v2.digest]], known, authors });

    expect(report.kits.map(entry => authors[entry.digest])).toEqual(["provider-b", "provider-a"]);
    expect(report.gaps.some(gap => gap.code === "unknown-author")).toBe(false);
    const licenses = report.kits.map(entry =>
      (known[entry.digest] as CapabilityKitManifestV1).economics?.spdxLicense);
    expect(licenses).toEqual(["Apache-2.0", "Apache-2.0"]);
    expect(report.kits.map(entry => entry.digest)).toEqual([v2.digest, v1.digest]);

    // v3 has no author entry: its gap is advisory and the report stays ok.
    const unauthored = await checkProvenance({ roots: [known[v3.digest]], known, authors });
    expect(unauthored.ok).toBe(true);
    expect(unauthored.kits.map(entry => entry.digest)).toEqual([v3.digest, v2.digest, v1.digest]);
    expect(unauthored.gaps).toEqual([expect.objectContaining({
      code: "unknown-author", digest: v3.digest, blocking: false,
    })]);
  });

  it("blocks when provider A's source v1 is missing from the held manifests", async () => {
    const { v1, v2, authors } = await twoProviders();
    const known = { [v2.digest]: v2.manifest };
    const report = await checkProvenance({ roots: [v2.manifest], known, authors });
    const unresolved = report.gaps.filter(gap => gap.code === "unresolved-parent");

    expect(report.ok).toBe(false);
    expect(report.kits.map(entry => entry.digest)).toEqual([v2.digest]);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toMatchObject({ digest: v1.digest, blocking: true });
    expect(unresolved[0]!.nextAction.trim().length).toBeGreaterThan(0);
    expect(report.gaps.filter(gap => gap.blocking)).toEqual(unresolved);
    expect(report.truncated).toBe(false);
  });

  it("blocks when the manifest held under v1's digest was replaced", async () => {
    const { v1, v2, authors, known } = await twoProviders();
    const replacement = kit({ version: "1.0.1", parentKitDigest: null });
    expect(await computeKitDigest(replacement)).not.toBe(v1.digest);
    const report = await checkProvenance({
      roots: [v2.manifest], known: { ...known, [v1.digest]: replacement }, authors,
    });
    const mismatches = report.gaps.filter(gap => gap.code === "digest-mismatch");

    expect(report.ok).toBe(false);
    expect(report.kits.map(entry => entry.digest)).toEqual([v2.digest]);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({ digest: v1.digest, blocking: true });
    expect(report.gaps.filter(gap => gap.blocking)).toEqual(mismatches);
  });

  it("blocks a licensed v2 when its source v1 has no allowed license", async () => {
    // EUPL-1.2 is a real SPDX id outside PCC's allow-list; no rights-terms hash.
    const v1 = await held(kit({ version: "1.0.0", parentKitDigest: null, economics: { spdxLicense: "EUPL-1.2" } }));
    const v2 = await held(providerBV2(v1.digest));
    const authors = { [v1.digest]: "provider-a", [v2.digest]: "provider-b" };
    const known = { [v1.digest]: v1.manifest, [v2.digest]: v2.manifest };
    const report = await checkProvenance({ roots: [v2.manifest], known, authors });
    const missing = report.gaps.filter(gap => gap.code === "missing-license");

    expect(v1.manifest.economics).toEqual({ spdxLicense: "EUPL-1.2" });
    expect(v2.manifest.economics?.spdxLicense).toBe("Apache-2.0");
    expect(report.ok).toBe(false);
    expect(report.kits.map(entry => entry.digest)).toEqual([v2.digest, v1.digest]);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ digest: v1.digest, blocking: true });
    expect(report.gaps.filter(gap => gap.blocking)).toEqual(missing);
    expect(report.truncated).toBe(false);
  });

  it("still reports ok when provider A's v1 is retired", async () => {
    // Retirement is not an input today: it is a registry record that
    // checkKitProvenance does not take, so the buyer's retired set below
    // cannot reach the check and the report is the same as without it.
    const { v1, v2, authors, known } = await twoProviders();
    const retired = new Set([v1.digest]);
    const report = await checkProvenance({ roots: [v2.manifest], known, authors });

    expect(retired.has(v1.digest)).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.gaps).toEqual([]);
    expect(report.kits.map(entry => entry.digest)).toEqual([v2.digest, v1.digest]);
  });
});
