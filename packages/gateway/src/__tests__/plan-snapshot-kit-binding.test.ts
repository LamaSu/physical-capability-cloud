import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { agentPlanRoutes, productionAgentPlanDeps, type AgentPlanRouteDeps } from "../routes/agent-plans.js";
import {
  acceptExternalPlan,
  snapshotSubmission,
  submissionDigest,
  type ExternalPlanSubmission,
  type SeamDeps,
} from "../services/external-plan-seam.js";
import { presentPlan } from "../services/plan-presentation.js";
import { getKitRegistry, type KitBindingEntry } from "../services/kit-registry.js";
import {
  revalidatePlanSnapshots,
  type LiveCapability,
  type LiveKernel,
  type LiveKitBinding,
  type NodeVerdict,
  type RevalidationDeps,
  type SnapshotClaim,
} from "../services/plan-snapshot-revalidation.js";

const OP = `0x${"ab".repeat(20)}` as `0x${string}`;
const OTHER_OP = `0x${"cd".repeat(20)}`;
const KIT = `sha256:${"a".repeat(64)}`;
const OTHER_KIT = `sha256:${"b".repeat(64)}`;
const THIRD_KIT = `sha256:${"c".repeat(64)}`;
const TYPE = "synthetic-kit-print";
const CSD = "synthetic-print";
const URL = "pcc://capabilities/synthetic-print/v2";
const NOW = 1_900_000_000;
const PRINCIPAL = "agent:synthetic-kit-buyer";

function capability(over: Partial<LiveCapability> = {}): LiveCapability {
  return {
    id: "cap-kit",
    type: TYPE,
    kernelId: "kernel-kit",
    pricing: { currency: "USDC", baseCost: "6.50", minimum: "6.50" },
    assuranceTiers: [0],
    tenantId: null,
    ...over,
  };
}

function kernel(over: Partial<LiveKernel> = {}): LiveKernel {
  return { id: "kernel-kit", operatorAddress: OP, status: "online", ...over };
}

function binding(over: Partial<LiveKitBinding> = {}): LiveKitBinding {
  return { capabilityId: "cap-kit", kernelId: "kernel-kit", csdUrl: URL, kitDigest: KIT, ...over };
}

function claim(over: Partial<SnapshotClaim> = {}): SnapshotClaim {
  return {
    nodeId: "print",
    capabilityId: "cap-kit",
    price: "6.50",
    currency: "USDC",
    tierKey: "tier0",
    kernelId: "kernel-kit",
    operator: OP,
    kitDigest: KIT,
    ...over,
  };
}

function dependencies(over: Partial<RevalidationDeps> = {}): RevalidationDeps {
  return {
    loadCapabilities: (ids) => [capability()].filter((c) => ids.includes(c.id)),
    loadKernels: (ids) => [kernel()].filter((k) => ids.includes(k.id)),
    csdForType: (type) => type === TYPE ? CSD : null,
    loadKitBindings: () => [binding()],
    csdUrlForType: (type) => type === TYPE ? URL : null,
    ...over,
  };
}

function only(deps: RevalidationDeps, node = claim()): NodeVerdict {
  const result = revalidatePlanSnapshots([node], deps);
  if (result.verdicts.length !== 1) throw new Error(`Expected one verdict, received ${result.verdicts.length}`);
  return result.verdicts[0]!;
}

function submission(): ExternalPlanSubmission {
  return { requestId: "req-kit", reservationId: "resv-kit", nodes: [claim()], edges: [] };
}

function seam(revalidation = dependencies()): SeamDeps {
  return {
    revalidation,
    resolveProgram: () => null,
    assertProgramForTier: () => ({ ok: true }),
    evidenceFor: () => [{ requirementId: "synthetic-declaration", evidenceTypeId: "decl.self_attested", tier: 0 }],
    loadReservation: () => ({
      reservationId: "resv-kit",
      principal: PRINCIPAL,
      requestId: "req-kit",
      currency: "USDC",
      maxAmountBaseUnits: 10_000_000n,
      expiresAt: NOW + 3600,
      state: "issued",
      payer: `0x${"11".repeat(20)}`,
    }),
    policy: { feeBps: 0, feeRecipient: OP, reclaimAfterSec: 3600 },
    now: () => NOW,
  };
}

async function appWith(deps: AgentPlanRouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    (req as unknown as { operatorId: string }).operatorId = PRINCIPAL;
  });
  await app.register(agentPlanRoutes, { deps: () => deps });
  await app.ready();
  return app;
}

describe("plan snapshot kit binding", () => {
  it("keeps a kit bound to the live capability, kernel and current CSD URL current", () => {
    expect.assertions(2);
    const result = revalidatePlanSnapshots([claim()], dependencies());
    expect(result.ok).toBe(true);
    expect(result.verdicts).toMatchObject([{
      nodeId: "print",
      status: "current",
      resolved: { capabilityId: "cap-kit", kernelId: "kernel-kit", csd: CSD, priceDecimal: "6.5", grossBaseUnits: 6_500_000n },
    }]);
  });

  it("reports a changed kit and the live terms", () => {
    expect.assertions(1);
    expect(only(dependencies({ loadKitBindings: () => [binding({ kitDigest: OTHER_KIT })] }))).toMatchObject({
      status: "stale",
      diffs: [{ field: "kitDigest", claimed: KIT, live: OTHER_KIT }],
      live: { operator: OP, kernelId: "kernel-kit", priceDecimal: "6.5", grossBaseUnits: 6_500_000n, currency: "USDC" },
    });
  });

  it.each([
    ["withdrawn from the active list", []],
    ["bound to another kernel", [binding({ kernelId: "kernel-other" })]],
    ["bound to another capability", [binding({ capabilityId: "cap-other" })]],
    ["bound at an older CSD version", [binding({ csdUrl: "pcc://capabilities/synthetic-print/v1" })]],
  ] as const)("refuses a kit %s", (_name, rows) => {
    expect.assertions(1);
    expect(only(dependencies({ loadKitBindings: () => [...rows] }))).toMatchObject({
      status: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live: "" }],
    });
  });

  it("sorts only the digests for the live capability, kernel and exact current CSD URL", () => {
    expect.assertions(1);
    const rows = [
      binding({ kitDigest: THIRD_KIT }),
      binding({ kitDigest: KIT, kernelId: "kernel-other" }),
      binding({ kitDigest: KIT, csdUrl: "pcc://capabilities/synthetic-other/v2" }),
      binding({ kitDigest: KIT, capabilityId: "cap-other" }),
      binding({ kitDigest: OTHER_KIT }),
    ];
    expect(only(dependencies({ loadKitBindings: () => rows }))).toMatchObject({
      status: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live: `${OTHER_KIT},${THIRD_KIT}` }],
    });
  });

  it("keeps an existing price diff and live terms when kit dependencies are missing", () => {
    expect.assertions(1);
    const deps = dependencies();
    delete deps.loadKitBindings;
    delete deps.csdUrlForType;
    expect(only(deps, claim({ price: "5.00" }))).toMatchObject({
      status: "stale",
      diffs: [
        { field: "kitDigest", claimed: KIT, live: "unverifiable" },
        { field: "price", claimed: "5", live: "6.5" },
      ],
      live: { priceDecimal: "6.5", grossBaseUnits: 6_500_000n, operator: OP },
    });
  });

  it.each(["both", "loadKitBindings", "csdUrlForType"] as const)("returns unavailable without other diffs when %s is unwired", (missing) => {
    expect.assertions(1);
    const deps = dependencies();
    if (missing === "both" || missing === "loadKitBindings") delete deps.loadKitBindings;
    if (missing === "both" || missing === "csdUrlForType") delete deps.csdUrlForType;
    expect(only(deps)).toEqual({ nodeId: "print", status: "unavailable", reason: "kit-unverifiable" });
  });

  it.each([
    ["uppercase", `sha256:${"A".repeat(64)}`],
    ["short", `sha256:${"a".repeat(63)}`],
    ["missing prefix", "a".repeat(64)],
    ["wrong prefix", `0x${"a".repeat(64)}`],
    ["null", null],
    ["object", { digest: KIT }],
  ])("refuses a malformed kit digest: %s", (_name, kitDigest) => {
    expect.assertions(1);
    expect(only(dependencies(), claim({ kitDigest } as Partial<SnapshotClaim>))).toEqual({
      nodeId: "print", status: "invalid-claim", reason: "malformed-cross-check",
    });
  });

  it.each([
    ["non-list", {}],
    ["promise", Promise.resolve([binding()])],
    ["sparse list", new Array(1)],
    ["null row", [null]],
    ["missing kernel", [{ capabilityId: "cap-kit", csdUrl: URL, kitDigest: KIT }]],
    ["malformed digest", [binding({ kitDigest: "sha256:bad" })]],
  ])("refuses a malformed kit loader answer: %s", (_name, answer) => {
    expect.assertions(1);
    expect(only(dependencies({ loadKitBindings: () => answer as LiveKitBinding[] }))).toEqual({
      nodeId: "print", status: "unavailable", reason: "malformed-live-row",
    });
  });

  it("keeps existing diffs when the kit loader answer is malformed", () => {
    expect.assertions(1);
    expect(only(dependencies({ loadKitBindings: () => [null] as unknown as LiveKitBinding[] }), claim({ price: "5" }))).toMatchObject({
      status: "stale",
      diffs: [
        { field: "kitDigest", claimed: KIT, live: "unverifiable" },
        { field: "price", claimed: "5", live: "6.5" },
      ],
      live: { grossBaseUnits: 6_500_000n },
    });
  });

  it("propagates a kit loader exception", () => {
    expect.assertions(1);
    const failure = new Error("synthetic kit loader outage");
    expect(() => only(dependencies({ loadKitBindings: () => { throw failure; } }))).toThrow(failure);
  });

  it("loads once with a sorted copy of only visible claimed kit capability ids", () => {
    expect.assertions(3);
    const caps = [
      capability({ id: "cap-z" }), capability({ id: "cap-a" }),
      capability({ id: "cap-hidden", tenantId: "tenant-other" }), capability({ id: "cap-no-kit" }),
    ];
    const calls: string[][] = [];
    const noKit = claim({ nodeId: "no-kit", capabilityId: "cap-no-kit" });
    delete noKit.kitDigest;
    const nodes = [
      claim({ nodeId: "z", capabilityId: "cap-z" }),
      claim({ nodeId: "hidden", capabilityId: "cap-hidden" }), noKit,
      claim({ nodeId: "a", capabilityId: "cap-a" }), claim({ nodeId: "z-again", capabilityId: "cap-z" }),
    ];
    const result = revalidatePlanSnapshots(nodes, dependencies({
      loadCapabilities: () => caps,
      loadKitBindings: (ids) => {
        calls.push([...ids]);
        ids.reverse();
        return [binding({ capabilityId: "cap-a" }), binding({ capabilityId: "cap-z" })];
      },
    }), { tenantId: "tenant-mine" });
    expect(calls).toEqual([["cap-a", "cap-z"]]);
    expect(result.verdicts.find((v) => v.nodeId === "hidden")).toEqual({ nodeId: "hidden", status: "missing", reason: "capability-not-found" });
    expect(result.verdicts.filter((v) => v.status === "current").map((v) => v.nodeId)).toEqual(["a", "no-kit", "z", "z-again"]);
  });

  it("never loads bindings for a hidden-only kit claim", () => {
    expect.assertions(2);
    let calls = 0;
    const result = revalidatePlanSnapshots([claim()], dependencies({
      loadCapabilities: () => [capability({ tenantId: "tenant-other" })],
      loadKitBindings: () => { calls++; return []; },
    }), { tenantId: "tenant-mine" });
    expect(result.verdicts).toEqual([{ nodeId: "print", status: "missing", reason: "capability-not-found" }]);
    expect(calls).toBe(0);
  });

  it("reads kit dependency members once and calls their methods on the original receiver once per type", () => {
    expect.assertions(4);
    const reads = { loadKitBindings: 0, csdUrlForType: 0 };
    const receivers: unknown[] = [];
    let urlCalls = 0;
    const deps = dependencies();
    Object.defineProperties(deps, {
      loadKitBindings: { get() {
        reads.loadKitBindings++;
        return function (this: RevalidationDeps) { receivers.push(this); return [binding()]; };
      } },
      csdUrlForType: { get() {
        reads.csdUrlForType++;
        return function (this: RevalidationDeps) { receivers.push(this); urlCalls++; return URL; };
      } },
    });
    const result = revalidatePlanSnapshots([claim(), claim({ nodeId: "print-again" })], deps);
    expect(result.ok).toBe(true);
    expect(reads).toEqual({ loadKitBindings: 1, csdUrlForType: 1 });
    expect(urlCalls).toBe(1);
    expect(receivers.map((receiver) => receiver === deps)).toEqual([true, true]);
  });

  it("reads the kit loader list and each binding leaf once", () => {
    expect.assertions(3);
    const reads: Record<string, number> = {};
    const row = binding();
    for (const field of ["capabilityId", "kernelId", "csdUrl", "kitDigest"] as const) {
      const value = row[field];
      Object.defineProperty(row, field, { get() { reads[field] = (reads[field] ?? 0) + 1; return reads[field] === 1 ? value : "changed"; } });
    }
    const listReads: Record<string, number> = {};
    const rows = new Proxy([row], { get(target, key, receiver) {
      if (key === "length" || key === "0") listReads[String(key)] = (listReads[String(key)] ?? 0) + 1;
      return Reflect.get(target, key, receiver);
    } });
    expect(only(dependencies({ loadKitBindings: () => rows })).status).toBe("current");
    expect(reads).toEqual({ capabilityId: 1, kernelId: 1, csdUrl: 1, kitDigest: 1 });
    expect(listReads).toEqual({ length: 1, "0": 1 });
  });

  it.each(["loadKitBindings", "csdUrlForType"] as const)("names a malformed %s dependency in its TypeError", (field) => {
    expect.assertions(2);
    const deps = dependencies({ [field]: null } as unknown as Partial<RevalidationDeps>);
    expect(() => only(deps)).toThrow(TypeError);
    expect(() => only(deps)).toThrow(field);
  });

  it("does not inspect kit bindings or CSD URLs for a node without a kit", () => {
    expect.assertions(2);
    const node = claim();
    delete node.kitDigest;
    let calls = 0;
    const result = only(dependencies({
      loadKitBindings: () => { calls++; throw new Error("unexpected kit read"); },
      csdUrlForType: () => { calls++; throw new Error("unexpected CSD URL read"); },
    }), node);
    expect(result.status).toBe("current");
    expect(calls).toBe(0);
  });
});

describe("kit claims through the validate route", () => {
  it("uses the production active-binding filter to refuse a withdrawn kit", async () => {
    expect.assertions(3);
    const bindingId = `kb_${"a".repeat(32)}`;
    const withdrawn: KitBindingEntry = {
      binding: {
        schema: "pcc.kit-binding.v0",
        bindingId,
        kitDigest: KIT,
        csdUrl: URL,
        target: { kind: "kernel", kernelId: "kernel-kit", capabilityId: "cap-kit" },
        identityStatus: "proven",
        boundBy: "d".repeat(64),
        boundAt: "2030-01-01T00:00:00.000Z",
      },
      withdrawal: {
        schema: "pcc.kit-binding-withdrawal.v0",
        bindingId,
        withdrawnAt: "2030-01-02T00:00:00.000Z",
        withdrawnAs: "owner",
        withdrawnBy: "d".repeat(64),
      },
    };
    const list = vi.spyOn(getKitRegistry(), "listBindings").mockResolvedValue([withdrawn]);
    const app = await appWith({ ...productionAgentPlanDeps(), revalidation: dependencies({ loadKitBindings: undefined }) });
    try {
      const response = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: false, verdicts: [{ status: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live: "" }] }] });
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      list.mockRestore();
    }
  });

  it("does not turn a sparse asynchronous binding answer into a readable empty list", async () => {
    expect.assertions(2);
    const app = await appWith({
      revalidation: dependencies({ loadKitBindings: undefined }),
      kitBindings: async () => new Array<LiveKitBinding>(1),
      accept: { missing: ["synthetic read-only route"] },
    });
    try {
      const response = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: false, verdicts: [{ nodeId: "print", status: "unavailable", reason: "malformed-live-row" }] });
    } finally {
      await app.close();
    }
  });

  it.each([
    ["current kit", KIT, true, "current"],
    ["changed kit", OTHER_KIT, false, "stale"],
  ] as const)("awaits the asynchronous active binding list once for a %s", async (_name, liveDigest, ok, status) => {
    expect.assertions(5);
    let calls = 0;
    let resolved = false;
    const deps: AgentPlanRouteDeps = {
      revalidation: dependencies({ loadKitBindings: undefined }),
      kitBindings: async () => {
        calls++;
        await Promise.resolve();
        resolved = true;
        return [binding({ kitDigest: liveDigest })];
      },
      accept: { missing: ["synthetic read-only route"] },
    };
    const app = await appWith(deps);
    try {
      const response = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok, verdicts: [{ nodeId: "print", status }] });
      expect(calls).toBe(1);
      expect(resolved).toBe(true);
      expect(response.json().verdicts[0]).toMatchObject(status === "stale"
        ? { diffs: [{ field: "kitDigest", claimed: KIT, live: OTHER_KIT }], live: { grossBaseUnits: "6500000" } }
        : { resolved: { grossBaseUnits: "6500000" } });
    } finally {
      await app.close();
    }
  });
});

describe("kit claims at the external plan acceptance seam", () => {
  it.each([
    ["changed kit", () => dependencies({ loadKitBindings: () => [binding({ kitDigest: OTHER_KIT })] }), "stale"],
    ["changed operator", () => dependencies({ loadKernels: () => [kernel({ operatorAddress: OTHER_OP })] }), "stale"],
    ["offline kernel", () => dependencies({ loadKernels: () => [kernel({ status: "offline" })] }), "unavailable"],
  ] as const)("refuses a %s during revalidation before encoding or reservation consume", async (_name, makeDeps, status) => {
    expect.assertions(6);
    const seamDeps = seam(makeDeps());
    const result = acceptExternalPlan(submission(), { principal: PRINCIPAL }, seamDeps);
    expect(result).toMatchObject({ ok: false, refusal: { stage: "revalidation" } });
    expect(result.verdicts).toMatchObject([{ nodeId: "print", status }]);
    let encoded = 0;
    let consumed = 0;
    const app = await appWith({
      revalidation: seamDeps.revalidation,
      accept: {
        seam: seamDeps,
        encodeDeal: () => { encoded++; return []; },
        consumeReservation: () => { consumed++; return { ok: true }; },
      },
    });
    try {
      const response = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ refusal: { stage: "revalidation" }, verdicts: [{ status }] });
      expect(encoded).toBe(0);
      expect(consumed).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("presents the kit diff from a seam refusal with the live re-quote", () => {
    expect.assertions(1);
    const proposed = submission();
    const outcome = acceptExternalPlan(proposed, { principal: PRINCIPAL }, seam(dependencies({ loadKitBindings: () => [binding({ kitDigest: OTHER_KIT })] })));
    expect(presentPlan({ submission: proposed, outcome, asOf: new Date(NOW * 1000).toISOString() })).toMatchObject({
      state: "needs-requote",
      nodes: [{ nodeId: "print", state: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live: OTHER_KIT }], live: { priceDecimal: "6.5" } }],
    });
  });

  it("pins both kit dependencies once and preserves their original receiver through the seam", () => {
    expect.assertions(3);
    const reads = { loadKitBindings: 0, csdUrlForType: 0 };
    const receivers: unknown[] = [];
    const deps = dependencies();
    Object.defineProperties(deps, {
      loadKitBindings: { get() {
        reads.loadKitBindings++;
        return function (this: RevalidationDeps) { receivers.push(this); return [binding({ kitDigest: OTHER_KIT })]; };
      } },
      csdUrlForType: { get() {
        reads.csdUrlForType++;
        return function (this: RevalidationDeps) { receivers.push(this); return URL; };
      } },
    });
    expect(acceptExternalPlan(submission(), { principal: PRINCIPAL }, seam(deps))).toMatchObject({ ok: false, refusal: { stage: "revalidation" } });
    expect(reads).toEqual({ loadKitBindings: 1, csdUrlForType: 1 });
    expect(receivers.map((receiver) => receiver === deps)).toEqual([true, true]);
  });

  it.each(["loadKitBindings", "csdUrlForType"] as const)("names both optional kit dependencies when the seam receives malformed %s wiring", (field) => {
    expect.assertions(2);
    const deps = dependencies({ [field]: false } as unknown as Partial<RevalidationDeps>);
    const accept = () => acceptExternalPlan(submission(), { principal: PRINCIPAL }, seam(deps));
    expect(accept).toThrow(TypeError);
    expect(accept).toThrow(/loadKitBindings.*csdUrlForType/);
  });

  it("fingerprints the kit claim and keeps its owned leaf after the caller changes it", () => {
    expect.assertions(3);
    const proposed = submission();
    const snapshot = snapshotSubmission(proposed);
    if (!snapshot) throw new Error("Synthetic kit submission must snapshot");
    const digest = submissionDigest(snapshot);
    proposed.nodes[0]!.kitDigest = OTHER_KIT;
    const changed = snapshotSubmission(proposed);
    if (!changed) throw new Error("Changed synthetic kit submission must snapshot");
    expect(snapshot.nodes[0]?.kitDigest).toBe(KIT);
    expect(submissionDigest(snapshot)).toBe(digest);
    expect(submissionDigest(changed)).not.toBe(digest);
  });

  it("refuses a kit digest accessor without executing the caller's getter", () => {
    expect.assertions(2);
    const proposed = submission();
    let reads = 0;
    Object.defineProperty(proposed.nodes[0], "kitDigest", { enumerable: true, get() { reads++; return KIT; } });
    expect(snapshotSubmission(proposed)).toBeNull();
    expect(reads).toBe(0);
  });

  it("keeps the existing v2 golden fingerprint byte for byte for nodes without a kit", () => {
    expect.assertions(1);
    // The fixture and golden are the existing submission-digest-fields.test.ts v2 vector.
    const proposed: ExternalPlanSubmission = {
      requestId: "req-42",
      reservationId: "resv-1",
      nodes: [
        {
          nodeId: "print", capabilityId: "cap-print", price: "6.50", currency: "USDC", tierKey: "tier2",
          kernelId: "kernel-print", operator: `0x${"1".repeat(40)}`, capabilityType: "document-printing", csd: "csd-print",
          matchedCapabilityDigest: `0x${"a".repeat(64)}`, committedProgramHash: `0x${"b".repeat(64)}`,
          inputs: { documentHash: "c".repeat(64), pages: 2 }, constraints: { deadline: "2026-09-30T00:00:00.000Z" },
        },
        {
          nodeId: "mail", capabilityId: "cap-mail", price: "2.00", currency: "USDC", tierKey: "tier1",
          kernelId: "kernel-mail", operator: `0x${"2".repeat(40)}`, capabilityType: "courier", csd: "csd-mail",
          matchedCapabilityDigest: `0x${"d".repeat(64)}`, committedProgramHash: null,
        },
      ],
      edges: [{ from: "print", to: "mail" }],
    };
    const snapshot = snapshotSubmission(proposed);
    if (!snapshot) throw new Error("Existing golden submission must snapshot");
    expect(submissionDigest(snapshot)).toBe("0x4a3bcbeb6094a335b4323d5f289f3957bfc1fa9e059da77f007e552a46f42bae");
  });
});
