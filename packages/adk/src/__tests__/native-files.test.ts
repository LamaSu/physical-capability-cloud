import { describe, expect, it } from "vitest";
import {
  canonicalize,
  normalizeKitManifest,
  sha256,
  validateKitCompleteness,
  type CapabilityKitManifestV1,
  type KitArtifactRef,
} from "@pcc/spec";
import { contextFile } from "../index.js";

const folder = "context/native-files/";

function readKit(name: string): CapabilityKitManifestV1 {
  return normalizeKitManifest(JSON.parse(contextFile(`${folder}${name}`).text));
}

async function artifactDigest(artifact: KitArtifactRef): Promise<string> {
  const text = contextFile(`${folder}${artifact.name}`).text;
  const mediaType = artifact.mediaType.split(";", 1)[0];
  const json = mediaType === "application/json" || mediaType.endsWith("+json");
  return sha256(json ? canonicalize(JSON.parse(text)) : text);
}

async function digestMismatches(kit: CapabilityKitManifestV1): Promise<string[]> {
  const checked = await Promise.all(kit.artifacts.map(async (artifact) => ({
    name: artifact.name,
    matches: artifact.digest === await artifactDigest(artifact),
  })));
  return checked.filter((artifact) => !artifact.matches).map((artifact) => artifact.name);
}

describe("machine-native kit examples shipped in the ADK context", () => {
  it("accepts the complete kit and matches every artifact to its shipped bytes", async () => {
    const kit = readKit("kit-passes.json");
    expect(validateKitCompleteness(kit)).toEqual({ complete: true, missing: [] });
    expect(kit.description).toContain("stand-in");
    expect(kit.artifacts.map((artifact) => artifact.role)).toEqual([
      "cad", "deck-layout", "install-recipe", "labware-definition", "method", "provenance-recipe", "tests",
    ]);
    expect(kit.artifacts.find((artifact) => artifact.role === "provenance-recipe")?.mediaType)
      .toBe("application/vnd.pcc.provenance-recipe+json;v=1");
    expect(await digestMismatches(kit)).toEqual([]);
  });

  it("accepts the failing kit's shape but reports its exact gaps and deck digest mismatch", async () => {
    const kit = readKit("kit-fails.json");
    expect(validateKitCompleteness(kit)).toEqual({
      complete: false,
      missing: ["role:tests", "role:install-recipe", "role:provenance-recipe"],
    });
    expect(await digestMismatches(kit)).toEqual(["deck-layout.json"]);

    const passing = readKit("kit-passes.json");
    const deck = kit.artifacts.find((artifact) => artifact.role === "deck-layout")!;
    expect(deck.digest).toBe(await sha256(contextFile(`${folder}${deck.name}`).text));
    expect(deck.digest).not.toBe(await artifactDigest(deck));

    // The failing example differs only by the omitted roles and raw JSON hash.
    const omitted = new Set(["tests", "install-recipe", "provenance-recipe"]);
    expect(kit).toEqual({
      ...passing,
      artifacts: passing.artifacts
        .filter((artifact) => !omitted.has(artifact.role))
        .map((artifact) => artifact.role === "deck-layout" ? { ...artifact, digest: deck.digest } : artifact),
    });
  });
});
