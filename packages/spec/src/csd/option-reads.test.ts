import { describe, it, expect } from "vitest";
import { matchedDagFromCapabilityNodes } from "./composition-commitment-adapter.js";
import {
  deriveCapabilityContractRoot,
  deriveCompositionCommitment,
  validatePlan,
  DIGEST_VIOLATION_SUFFIX,
  PROGRAM_REQUIRES_V3,
  type MatchedDAG,
} from "./composition-commitment.js";
import { buildContractRegistrySnapshot, DEFAULT_REGISTRY_VERSION } from "./registry-contract-adapter.js";
import { CsdRegistry } from "./registry.js";
import type { CSD } from "./schema.js";

// N503 P1: csd's options are read only as own properties. For each option: (i) a value inherited from a
// prototype the cell builds is ignored; (ii) an own undefined keeps the default; (iii) an own value is used;
// (iv) so is an own value on a frozen object with no prototype; (v) no options keeps the default; (vi), for
// an option the base read more than once, an own value is read once; and (vii), at the two functions that
// check their options for null (O6 and O7), null options keep the default. deriveComposition's cells (O1)
// are in compose-root.test.ts.

/** One matched node with a program hash: version 2 refuses it and version 3 commits it. */
const pinned: MatchedDAG = {
  requestId: "req.n503.pinned",
  verificationProgramHash: "0x" + "bb".repeat(32),
  nodes: [
    { nodeId: "n0", capabilityType: "print.document", matchStatus: "matched", matchedCapabilityDigest: "0x" + "aa".repeat(32), matchedCapabilityId: "cap.n503", estimatedCost: "1", currency: "USDC" },
  ],
  edges: [],
};

/** One matched node with no digest: its one violation is a binding's. */
const unbound: MatchedDAG = {
  requestId: "req.n503.unbound",
  nodes: [{ nodeId: "n0", capabilityType: "print.document", matchStatus: "matched", matchedCapabilityId: "cap.n503", estimatedCost: "1", currency: "USDC" }],
  edges: [],
};
const bindingChecked = [`node n0${DIGEST_VIOLATION_SUFFIX}`];

/** A minimal schema-valid CSD, as in registry-contract-adapter.test.ts. */
function csd(url: string, over: Partial<CSD> = {}): CSD {
  return {
    url,
    version: "1.0.0",
    status: "active",
    name: "Test cap",
    description: "a test capability",
    kind: "base",
    baseDefinition: null,
    parameters: [],
    constraints: [],
    pricing: { basePrice: "1.00", currency: "USDC" },
    ...over,
  };
}

/** Six "base" CSDs and one "profile": more than suggest's default limit of 5. */
function seven(): CsdRegistry {
  const registry = new CsdRegistry();
  for (let i = 1; i <= 6; i++) registry.register(csd(`pcc://capabilities/n503-${i}/v1`));
  registry.register(csd("pcc://capabilities/n503-7/v1", { kind: "profile", baseDefinition: "pcc://capabilities/n503-1/v1" }));
  return registry;
}

/** A frozen object with no prototype, holding only `own`. */
function bare(own: Record<string, unknown>) {
  return Object.freeze(Object.assign(Object.create(null), own));
}

describe("N503 P1: csd options are read only as own properties", () => {
  it("O2.i: matchedDagFromCapabilityNodes ignores an inherited goal", () => {
    const opts = Object.assign(Object.create({ goal: "inherited" }), { currency: "USDC" });
    expect(matchedDagFromCapabilityNodes("req.n503", [], opts).goal).toBeUndefined();
  });
  it("O2.ii: matchedDagFromCapabilityNodes keeps no goal for an own goal that is undefined", () => {
    expect(matchedDagFromCapabilityNodes("req.n503", [], { currency: "USDC", goal: undefined }).goal).toBeUndefined();
  });
  it("O2.iii: matchedDagFromCapabilityNodes uses an own goal", () => {
    expect(matchedDagFromCapabilityNodes("req.n503", [], { currency: "USDC", goal: "own" }).goal).toBe("own");
  });
  it("O2.iv: matchedDagFromCapabilityNodes uses an own goal on a frozen object with no prototype", () => {
    expect(matchedDagFromCapabilityNodes("req.n503", [], bare({ currency: "USDC", goal: "own" })).goal).toBe("own");
  });

  it("O3.i: validatePlan ignores an inherited bindings: false", () => {
    expect(validatePlan(unbound, Object.create({ bindings: false }))).toEqual(bindingChecked);
  });
  it("O3.ii: validatePlan checks bindings for an own bindings that is undefined", () => {
    expect(validatePlan(unbound, { bindings: undefined })).toEqual(bindingChecked);
  });
  it("O3.iii: validatePlan uses an own bindings: false", () => {
    expect(validatePlan(unbound, { bindings: false })).toEqual([]);
  });
  it("O3.iv: validatePlan uses an own bindings: false on a frozen object with no prototype", () => {
    expect(validatePlan(unbound, bare({ bindings: false }))).toEqual([]);
  });
  it("O3.v: validatePlan checks bindings with no options", () => {
    expect(validatePlan(unbound, undefined)).toEqual(bindingChecked);
  });

  it("O4.i: deriveCapabilityContractRoot ignores an inherited version: 3", () => {
    expect(() => deriveCapabilityContractRoot(pinned, Object.create({ version: 3 }))).toThrow(PROGRAM_REQUIRES_V3);
  });
  it("O4.ii: deriveCapabilityContractRoot keeps version 2 for an own version that is undefined", () => {
    expect(() => deriveCapabilityContractRoot(pinned, { version: undefined })).toThrow(PROGRAM_REQUIRES_V3);
  });
  it("O4.iii: deriveCapabilityContractRoot uses an own version: 3", () => {
    expect(deriveCapabilityContractRoot(pinned, { version: 3 })).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it("O4.iv: deriveCapabilityContractRoot uses an own version: 3 on a frozen object with no prototype", () => {
    expect(deriveCapabilityContractRoot(pinned, bare({ version: 3 }))).toBe(deriveCapabilityContractRoot(pinned, { version: 3 }));
  });
  it("O4.v: deriveCapabilityContractRoot keeps version 2 with no options", () => {
    expect(() => deriveCapabilityContractRoot(pinned, undefined)).toThrow(PROGRAM_REQUIRES_V3);
  });

  it("O5.i: deriveCompositionCommitment ignores an inherited version: 3", () => {
    expect(deriveCompositionCommitment(pinned, Object.create({ version: 3 }))).toMatchObject({ committable: false, violations: [PROGRAM_REQUIRES_V3] });
  });
  it("O5.ii: deriveCompositionCommitment keeps version 2 for an own version that is undefined", () => {
    expect(deriveCompositionCommitment(pinned, { version: undefined })).toMatchObject({ committable: false, violations: [PROGRAM_REQUIRES_V3] });
  });
  it("O5.iii: deriveCompositionCommitment uses an own version: 3", () => {
    expect(deriveCompositionCommitment(pinned, { version: 3 })).toMatchObject({ committable: true, nodeCount: 1 });
  });
  it("O5.iv: deriveCompositionCommitment uses an own version: 3 on a frozen object with no prototype", () => {
    expect(deriveCompositionCommitment(pinned, bare({ version: 3 }))).toEqual(deriveCompositionCommitment(pinned, { version: 3 }));
  });
  it("O5.v: deriveCompositionCommitment keeps version 2 with no options", () => {
    expect(deriveCompositionCommitment(pinned, undefined)).toMatchObject({ committable: false, violations: [PROGRAM_REQUIRES_V3] });
  });

  it("O6.i: buildContractRegistrySnapshot ignores an inherited registryVersion", async () => {
    const snapshot = await buildContractRegistrySnapshot(new CsdRegistry(), Object.create({ registryVersion: "n503-inherited" }));
    expect(snapshot.registryVersion).toBe(DEFAULT_REGISTRY_VERSION);
  });
  it("O6.ii: buildContractRegistrySnapshot keeps the default for an own registryVersion that is undefined", async () => {
    expect((await buildContractRegistrySnapshot(new CsdRegistry(), { registryVersion: undefined })).registryVersion).toBe(DEFAULT_REGISTRY_VERSION);
  });
  it("O6.iii: buildContractRegistrySnapshot uses an own registryVersion", async () => {
    expect((await buildContractRegistrySnapshot(new CsdRegistry(), { registryVersion: "n503-own" })).registryVersion).toBe("n503-own");
  });
  it("O6.iv: buildContractRegistrySnapshot uses an own registryVersion on a frozen object with no prototype", async () => {
    expect((await buildContractRegistrySnapshot(new CsdRegistry(), bare({ registryVersion: "n503-own" }))).registryVersion).toBe("n503-own");
  });
  it("O6.v: buildContractRegistrySnapshot keeps the default with no options", async () => {
    expect((await buildContractRegistrySnapshot(new CsdRegistry(), undefined)).registryVersion).toBe(DEFAULT_REGISTRY_VERSION);
  });
  it("O6.vii: buildContractRegistrySnapshot keeps the default with null options", async () => {
    expect((await buildContractRegistrySnapshot(new CsdRegistry(), null as never)).registryVersion).toBe(DEFAULT_REGISTRY_VERSION);
  });

  it("O7.i: suggest ignores an inherited limit", () => {
    expect(seven().suggest("", Object.create({ limit: 2 }))).toHaveLength(5);
  });
  it("O7.ii: suggest keeps the limit of 5 for an own limit that is undefined", () => {
    expect(seven().suggest("", { limit: undefined })).toHaveLength(5);
  });
  it("O7.iii: suggest uses an own limit", () => {
    expect(seven().suggest("", { limit: 2 })).toHaveLength(2);
  });
  it("O7.iv: suggest uses an own limit on a frozen object with no prototype", () => {
    expect(seven().suggest("", bare({ limit: 2 }))).toHaveLength(2);
  });
  it("O7.v: suggest keeps the limit of 5 with no options", () => {
    expect(seven().suggest("", undefined)).toHaveLength(5);
  });
  it("O7.vii: suggest keeps the limit of 5 with null options", () => {
    expect(seven().suggest("", null as never)).toHaveLength(5);
  });

  it("O8.i: suggest ignores an inherited kind", () => {
    expect(seven().suggest("", Object.create({ kind: "profile" }))).toHaveLength(5);
  });
  it("O8.ii: suggest filters nothing for an own kind that is undefined", () => {
    expect(seven().suggest("", { kind: undefined })).toHaveLength(5);
  });
  it("O8.iii: suggest uses an own kind", () => {
    expect(seven().suggest("", { kind: "profile" }).map((r) => r.csd.url)).toEqual(["pcc://capabilities/n503-7/v1"]);
  });
  it("O8.iv: suggest uses an own kind on a frozen object with no prototype", () => {
    expect(seven().suggest("", bare({ kind: "profile" })).map((r) => r.csd.url)).toEqual(["pcc://capabilities/n503-7/v1"]);
  });
  it("O8.v: suggest filters nothing with no options", () => {
    expect(seven().suggest("", undefined)).toHaveLength(5);
  });
  it("O8.vi: suggest reads an own kind once", () => {
    let reads = 0;
    const opts = {
      get kind() {
        reads++;
        return "profile" as const;
      },
    };
    expect(seven().suggest("", opts).map((r) => r.csd.url)).toEqual(["pcc://capabilities/n503-7/v1"]);
    expect(reads).toBe(1);
  });
});
