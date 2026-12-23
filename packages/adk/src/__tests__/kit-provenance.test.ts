import { describe, expect, it, vi } from "vitest";
import {
  computeKitDigest,
  normalizeKitManifest,
  type CapabilityKitManifestV1,
} from "@pcc/spec";
import { contextFile } from "../index.js";
import { checkKitProvenance } from "../kit-provenance.js";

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

describe("checkKitProvenance offline kit ancestry", () => {
  it("accepts the shipped complete kit with only its non-blocking author gap", async () => {
    const root = readKit();
    const digest = await computeKitDigest(root);
    const result = await checkKitProvenance({ roots: [root], known: {} });

    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.kits).toEqual([{
      digest, name: root.name, version: root.version, parentKitDigest: null,
    }]);
    expect(result.gaps.map(gap => gap.code)).toEqual(["unknown-author"]);
    expect(result.gaps[0]).toMatchObject({ digest, blocking: false });
    expect(result.gaps[0]!.detail.length).toBeGreaterThan(0);
    expect(result.gaps[0]!.nextAction.length).toBeGreaterThan(0);
  });

  it("walks from a child to the parent already held by its caller", async () => {
    const parent = readKit();
    const parentDigest = await computeKitDigest(parent);
    const child = kit({ version: "0.0.2", parentKitDigest: parentDigest });
    const childDigest = await computeKitDigest(child);
    const result = await checkKitProvenance({ roots: [child], known: { [parentDigest]: parent } });

    expect(result.ok).toBe(true);
    expect(result.kits.map(entry => entry.digest)).toEqual([childDigest, parentDigest]);
    expect(result.kits.map(entry => entry.parentKitDigest)).toEqual([parentDigest, null]);
    expect(result.gaps.map(gap => gap.code)).toEqual(["unknown-author", "unknown-author"]);
    expect(result.truncated).toBe(false);
  });

  it("names an absent parent's digest in its next action", async () => {
    const parentDigest = await computeKitDigest(readKit());
    const child = kit({ version: "0.0.2", parentKitDigest: parentDigest });
    const result = await checkKitProvenance({ roots: [child], known: {} });
    const unresolved = result.gaps.filter(gap => gap.code === "unresolved-parent");

    expect(result.ok).toBe(false);
    expect(result.kits).toHaveLength(1);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]!.blocking).toBe(true);
    expect(unresolved[0]!.nextAction).toContain(parentDigest);
    expect(result.truncated).toBe(false);
  });

  it("maps the shipped failing kit's missing evidence and other role gaps", async () => {
    const result = await checkKitProvenance({ roots: [readKit("kit-fails.json")], known: {} });
    const incomplete = result.gaps.filter(gap => gap.code === "kit-incomplete");

    expect(result.ok).toBe(false);
    expect(result.kits).toHaveLength(1);
    expect(result.gaps).toContainEqual(expect.objectContaining({
      code: "missing-evidence-recipe", blocking: true,
    }));
    expect(incomplete).toHaveLength(2);
    expect(incomplete.every(gap => !gap.blocking)).toBe(true);
    expect(incomplete.map(gap => gap.detail).join(" ")).toContain("role:tests");
    expect(incomplete.map(gap => gap.detail).join(" ")).toContain("role:install-recipe");
    expect(result.gaps.every(gap => gap.nextAction.length > 0)).toBe(true);
  });

  it("requires a license expression or rights-terms hash", async () => {
    const unlicensed = { ...readKit(), economics: undefined };
    const result = await checkKitProvenance({ roots: [unlicensed], known: {} });
    const missing = result.gaps.find(gap => gap.code === "missing-license");

    expect(result.ok).toBe(false);
    expect(missing?.blocking).toBe(true);
    expect(missing?.nextAction).toMatch(/allowed SPDX expression/i);
    expect(missing?.nextAction).toMatch(/rights-terms hash/i);
    expect(result.gaps.filter(gap => gap.code === "missing-license")).toHaveLength(1);
  });

  it("reports both same-name roots whose chains end at different bases", async () => {
    const first = readKit();
    const second = kit({ version: "0.0.2" });
    const firstDigest = await computeKitDigest(first);
    const secondDigest = await computeKitDigest(second);
    const result = await checkKitProvenance({ roots: [first, second], known: {} });
    const conflicts = result.gaps.filter(gap => gap.code === "conflicting-base");

    expect(result.ok).toBe(false);
    expect(result.kits).toHaveLength(2);
    expect(conflicts.map(gap => gap.digest)).toEqual([firstDigest, secondDigest]);
    expect(conflicts.every(gap => gap.blocking)).toBe(true);
    expect(conflicts.every(gap => gap.nextAction.length > 0)).toBe(true);

    const renamed = kit({ name: "A different kit", version: "0.0.2" });
    const independent = await checkKitProvenance({ roots: [first, renamed], known: {} });
    expect(independent.ok).toBe(true);
    expect(independent.gaps.some(gap => gap.code === "conflicting-base")).toBe(false);
  });

  it("compares terminal bases rather than treating different child versions as conflicts", async () => {
    const parent = readKit();
    const parentDigest = await computeKitDigest(parent);
    const first = kit({ version: "0.0.2", parentKitDigest: parentDigest });
    const second = kit({ version: "0.0.3", parentKitDigest: parentDigest });
    const result = await checkKitProvenance({
      roots: [first, second, first], known: { [parentDigest]: parent },
    });

    expect(result.ok).toBe(true);
    expect(result.kits.map(entry => entry.digest)).toEqual([
      await computeKitDigest(first), parentDigest, await computeKitDigest(second),
    ]);
    expect(result.gaps.filter(gap => gap.code === "unknown-author")).toHaveLength(3);
    expect(result.gaps.some(gap => gap.code === "conflicting-base")).toBe(false);
  });

  it("rejects forged lookup keys for a purported cycle without using the mismatched kit", async () => {
    const forgedA = `sha256:${"a".repeat(64)}`;
    const forgedB = `sha256:${"b".repeat(64)}`;
    const a = kit({ version: "1.0.0", parentKitDigest: forgedB });
    const b = kit({ version: "1.0.1", parentKitDigest: forgedA });
    const result = await checkKitProvenance({
      roots: [a], known: { [forgedA]: a, [forgedB]: b },
    });

    expect(result.ok).toBe(false);
    expect(result.kits).toHaveLength(1);
    expect(result.kits[0]!.digest).toBe(await computeKitDigest(a));
    expect(result.gaps.filter(gap => gap.code === "digest-mismatch")).toHaveLength(1);
    expect(result.gaps).toContainEqual(expect.objectContaining({ code: "digest-mismatch", blocking: true }));
    expect(result.gaps.some(gap => gap.code === "parent-cycle")).toBe(false);
    expect(result.truncated).toBe(false);
  });

  it("stops a self-parent chain before trying to resolve the same digest again", async () => {
    // A real content digest cannot be chosen independently of parentKitDigest.
    // Stub identity only here to exercise the defensive cycle branch directly.
    const selfDigest = `sha256:${"c".repeat(64)}`;
    const root = kit({ parentKitDigest: selfDigest });
    vi.resetModules();
    vi.doMock("@pcc/spec", async importOriginal => ({
      ...await importOriginal<typeof import("@pcc/spec")>(),
      computeKitDigest: async () => selfDigest,
    }));
    try {
      const { checkKitProvenance: checkCycle } = await import("../kit-provenance.js");
      const result = await checkCycle({ roots: [root], known: {} });

      expect(result.ok).toBe(false);
      expect(result.kits).toHaveLength(1);
      expect(result.gaps).toContainEqual(expect.objectContaining({ code: "parent-cycle", blocking: true }));
      expect(result.gaps.some(gap => gap.code === "unresolved-parent")).toBe(false);
      expect(result.truncated).toBe(false);
    } finally {
      vi.doUnmock("@pcc/spec");
      vi.resetModules();
    }
  });

  it("stops a five-kit chain after exactly three visits at maxDepth", async () => {
    const input = await chain(5);
    const result = await checkKitProvenance({ roots: [input.root], known: input.known, limits: { maxDepth: 3 } });

    expect(result.ok).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.kits.map(entry => entry.digest)).toEqual(input.digests.slice(-3).reverse());
    expect(result.gaps).toContainEqual(expect.objectContaining({ code: "walk-limit", blocking: true }));
    expect(result.gaps.some(gap => gap.code === "unresolved-parent")).toBe(false);
  });

  it("counts maxKits across roots and does not truncate a chain ending at its depth limit", async () => {
    const input = await chain(3);
    const exact = await checkKitProvenance({ roots: [input.root], known: input.known, limits: { maxDepth: 3, maxKits: 3 } });
    expect(exact.ok).toBe(true);
    expect(exact.truncated).toBe(false);
    expect(exact.kits).toHaveLength(3);

    const limited = await checkKitProvenance({
      roots: [kit({ name: "First root" }), kit({ name: "Second root" })],
      known: {}, limits: { maxKits: 1 },
    });
    expect(limited.ok).toBe(false);
    expect(limited.kits).toHaveLength(1);
    expect(limited.truncated).toBe(true);
    expect(limited.gaps.filter(gap => gap.code === "walk-limit")).toHaveLength(1);
  });

  it("clamps integer limits to at least one", async () => {
    const input = await chain(3);
    for (const limits of [{ maxDepth: -10 }, { maxKits: 0 }]) {
      const result = await checkKitProvenance({ roots: [input.root], known: input.known, limits });
      expect(result.kits).toHaveLength(1);
      expect(result.truncated).toBe(true);
      expect(result.gaps.some(gap => gap.code === "walk-limit")).toBe(true);
    }
  });

  it("uses defaults for non-integer limits and clamps large kit budgets to 256", async () => {
    const input = await chain(17);
    const defaultDepth = await checkKitProvenance({
      roots: [input.root], known: input.known, limits: { maxDepth: 3.5, maxKits: Infinity },
    });
    expect(defaultDepth.kits).toHaveLength(16);
    expect(defaultDepth.truncated).toBe(true);

    const roots = Array.from({ length: 257 }, (_, index) => kit({ name: `Independent kit ${index}` }));
    const defaultKits = await checkKitProvenance({ roots, known: {}, limits: { maxKits: NaN } });
    expect(defaultKits.kits).toHaveLength(64);
    expect(defaultKits.truncated).toBe(true);
    const clampedKits = await checkKitProvenance({ roots, known: {}, limits: { maxKits: 1000 } });
    expect(clampedKits.kits).toHaveLength(256);
    expect(clampedKits.truncated).toBe(true);
    expect(clampedKits.gaps.some(gap => gap.code === "walk-limit")).toBe(true);
  });

  it("turns each hostile root into an invalid-manifest gap without throwing", async () => {
    const privateError = "caller-secret-error";
    const throwing = { get schema(): never { throw new Error(privateError); } };
    const proxy = new Proxy({}, { get(): never { throw new Error(privateError); } });
    const roots = [null, [], 42, throwing, proxy];
    const pending = checkKitProvenance({ roots, known: {} });
    await expect(pending).resolves.toBeDefined();
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result.kits).toEqual([]);
    expect(result.gaps.map(gap => gap.code)).toEqual(Array(roots.length).fill("invalid-manifest"));
    expect(result.gaps.every(gap => gap.blocking)).toBe(true);
    expect(result.gaps.every(gap => gap.nextAction.length > 0)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(privateError);
  });

  it("handles throwing known and authors maps without leaking their errors", async () => {
    const parentDigest = await computeKitDigest(readKit());
    const root = kit({ version: "0.0.2", parentKitDigest: parentDigest });
    const hostile = new Proxy({}, { get(): never { throw new Error("private-proxy-error"); } });
    const pending = checkKitProvenance({ roots: [root], known: hostile, authors: hostile });
    await expect(pending).resolves.toBeDefined();
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result.kits).toHaveLength(1);
    expect(result.gaps.some(gap => gap.code === "unknown-author")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private-proxy-error");
  });

  it("uses author entries only for visited digests and preserves deterministic visit/code order", async () => {
    const root = { ...readKit("kit-fails.json"), economics: undefined, description: "private-description" };
    const digest = await computeKitDigest(root);
    const input = {
      roots: [root], known: {},
      authors: { [digest]: "private-author", [`sha256:${"d".repeat(64)}`]: "unvisited-author" },
    };
    const result = await checkKitProvenance(input);
    const again = await checkKitProvenance(input);

    expect(result).toEqual(again);
    expect(result.gaps.map(gap => gap.code)).toEqual([
      "kit-incomplete", "kit-incomplete", "missing-evidence-recipe", "missing-license",
    ]);
    expect(result.gaps.some(gap => gap.code === "unknown-author")).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/private-description|private-author|unvisited-author/);
    expect(Object.keys(result.kits[0]!)).toEqual(["digest", "name", "version", "parentKitDigest"]);
  });

  it("does not mutate roots, held manifests, authors or limits", async () => {
    const held = await chain(3);
    const input = {
      roots: [held.root, readKit("kit-fails.json")],
      known: held.known,
      authors: { [held.digests[0]!]: "Original author" },
      limits: { maxDepth: 8, maxKits: 12 },
    };
    const before = structuredClone(input);
    const result = await checkKitProvenance(input);

    expect(input).toEqual(before);
    expect(input.roots[0]).toBe(held.root);
    expect(input.known[held.digests[0]!]).toBe(held.kits[0]);
    expect(result.kits[0]).not.toBe(held.root);
  });
});
