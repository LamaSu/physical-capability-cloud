import { describe, expect, it } from "vitest";
import type { License } from "../economics/index.js";
import {
  ContributionRightsInputSchema,
  resolveContributionRights,
  type ContributionRightsInput,
} from "./contribution-rights.js";

type Edge = ContributionRightsInput["contributions"][number]["dependsOn"][number];
type RefusalCode = Extract<ReturnType<typeof resolveContributionRights>, { ok: false }>[
  "refusals"
][number]["code"];

function license(ref: string, version = 1): License {
  return {
    licenseId: `license-${ref}`,
    version,
    label: `License for ${ref}`,
    licensor: `author-${ref}`,
    subject: ref,
    class: "open",
    shareAlikeTag: null,
    grants: {
      commercialUse: true,
      compose: true,
      resell: true,
      modify: true,
      fieldsOfUse: ["*"],
      regions: ["*"],
    },
    requires: { attribution: false, payments: [] },
    validFrom: null,
    validUntil: null,
    authority: "self-asserted",
  };
}

function graph(refs = ["A"]): ContributionRightsInput {
  return {
    root: refs[0]!,
    contributions: refs.map((ref) => ({
      ref,
      license: { licenseId: `license-${ref}`, version: 1 },
      dependsOn: [],
    })),
    licenses: refs.map((ref) => license(ref)),
  };
}

function addEdge(
  input: ContributionRightsInput,
  from: string,
  ref: string,
  invocations = [`ev-${from}-${ref}`],
  derivative: Edge["derivative"] = "compose",
): Edge {
  const edge: Edge = {
    ref,
    license: { licenseId: `license-${ref}`, version: 1 },
    derivative,
    invocations,
  };
  input.contributions.find((contribution) => contribution.ref === from)!.dependsOn.push(edge);
  return edge;
}

function diamond(sharedEvidence = false): ContributionRightsInput {
  const input = graph(["A", "B", "C", "D"]);
  addEdge(input, "A", "B");
  addEdge(input, "A", "C");
  addEdge(input, "B", "D", ["ev-1"]);
  addEdge(input, "C", "D", [sharedEvidence ? "ev-1" : "ev-2"]);
  return input;
}

function chain(levels: number): ContributionRightsInput {
  const refs = Array.from({ length: levels }, (_, index) => `node-${String(index + 1).padStart(2, "0")}`);
  const input = graph(refs);
  for (let index = 1; index < refs.length; index += 1) {
    addEdge(input, refs[index - 1]!, refs[index]!);
  }
  return input;
}

function resolved(input: unknown) {
  const result = resolveContributionRights(input);
  if (!result.ok) throw new Error(JSON.stringify(result.refusals));
  return result;
}

function refused(input: unknown, code: RefusalCode) {
  let result: ReturnType<typeof resolveContributionRights> | undefined;
  expect(() => { result = resolveContributionRights(input); }).not.toThrow();
  expect(result?.ok).toBe(false);
  if (result === undefined || result.ok) throw new Error("Expected a refusal");
  expect(result.refusals.map((refusal) => refusal.code)).toContain(code);
  for (const refusal of result.refusals) {
    expect(refusal.message.length).toBeGreaterThan(0);
    expect(Array.isArray(refusal.path)).toBe(true);
    expect(refusal.path.every((part) => typeof part === "string")).toBe(true);
  }
  return result;
}

describe("resolveContributionRights", () => {
  it("refuses a noncommercial dependency even when it grants commercial use", () => {
    const input = graph(["A", "B"]);
    addEdge(input, "A", "B");
    input.licenses[1] = { ...license("B"), class: "noncommercial" };
    const result = refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    expect(result.refusals[0]!.path).toEqual(["contributions", "0", "dependsOn", "0", "license"]);
    expect(result.refusals[0]!.message).toContain("B");
  });

  it("refuses an open dependency that does not grant commercial use", () => {
    const input = graph(["A", "B"]);
    addEdge(input, "A", "B");
    input.licenses[1]!.grants.commercialUse = false;
    const result = refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    expect(result.refusals[0]!.path).toEqual(["contributions", "0", "dependsOn", "0", "license"]);
    expect(result.refusals[0]!.message).toContain("B");
  });

  it("refuses a noncommercial root with no dependencies", () => {
    const input = graph();
    input.licenses[0]!.class = "noncommercial";
    const result = refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    expect(result.refusals[0]!.path).toEqual(["contributions", "0", "license"]);
    expect(result.refusals[0]!.message).toContain("A");
  });

  it("refuses a diamond with a noncommercial shared dependency", () => {
    const input = diamond();
    input.licenses.find(({ subject }) => subject === "D")!.class = "noncommercial";
    const result = refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    expect(result.refusals[0]!.path).toEqual(["contributions", "1", "dependsOn", "0", "license"]);
    expect(result.refusals[0]!.message).toContain("D");
  });

  it("refuses identical dependency edges from the same parent", () => {
    const input = graph(["A", "B"]);
    addEdge(input, "A", "B");
    addEdge(input, "A", "B");
    const result = refused(input, "CONTRIBUTION_INPUT_INVALID");
    expect(result.refusals[0]!.path).toEqual(["contributions", "0", "dependsOn", "1", "ref"]);
  });

  it("refuses repeated dependency refs with different derivatives and invocations", () => {
    const input = graph(["A", "B"]);
    addEdge(input, "A", "B", ["ev-1"], "compose");
    addEdge(input, "A", "B", ["ev-2"], "modify");
    const result = refused(input, "CONTRIBUTION_INPUT_INVALID");
    expect(result.refusals[0]!.path).toEqual(["contributions", "0", "dependsOn", "1", "ref"]);
  });

  it("refuses repeated dependency refs on an unreachable contribution", () => {
    const input = graph(["A", "B", "X"]);
    addEdge(input, "X", "B");
    addEdge(input, "X", "B");
    const result = refused(input, "CONTRIBUTION_INPUT_INVALID");
    expect(result.refusals[0]!.path).toEqual(["contributions", "2", "dependsOn", "1", "ref"]);
  });

  it("allows distinct diamond parents to each name the shared dependency once", () => {
    const d = resolved(diamond()).contributions.find(({ ref }) => ref === "D")!;
    expect(d.incoming).toHaveLength(2);
    expect(d.incoming.map(({ from }) => from)).toEqual(["B", "C"]);
  });

  it("binds a diamond once per contribution and records both evidenced parents", () => {
    const result = resolved(diamond());
    expect(result.contributions.map(({ ref }) => ref)).toEqual(["A", "B", "C", "D"]);
    const byRef = new Map(result.contributions.map((contribution) => [contribution.ref, contribution]));
    expect(byRef.get("A")!.incoming).toEqual([]);
    expect(byRef.get("A")!.invocations).toEqual([]);
    expect(byRef.get("B")!.invocations).toEqual(["ev-A-B"]);
    expect(byRef.get("C")!.invocations).toEqual(["ev-A-C"]);
    expect(byRef.get("D")!.invocations).toEqual(["ev-1", "ev-2"]);
    expect(byRef.get("D")!.incoming).toEqual([
      { from: "B", derivative: "compose", invocations: ["ev-1"] },
      { from: "C", derivative: "compose", invocations: ["ev-2"] },
    ]);
    expect(result.modifies).toEqual([]);
    expect(result.composite).toBe(true);
  });

  it("deduplicates invocation ids across distinct incoming edges", () => {
    const d = resolved(diamond(true)).contributions.find(({ ref }) => ref === "D")!;
    expect(d.invocations).toEqual(["ev-1"]);
    expect(d.incoming).toHaveLength(2);
    expect(d.incoming.map(({ invocations }) => invocations)).toEqual([["ev-1"], ["ev-1"]]);
  });

  it("sorts the lists it builds without relying on declaration or traversal order", () => {
    const input = diamond();
    input.contributions.reverse();
    input.contributions.find(({ ref }) => ref === "A")!.dependsOn.reverse();
    input.contributions.find(({ ref }) => ref === "B")!.dependsOn[0]!.invocations = ["ev-z", "ev-a"];
    const result = resolved(input);
    expect(result.contributions.map(({ ref }) => ref)).toEqual(["A", "B", "C", "D"]);
    const d = result.contributions[3]!;
    expect(d.invocations).toEqual(["ev-2", "ev-a", "ev-z"]);
    expect(d.incoming).toEqual([
      { from: "B", derivative: "compose", invocations: ["ev-a", "ev-z"] },
      { from: "C", derivative: "compose", invocations: ["ev-2"] },
    ]);
  });

  it("returns only the root when it has no dependencies", () => {
    const result = resolved(graph());
    expect(result.contributions).toHaveLength(1);
    expect(result.contributions[0]!.incoming).toEqual([]);
    expect(result.contributions[0]!.invocations).toEqual([]);
    expect(result.modifies).toEqual([]);
    expect(result.composite).toBe(false);
  });

  it("omits unreachable contributions and does not follow their dependencies", () => {
    const input = graph(["A", "unreachable"]);
    addEdge(input, "unreachable", "unlisted");
    expect(resolved(input).contributions.map(({ ref }) => ref)).toEqual(["A"]);
  });

  it.each([
    ["unlisted root", () => ({ ...graph(), root: "unlisted" })],
    ["unlisted dependency", () => {
      const input = graph();
      addEdge(input, "A", "unlisted");
      return input;
    }],
    ["missing root registry pin", () => ({ ...graph(), licenses: [] })],
    ["missing dependency registry pin", () => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B");
      input.licenses.pop();
      return input;
    }],
    ["root license subject mismatch", () => {
      const input = graph();
      input.licenses[0]!.subject = "some-other-ref";
      return input;
    }],
    ["dependency license subject mismatch", () => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B");
      input.licenses[1]!.subject = "some-other-ref";
      return input;
    }],
  ] as const)("refuses %s as unknown rights", (_name, makeInput) => {
    refused(makeInput(), "CONTRIBUTION_RIGHTS_UNKNOWN");
  });

  it("refuses a back-edge on the current DFS path", () => {
    const input = graph(["A", "B", "C"]);
    addEdge(input, "A", "B");
    addEdge(input, "B", "C");
    addEdge(input, "C", "B");
    refused(input, "CONTRIBUTION_CYCLE");
  });

  it("refuses a root self-cycle", () => {
    const input = graph();
    addEdge(input, "A", "A");
    refused(input, "CONTRIBUTION_CYCLE");
  });

  it("accepts a chain with 16 levels including the root", () => {
    expect(resolved(chain(16)).contributions).toHaveLength(16);
  });

  it("refuses a chain with 17 levels including the root", () => {
    refused(chain(17), "CONTRIBUTION_TOO_DEEP");
  });

  it("checks longest depth through an already-visited shared subtree", () => {
    const shared = Array.from({ length: 8 }, (_, index) => `shared-${index}`);
    const long = Array.from({ length: 8 }, (_, index) => `long-${index}`);
    const input = graph(["A", ...shared, ...long]);
    addEdge(input, "A", shared[0]!);
    addEdge(input, "A", long[0]!);
    for (const refs of [shared, long]) {
      for (let index = 1; index < refs.length; index += 1) {
        addEdge(input, refs[index - 1]!, refs[index]!);
      }
    }
    addEdge(input, long[long.length - 1]!, shared[0]!);
    refused(input, "CONTRIBUTION_TOO_DEEP");
  });

  it("binds an edge into an already-visited node and refuses a different version pin", () => {
    const input = diamond();
    input.contributions.find(({ ref }) => ref === "C")!.dependsOn[0]!.license.version = 2;
    input.licenses.push(license("D", 2));
    refused(input, "CONTRIBUTION_LICENSE_CONFLICT");
  });

  it("refuses a license id that differs from the contribution's own pin", () => {
    const input = graph(["A", "B"]);
    const edge = addEdge(input, "A", "B");
    edge.license.licenseId = "alternate-license-B";
    input.licenses.push({ ...license("B"), licenseId: edge.license.licenseId });
    refused(input, "CONTRIBUTION_LICENSE_CONFLICT");
  });

  it.each([
    ["compose", "compose"],
    ["modify", "modify"],
  ] as const)("refuses %s when the dependency does not grant %s", (derivative, grant) => {
    const input = graph(["A", "B"]);
    addEdge(input, "A", "B", ["ev-1"], derivative);
    input.licenses[1]!.grants[grant] = false;
    refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
  });

  it.each(["open", "different-tag"] as const)(
    "refuses modification of a share-alike dependency by a %s parent",
    (parentKind) => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B", ["ev-1"], "modify");
      input.licenses[1]!.class = "share-alike";
      input.licenses[1]!.shareAlikeTag = "shared-tag";
      if (parentKind === "different-tag") {
        input.licenses[0]!.class = "share-alike";
        input.licenses[0]!.shareAlikeTag = "other-tag";
      }
      refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
    },
  );

  it("accepts modification of a share-alike dependency by a parent with the same tag", () => {
    const input = graph(["A", "B"]);
    addEdge(input, "A", "B", ["ev-1"], "modify");
    for (const entry of input.licenses) {
      entry.class = "share-alike";
      entry.shareAlikeTag = "shared-tag";
    }
    const result = resolved(input);
    expect(result.modifies).toEqual(["B"]);
    expect(result.composite).toBe(false);
    expect(result.contributions[1]!.incoming).toEqual([
      { from: "A", derivative: "modify", invocations: ["ev-1"] },
    ]);
  });

  it("checks the share-alike parent again for an already-visited dependency", () => {
    const input = diamond();
    for (const ref of ["B", "D"]) {
      const entry = input.licenses.find(({ subject }) => subject === ref)!;
      entry.class = "share-alike";
      entry.shareAlikeTag = "shared-tag";
    }
    input.contributions.find(({ ref }) => ref === "B")!.dependsOn[0]!.derivative = "modify";
    input.contributions.find(({ ref }) => ref === "C")!.dependsOn[0]!.derivative = "modify";
    refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
  });

  it("checks the requested derivative grant again for an already-visited dependency", () => {
    const input = diamond();
    input.contributions.find(({ ref }) => ref === "B")!.dependsOn[0]!.derivative = "modify";
    input.licenses.find(({ subject }) => subject === "D")!.grants.compose = false;
    refused(input, "CONTRIBUTION_LICENSE_INCOMPATIBLE");
  });

  it("records each modified ref once and reports reached compose edges", () => {
    const input = diamond();
    input.contributions.find(({ ref }) => ref === "B")!.dependsOn[0]!.derivative = "modify";
    input.contributions.find(({ ref }) => ref === "C")!.dependsOn[0]!.derivative = "modify";
    const result = resolved(input);
    expect(result.modifies).toEqual(["D"]);
    expect(result.composite).toBe(true);
  });

  it("preserves complete registry licenses, including every declared array order", () => {
    const input = graph(["B", "A"]);
    addEdge(input, "B", "A");
    for (const entry of input.licenses) {
      entry.grants.fieldsOfUse = ["z-field", "a-field"];
      entry.grants.regions = ["z-region", "a-region"];
      entry.requires.payments = [
        {
          requirementId: "setup",
          role: "protocol-author",
          per: "agreement",
          payee: { distribution: [
            { party: "z-author", weight: 3, role: "model-author", subject: "z-model" },
            { party: "a-author", weight: 1, role: "dataset-contributor", subject: "a-data" },
          ] },
          rule: { kind: "fixed", amount: "12" },
        },
        {
          requirementId: "per-run",
          role: "model-author",
          per: "using-unit",
          payee: { licensor: true },
          rule: { kind: "per_use", rate: "2", per: { component: entry.subject }, cap: null },
        },
      ];
    }
    const before = JSON.stringify(input);
    const result = resolved(input);
    for (const contribution of result.contributions) {
      expect(contribution.license).toEqual(input.licenses.find(({ subject }) => subject === contribution.ref));
      expect(contribution.license.requires.payments.map(({ requirementId }) => requirementId)).toEqual([
        "setup", "per-run",
      ]);
    }
    expect(JSON.stringify(input)).toBe(before);
  });

  it("emits only rights and invocation fields outside the preserved license objects", () => {
    const result = resolved(diamond());
    expect(Object.keys(result).sort()).toEqual(["composite", "contributions", "modifies", "ok"]);
    for (const contribution of result.contributions) {
      expect(Object.keys(contribution).sort()).toEqual(["incoming", "invocations", "license", "ref"]);
      for (const incoming of contribution.incoming) {
        expect(Object.keys(incoming).sort()).toEqual(["derivative", "from", "invocations"]);
      }
    }
  });

  it("resolves a 64-node layered DAG within two seconds with one incoming entry per edge", () => {
    // Fourteen intermediate levels fit the node limit with six widths of five and eight of four.
    const layers = Array.from({ length: 14 }, (_, level) =>
      Array.from({ length: level < 6 ? 5 : 4 }, (_, node) => `level-${level + 1}-node-${node + 1}`),
    );
    const allLayers = [["root"], ...layers, ["leaf"]];
    const input = graph(allLayers.flat());
    let edgeCount = 0;
    for (let level = 1; level < allLayers.length; level += 1) {
      for (const from of allLayers[level - 1]!) {
        for (const to of allLayers[level]!) {
          addEdge(input, from, to);
          edgeCount += 1;
        }
      }
    }
    expect(input.contributions).toHaveLength(64);
    expect(edgeCount).toBe(266);
    const start = performance.now();
    const result = resolved(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(2000);
    expect(result.contributions).toHaveLength(64);
    expect(result.contributions.reduce((total, contribution) => total + contribution.incoming.length, 0))
      .toBe(edgeCount);
  });

  it("refuses duplicate contribution refs", () => {
    const input = graph();
    input.contributions.push({ ...input.contributions[0]!, dependsOn: [] });
    refused(input, "CONTRIBUTION_INPUT_INVALID");
  });

  it("refuses duplicate registry keys even when their contents match", () => {
    const input = graph();
    input.licenses.push(license("A"));
    const result = refused(input, "CONTRIBUTION_INPUT_INVALID");
    // "for A:" names the subject itself, not just the "license-A" id.
    expect(result.refusals[0]!.message).toContain("for A:");
  });

  it("allows distinct registry versions of the same license id", () => {
    const input = graph();
    input.licenses.push(license("A", 2));
    expect(resolved(input).contributions[0]!.license.version).toBe(1);
  });

  it.each([
    ["unexpected top-level field", () => ({ ...graph(), extra: true })],
    ["unexpected contribution field", () => {
      const input = graph();
      return { ...input, contributions: [{ ...input.contributions[0], uses: "1" }] };
    }],
    ["unexpected edge field", () => {
      const input = graph(["A", "B"]);
      const edge = addEdge(input, "A", "B");
      Object.assign(edge, { extra: true });
      return input;
    }],
    ["unexpected pin field", () => {
      const input = graph();
      Object.assign(input.contributions[0]!.license, { extra: true });
      return input;
    }],
    ["invalid root id", () => ({ ...graph(), root: "contains space" })],
    ["no contributions", () => ({ ...graph(), contributions: [] })],
    ["more than 64 contributions", () => graph(Array.from({ length: 65 }, (_, index) => `ref-${index}`))],
    ["more than 64 licenses", () => {
      const input = graph();
      input.licenses = Array.from({ length: 65 }, (_, index) => license(`ref-${index}`));
      return input;
    }],
    ["more than 32 dependency edges", () => {
      const input = graph(["A", ...Array.from({ length: 33 }, (_, index) => `ref-${index}`)]);
      for (const { ref } of input.contributions.slice(1)) addEdge(input, "A", ref);
      return input;
    }],
    ["no invocation ids", () => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B", []);
      return input;
    }],
    ["more than 64 invocation ids", () => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B", Array.from({ length: 65 }, (_, index) => `ev-${index}`));
      return input;
    }],
    ["duplicate ids within one edge", () => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B", ["ev-1", "ev-1"]);
      return input;
    }],
    ["invalid invocation id", () => {
      const input = graph(["A", "B"]);
      addEdge(input, "A", "B", ["invalid id"]);
      return input;
    }],
    ["invalid derivative", () => {
      const input = graph(["A", "B"]);
      Object.assign(addEdge(input, "A", "B"), { derivative: "resell" });
      return input;
    }],
    ["invalid registry license", () => {
      const input = graph();
      input.licenses[0]!.version = 0;
      return input;
    }],
  ] as const)("refuses schema violation: %s", (_name, makeInput) => {
    const input = makeInput();
    expect(ContributionRightsInputSchema.safeParse(input).success).toBe(false);
    refused(input, "CONTRIBUTION_INPUT_INVALID");
  });

  it("accepts the maximum 32 edges and 64 evidence ids per edge", () => {
    const input = graph(["A", ...Array.from({ length: 32 }, (_, index) => `ref-${index}`)]);
    const invocations = Array.from({ length: 64 }, (_, index) => `ev-${index}`);
    for (const { ref } of input.contributions.slice(1)) addEdge(input, "A", ref, [...invocations]);
    const result = resolved(input);
    expect(result.contributions).toHaveLength(33);
    expect(result.contributions.filter(({ ref }) => ref !== "A").every(({ invocations }) => invocations.length === 64))
      .toBe(true);
  });

  it("refuses a function value without throwing", () => {
    refused({ ...graph(), root: () => "A" }, "CONTRIBUTION_INPUT_INVALID");
  });

  it("uses the canonical JSON snapshot that drops undefined object members", () => {
    expect(resolved({ ...graph(), omitted: undefined }).contributions).toHaveLength(1);
  });

  it("snapshots each input property once before validating the copy", () => {
    let rootReads = 0;
    const input = new Proxy(graph(), {
      getOwnPropertyDescriptor: (target, key) => {
        if (key === "root") rootReads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(resolved(input).contributions).toHaveLength(1);
    expect(rootReads).toBe(1);
  });

  it("refuses an accessor without invoking its getter", () => {
    const input = graph();
    let reads = 0;
    Object.defineProperty(input, "root", {
      enumerable: true,
      get: () => {
        reads += 1;
        throw new Error("Getter must not execute");
      },
    });
    refused(input, "CONTRIBUTION_INPUT_INVALID");
    expect(reads).toBe(0);
  });

  it("converts an exception while reading hostile input into an input refusal", () => {
    const input = new Proxy(graph(), { ownKeys: () => { throw new Error("Unreadable input"); } });
    refused(input, "CONTRIBUTION_INPUT_INVALID");
  });
});
